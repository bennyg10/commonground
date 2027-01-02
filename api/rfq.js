// Common Ground — Requests for Quote (one unique link per project).
//   GET  /rfq                         → GC console: every RFQ, create a new one (platform admin)
//   GET  /rfq/<slug>                  → public quote page for subs
//   GET  /rfq/<slug>/manage           → GC console for one RFQ: bids, line items, settings (platform admin)
//   POST /api/rfq {action:'submit'}   → public: save a sub's quote + email the GC
//   GET  /api/rfq?action=admin-list | admin-get&slug=…
//   POST /api/rfq {action:'create'|'save-config'|'update-bid'|'delete-bid'}
//   GET  /walk/<slug>                 → site walkthrough capture (platform admin): rooms, photos, notes, measurements
//   GET  /proposal/<slug>             → client proposal (api/_pages/proposal-<slug>.html) with walkthrough photos
// Storage: cg:rfq:<slug> (config JSON), cg:rfqs (set of slugs), cg:rfqbids:<slug> (hash id → bid JSON),
//          cg:walk:<slug> (walkthrough JSON), cg:wph:<slug>:<photoId>:thumb|full (base64 JPEG),
//          cg:propresp:<slug> (list of homeowner approve / discuss responses),
//          cg:proplayout:<slug> (client sections: a quote's lines grouped, named and ordered for the proposal).
import fs from 'node:fs';
import path from 'node:path';
import {
  storageReady, redis, getJSON, setJSON, clean, currentUser, publicUser, rateLimited, ip, token, trackUsage,
  sendEmail, emailLayout, emailReady, escHtml, siteOrigin, canonicalRedirect, internalSlug, publicSlug, parseCookies } from './_lib.js';
import { attachedTo, saveAttachment, builderFor, listProfiles, getProfile } from './_gcp.js';

const DEFAULT_NOTIFY = ['bmgordon10@gmail.com'];
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;
const STATUSES = ['new', 'reviewing', 'shortlisted', 'awarded', 'declined'];

const cache = {};
function readPage(name) {
  if (!cache[name]) cache[name] = fs.readFileSync(path.join(process.cwd(), 'api', '_pages', name), 'utf8');
  return cache[name];
}
function readSeed(slug) {
  try { return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'api', '_pages', `rfq-seed-${slug}.json`), 'utf8')); }
  catch (e) { return null; }
}
const safeJSON = (o) => JSON.stringify(o).replace(/</g, '\\u003c');
const inject = (html, v, data) => html.replace('</head>', `<script>window.${v}=${safeJSON(data)};</script>\n</head>`);
function sendHtml(res, html, status = 200) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  return res.status(status).send(html);
}
const num = (v, max = 1e9) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : 0; };
const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const nowIso = () => new Date().toISOString();

// ── config ──
function sanitizeConfig(slug, c) {
  c = c || {};
  const divs = (Array.isArray(c.divs) ? c.divs : []).slice(0, 60).map((d) => ({
    id: clean(String(d.id || ''), 40) || 'd' + token(4), name: clean(d.name, 120) || 'Division',
    ref: (Array.isArray(d.ref) ? d.ref : []).slice(0, 30).map((x) => clean(String(x), 240)).filter(Boolean),
    name_es: clean(d.name_es, 120) || undefined,
    ref_es: Array.isArray(d.ref_es) ? d.ref_es.slice(0, 30).map((x) => clean(String(x), 240)).filter(Boolean) : undefined,
    // starting Details text and spec picks shown in the bidder's tile until he changes them
    preNotes: clean(d.preNotes, 2000) || undefined,
    preNotes_es: clean(d.preNotes_es, 2000) || undefined,
    preSpecs: d.preSpecs && typeof d.preSpecs === 'object' && !Array.isArray(d.preSpecs)
      ? Object.fromEntries(Object.entries(d.preSpecs).slice(0, 20).map(([k, v]) => [clean(String(k), 40),
        Array.isArray(v) ? v.slice(0, 12).map((x) => clean(String(x), 80)).filter(Boolean) : clean(String(v || ''), 80)]).filter(([k, v]) => k && (Array.isArray(v) ? v.length : v)))
      : undefined,
  }));
  const divIds = new Set(divs.map((d) => d.id));
  const lines = (Array.isArray(c.lines) ? c.lines : []).slice(0, 400).filter((l) => divIds.has(String(l.div))).map((l) => ({
    id: clean(String(l.id || ''), 40) || 'l' + token(5), div: String(l.div), desc: clean(l.desc, 300),
    desc_es: clean(l.desc_es, 300) || undefined,
    pre: num(l.pre) || undefined,   // starting price shown in the bidder's price box (editable); separate from the hidden budget rate
    qty: num(l.qty), unit: clean(l.unit, 20) || 'LS', rate: num(l.rate),
  }));
  const notify = (Array.isArray(c.notify) ? c.notify : String(c.notify || '').split(/[,\s]+/))
    .map((e) => clean(String(e), 200).toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)).slice(0, 5);
  return {
    slug,
    title: clean(c.title, 120) || slug,
    eyebrow: clean(c.eyebrow, 120),
    intro: clean(c.intro, 1200),
    scopeNote: clean(c.scopeNote, 1500),
    eyebrow_es: clean(c.eyebrow_es, 120),
    scopeNote_es: clean(c.scopeNote_es, 1500),
    open: c.open !== false,
    showBudget: c.showBudget !== false,
    notify: notify.length ? notify : DEFAULT_NOTIFY.slice(),
    divs, lines,
    houseSf: Math.round(num(c.houseSf, 1e6)),
    // dimensions & totals card on the quote page: groups of labelled rows plus a total line, EN/ES
    clientMarkup: c.clientMarkup ? { op: Math.min(1, num(c.clientMarkup.op)), cont: Math.min(1, num(c.clientMarkup.cont)) } : undefined,
    clientPrices: c.clientPrices && typeof c.clientPrices === 'object'
      ? Object.fromEntries(Object.entries(c.clientPrices).slice(0, 200).map(([k, v]) => [clean(String(k), 40), num(v)]).filter(([k, v]) => k && v)) : undefined,
    takeoff: (Array.isArray(c.takeoff) ? c.takeoff : []).slice(0, 12).map((g) => {
      const row = (r) => ({ l: clean(r && r.l, 120), l_es: clean(r && r.l_es, 120), v: clean(r && r.v, 60), v_es: clean(r && r.v_es, 60) });
      return { t: clean(g.t, 80), t_es: clean(g.t_es, 80), rows: (Array.isArray(g.rows) ? g.rows : []).slice(0, 20).map(row).filter((r) => r.l), total: g.total ? row(g.total) : null };
    }).filter((g) => g.t),
    master: clean(c.master, 62) || undefined,   // set when this page is a GC / sub version of a proposal's master sheet (never sent to the bidder)
    seedRev: Math.round(num(c.seedRev, 1000)) || 1,
    createdAt: c.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}
async function loadConfig(slug) {
  if (!SLUG_RE.test(slug)) return null;
  let c = await getJSON(`cg:rfq:${slug}`);
  const seed = readSeed(slug);
  // a seed with a `patch` for the live rev only removes trades and refreshes the page text, keeping every
  // other line exactly as it is in Redis (console edits, adopted bidder numbers)
  const pt = seed && seed.patch;
  const fromRevs = pt ? (pt.fromRevs || [pt.fromRev]) : [];
  if (c && pt && (seed.seedRev || 1) > (c.seedRev || 1) && fromRevs.includes(c.seedRev || 1)) {
    const drop = new Set((pt.dropDivs || []).map(String));
    c.divs = c.divs.filter((d) => !drop.has(d.id));
    c.lines = c.lines.filter((l) => !drop.has(l.div));
    const dropL = new Set((pt.dropLines || []).map(String));
    c.lines = c.lines.filter((l) => !dropL.has(l.id));
    // named lines get new size / wording (and a starting price only when the seed names one)
    for (const [id, set] of Object.entries(pt.setLines || {})) {
      const l = c.lines.find((x) => x.id === id);
      if (l) for (const k of ['qty', 'unit', 'desc', 'desc_es', 'pre']) if (set[k] !== undefined) l[k] = set[k];
    }
    // named trades get their notes (ref / ref_es) from the seed
    for (const id of pt.refreshDivs || []) {
      const d = c.divs.find((x) => x.id === id), sd = (seed.divs || []).find((x) => x.id === id);
      if (d && sd) { d.ref = sd.ref; d.ref_es = sd.ref_es; for (const k of ['preNotes', 'preNotes_es', 'preSpecs']) if (sd[k] !== undefined) d[k] = sd[k]; }
    }
    for (const k of pt.copy || []) if (seed[k] !== undefined) c[k] = seed[k];
    c.seedRev = seed.seedRev;
    c = sanitizeConfig(slug, c);
    await setJSON(`cg:rfq:${slug}`, c);
    return c;
  }
  // a bundled seed with a higher seedRev replaces the line items once, keeping the GC's settings
  if (!c || (seed && (seed.seedRev || 1) > (c.seedRev || 1))) {
    if (!seed) return null;
    const keep = c ? { notify: c.notify, open: c.open, showBudget: c.showBudget, createdAt: c.createdAt } : {};
    c = sanitizeConfig(slug, Object.assign({}, seed, keep));
    await setJSON(`cg:rfq:${slug}`, c);
    await redis(['SADD', 'cg:rfqs', slug]);
  }
  return c;
}
// what a sub can see: no notify list, budget only if the GC allows it
function publicConfig(c) {
  return {
    slug: publicSlug(c.slug), rev: c.updatedAt, title: c.title, eyebrow: c.eyebrow, intro: c.intro, scopeNote: c.scopeNote, eyebrow_es: c.eyebrow_es, scopeNote_es: c.scopeNote_es, open: c.open, showBudget: c.showBudget,
    // "Use house size" helper on the quote page; 0 hides it. Goucher predates the setting.
    houseSf: c.houseSf || (c.slug === '1329goucher' ? 3400 : 0),
    takeoff: c.open ? c.takeoff || [] : [],
    divs: c.open ? c.divs : [],   // a closed link carries nothing
    lines: (c.open ? c.lines : []).map((l) => {
      const o = { id: l.id, div: l.div, desc: l.desc, qty: l.qty, unit: l.unit };
      if (l.desc_es) o.desc_es = l.desc_es;
      if (l.pre) o.pre = l.pre;
      if (c.showBudget) o.rate = l.rate;
      return o;
    }),
  };
}

// ── bids ──
async function listBids(slug) {
  const flat = (await redis(['HGETALL', `cg:rfqbids:${slug}`])) || [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) { try { out.push(JSON.parse(flat[i + 1])); } catch (e) {} }
  return out.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
}
function bidTotal(bid) {
  let t = 0;
  for (const l of bid.lines || []) { const p = num((bid.prices || {})[l.id]); if (p && l.qty > 0) t += p * l.qty; }
  return Math.round(t * 100) / 100;
}

// ── client sections: the GC groups a received quote's lines into named, ordered sections for the client proposal
// cg:proplayout:<slug> = { bidId, sections:[{ id, name, desc, items:[{ lineId, name }] }], updatedAt }
function sanitizeLayout(l) {
  l = l || {};
  const seen = new Set();
  const sections = (Array.isArray(l.sections) ? l.sections : []).slice(0, 40).map((sec) => ({
    id: clean(String(sec.id || ''), 24) || 's' + token(4),
    name: clean(sec.name, 120) || 'Section',
    desc: clean(sec.desc, 400),
    items: (Array.isArray(sec.items) ? sec.items : []).slice(0, 120).map((it) => Object.assign({ lineId: clean(String(it.lineId || ''), 40), name: clean(it.name, 200) }, num(it.price) ? { price: num(it.price) } : {}))
      .filter((it) => it.lineId && !seen.has(it.lineId) && seen.add(it.lineId)),
  }));
  // op = GC overhead & profit folded into each line, cont = contingency reserve on cost; a line with a client price ignores both
  return { bidId: clean(String(l.bidId || ''), 20), op: Math.min(1, num(l.op)), cont: Math.min(1, num(l.cont)), sections, updatedAt: nowIso() };
}
// priced sections for the proposal page; amounts always come from the quote as it stands now
async function proposalSections(slug) {
  const layout = await getJSON(`cg:proplayout:${slug}`);
  if (!layout || !layout.bidId || !(layout.sections || []).length) return null;
  const raw = await redis(['HGET', `cg:rfqbids:${slug}`, layout.bidId]);
  if (!raw) return null;
  const bid = JSON.parse(raw), byId = Object.fromEntries((bid.lines || []).map((x) => [x.id, x]));
  const op = num(layout.op), cont = num(layout.cont);
  let contBase = 0;
  const sections = layout.sections.map((sec) => ({
    id: sec.id, name: sec.name, desc: sec.desc,
    items: sec.items.map((it) => {
      const l = byId[it.lineId]; if (!l) return null;
      const rate = num((bid.prices || {})[l.id]), cost = rate && l.qty > 0 ? rate * l.qty : 0;
      const amount = num(it.price) || (cost ? Math.round(cost * (1 + op)) : 0);
      if (!num(it.price)) contBase += cost;
      return { name: it.name || l.desc, qty: l.qty, unit: l.unit, amount,
        allow: /^allow/i.test(l.unit || '') || /allowance/i.test(it.name || l.desc || ''), div: l.div };
    }).filter(Boolean),
  })).filter((sec) => sec.items.length);
  return { sections, contingency: Math.round(contBase * cont) };
}

// what the bidder changed from our listed lines and starting prices
function bidChanges(cfg, bid) {
  const out = [], P = bid.prices || {};
  for (const l of bid.lines || []) {
    const p = num(P[l.id]), oq = l.orig ? l.orig.qty : l.qty;
    if (l.custom) { out.push({ kind: 'added', desc: l.desc, after: p ? `${money(p)} / ${l.unit}${l.qty > 0 ? ' × ' + l.qty : ''}` : 'no price', delta: p * (l.qty > 0 ? l.qty : 0) }); continue; }
    if (l.removed) { out.push({ kind: 'removed', desc: l.desc, before: l.pre ? `${money(l.pre)} / ${l.unit}${l.qty > 0 ? ' × ' + l.qty : ''}` : '', delta: -(l.pre || 0) * (l.qty > 0 ? l.qty : 0) }); continue; }
    const bits = [];
    if (l.pre && p && Math.abs(p - l.pre) >= 0.005) bits.push(`price ${money(l.pre)} → ${money(p)} / ${l.unit}`);
    if (l.pre && !p) bits.push(`price ${money(l.pre)} → not priced`);
    if (l.orig && l.orig.qty !== l.qty) bits.push(`size ${l.orig.qty || 'TBD'} → ${l.qty || 'TBD'} ${l.unit}`);
    if (l.orig && l.orig.unit !== l.unit) bits.push(`unit ${l.orig.unit} → ${l.unit}`);
    if (l.orig && l.orig.desc !== l.desc) bits.push(`wording was “${l.orig.desc}”`);
    if (bits.length) out.push({ kind: 'changed', desc: l.desc, after: bits.join(' · '), delta: (p || 0) * (l.qty > 0 ? l.qty : 0) - (l.pre || 0) * (oq > 0 ? oq : 0) });
  }
  const priced = new Set(bid.divs || []);
  for (const d of cfg.divs) if (!priced.has(d.id) && cfg.lines.some((x) => x.div === d.id && x.pre)) out.push({ kind: 'skipped', desc: d.name, after: 'not included in his quote' });
  return out;
}

async function emailBid(req, cfg, bid) {
  if (!emailReady()) return { skipped: true };
  const rows = (bid.lines || []).filter((l) => num(bid.prices[l.id]) > 0).map((l) => {
    const p = num(bid.prices[l.id]);
    const ext = l.qty > 0 ? money(p * l.qty) : 'rate only';
    const tag = l.custom ? ' <span style="color:#D9A757;font-size:11px">· added by bidder</span>' : l.orig ? ` <span style="color:#D9A757;font-size:11px">· changed (listed: ${escHtml(l.orig.qty > 0 ? l.orig.qty + ' ' + l.orig.unit : 'qty TBD')})</span>` : '';
    return `<tr><td style="padding:6px 0;font-size:13px;color:#E8EAE6;border-bottom:1px solid #2a2930">${escHtml(l.desc)}${tag}</td>
      <td style="padding:6px 0 6px 10px;font-size:12px;color:#9BA5A3;text-align:right;white-space:nowrap;border-bottom:1px solid #2a2930">${escHtml(money(p))} / ${escHtml(l.unit)}${l.qty > 0 ? ' × ' + escHtml(String(l.qty)) : ''}</td>
      <td style="padding:6px 0 6px 10px;font-size:13px;color:#D5DC99;font-weight:700;text-align:right;white-space:nowrap;border-bottom:1px solid #2a2930">${escHtml(ext)}</td></tr>`;
  }).join('');
  const divNames = cfg.divs.concat(bid.customDivs || []).filter((d) => bid.divs.includes(d.id)).map((d) => d.name + ((bid.customDivs || []).some((x) => x.id === d.id) ? ' (added by bidder)' : '')).join(', ');
  const line = (k, v) => (v ? `<p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">${k}: <strong style="color:#E8EAE6">${escHtml(v)}</strong></p>` : '');
  const body = `
    <p style="margin:0 0 8px;font-size:16px;font-weight:700;color:#E8EAE6">${escHtml(bid.company)}${bid.lang === 'es' ? ' <span style="font-size:12px;font-weight:600;color:#9BA5A3">· filled out in Spanish</span>' : ''}</p>
    ${line('Contact', bid.contact)}${line('Email', bid.email)}${line('Phone', bid.phone)}${line('CSLB #', bid.license)}${line('Earliest start', bid.start)}
    ${line('Bidding', divNames)}
    ${(() => {
      if (!cfg.lines.some((x) => x.pre)) return '';
      const ch = bidChanges(cfg, bid);
      if (!ch.length) return '<p style="margin:14px 0 0;font-size:14px;color:#D5DC99;font-weight:700">No changes: he accepted every starting price and size.</p>';
      const tag = { changed: 'Changed', added: 'Added', removed: 'Removed', skipped: 'Not quoted' };
      return `<p style="margin:16px 0 6px;font-size:12px;font-weight:700;color:#D9A757;text-transform:uppercase;letter-spacing:.06em">What he changed · ${ch.length}</p>` +
        ch.map((c) => `<p style="margin:0 0 6px;font-size:13px;color:#E8EAE6"><strong>${tag[c.kind]}:</strong> ${escHtml(c.desc)}${c.after ? ' — ' + escHtml(c.after) : c.before ? ' — was ' + escHtml(c.before) : ''}${c.delta ? ` <span style="color:#9BA5A3">(${c.delta > 0 ? '+' : '−'}${escHtml(money(Math.abs(c.delta)))})</span>` : ''}</p>`).join('');
    })()}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:14px 0">${rows || '<tr><td style="color:#9BA5A3;font-size:13px">No line prices entered.</td></tr>'}</table>
    <p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Total on measured lines: <strong style="color:#D5DC99;font-size:18px">${escHtml(money(bid.total))}</strong></p>
    ${Object.entries(bid.specs || {}).map(([k, o]) => `<p style="margin:14px 0 4px;font-size:12px;font-weight:700;color:#9BA5A3;text-transform:uppercase;letter-spacing:.06em">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Trade')} · specs</p><p style="margin:0;font-size:13px;color:#E8EAE6">${Object.entries(o).map(([sk, sv]) => escHtml(sk) + ': ' + escHtml(Array.isArray(sv) ? sv.join(', ') : sv)).join(' · ')}</p>`).join('')}
    ${Object.entries(bid.timing || {}).map(([k, t]) => `<p style="margin:6px 0 0;font-size:13px;color:#9BA5A3">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Trade')} timing: <strong style="color:#E8EAE6">${escHtml([t.start ? 'start ' + t.start : '', t.days ? t.days + ' days on site' : '', t.warranty ? 'warranty ' + t.warranty : ''].filter(Boolean).join(' · '))}</strong></p>`).join('')}
    ${Object.entries(bid.details || {}).map(([k, t]) => `<p style="margin:14px 0 4px;font-size:12px;font-weight:700;color:#9BA5A3;text-transform:uppercase;letter-spacing:.06em">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Section')} · their approach</p><p style="margin:0;font-size:13px;color:#E8EAE6;white-space:pre-wrap">${escHtml(t)}</p>`).join('')}
    ${bid.notes ? `<p style="margin:14px 0 0;font-size:13px;color:#E8EAE6;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;padding:10px 12px">${escHtml(bid.notes)}</p>` : ''}`;
  const text = [`New quote: ${bid.company} · ${cfg.title}`, `Contact: ${bid.contact} ${bid.email} ${bid.phone}`, `Total (measured lines): ${money(bid.total)}`,
    ...(cfg.lines.some((x) => x.pre) ? ['', 'What he changed:', ...(bidChanges(cfg, bid).map((c) => `* ${c.kind}: ${c.desc}${c.after ? ' — ' + c.after : ''}`)), ''] : []),
    ...(bid.lines || []).filter((l) => num(bid.prices[l.id]) > 0).map((l) => `- ${l.desc}: ${money(bid.prices[l.id])}/${l.unit}${l.qty > 0 ? ' x ' + l.qty + ' = ' + money(num(bid.prices[l.id]) * l.qty) : ''}`),
    bid.notes ? `\nNotes: ${bid.notes}` : '', `\nOpen on the platform: ${siteOrigin(req)}${cfg.master ? `/proposal/${publicSlug(cfg.master)}/edit` : `/rfq/${publicSlug(cfg.slug)}/manage`}`].join('\n');
  return sendEmail({
    to: cfg.notify && cfg.notify.length ? cfg.notify : DEFAULT_NOTIFY,
    replyTo: bid.email || undefined,
    subject: `New quote · ${bid.company} · ${cfg.title} · ${money(bid.total)}`.slice(0, 150),
    html: emailLayout(`Request for quote · ${cfg.title}`, body, { label: cfg.master ? 'Open your master sheet' : 'Open bids on the platform', url: `${siteOrigin(req)}${cfg.master ? `/proposal/${publicSlug(cfg.master)}/edit` : `/rfq/${publicSlug(cfg.slug)}/manage`}` }),
    text,
  });
}

// ── site walkthrough ──
const WALK_MAX_ITEMS = 1500, PHOTO_MAX_B64 = 1400000, THUMB_MAX_B64 = 160000;
const B64_RE = /^[A-Za-z0-9+/=]+$/;
const blankWalk = (slug) => ({ slug, areas: [], items: [], createdAt: nowIso(), updatedAt: nowIso() });
// A bundled walk-seed-<slug>.json (typed-up site notes) is merged in once: areas matched by name, items appended.
async function loadWalk(slug) {
  const w = (await getJSON(`cg:walk:${slug}`)) || blankWalk(slug);
  let seed = null;
  try { seed = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'api', '_pages', `walk-seed-${slug}.json`), 'utf8')); } catch (e) { return w; }
  const rev = Math.round(num(seed.seedRev, 1000)) || 1;
  if (w.seeded && (w.seedRev || 1) >= rev) return w;
  // a newer seed replaces the earlier seed's items that nobody has touched; edited items, photos and field notes stay
  const fromSeed = (i) => i.seed || (!w.seedRev && i.by === (clean(seed.by, 80) || 'Site notes'));   // rev-1 items predate the marker
  if (w.seeded) w.items = w.items.filter((i) => !(fromSeed(i) && !i.editedAt && i.type !== 'photo'));
  const ids = {};
  for (const a of seed.areas || []) {
    const name = clean(a.name, 80); if (!name) continue;
    let ex = w.areas.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!ex) { ex = { id: 'a' + token(4), name }; w.areas.push(ex); }
    ids[a.key] = ex.id;
  }
  const kept = new Set(w.items.filter(fromSeed).map((i) => (i.lineId || '') + '|' + (i.label || i.text || '')));
  for (const it of seed.items || []) {
    if (!ids[it.area]) continue;
    const o = Object.assign({ id: 'i' + token(5), type: it.type === 'measure' ? 'measure' : 'note', at: nowIso(), by: clean(seed.by, 80) || 'Site notes', seed: rev },
      cleanItem({ area: ids[it.area], div: String(it.div || ''), text: it.text, label: it.label, qty: it.qty, unit: it.unit }),
      // a seed measurement can point at a seeded quote line, so "send to quote" fills that line instead of adding a duplicate
      it.lineId ? { lineId: clean(String(it.lineId), 40) } : {});
    if (kept.has((o.lineId || '') + '|' + (o.label || o.text || ''))) continue;   // an edited copy of this exact item is already there
    w.items.push(o);
  }
  // sections the seed retired go away once nothing is left in them (anything you added keeps them)
  const gone = new Set((seed.dropAreas || []).map((n) => String(n).toLowerCase()));
  if (gone.size) w.areas = w.areas.filter((a) => !gone.has(a.name.toLowerCase()) || w.items.some((i) => i.area === a.id));
  w.seeded = true; w.seedRev = rev;
  return saveWalk(w);
}
async function saveWalk(w) { w.updatedAt = nowIso(); await setJSON(`cg:walk:${w.slug}`, w); await redis(['SADD', 'cg:walks', w.slug]); return w; }
function cleanItem(it, prev) {
  const o = Object.assign({}, prev || {});
  if (typeof it.area === 'string') o.area = clean(it.area, 40);
  if (typeof it.div === 'string') o.div = clean(it.div, 40);
  if (typeof it.caption === 'string') o.caption = clean(it.caption, 300);
  if (typeof it.text === 'string') o.text = clean(it.text, 4000);
  if (typeof it.label === 'string') o.label = clean(it.label, 200);
  if (it.qty !== undefined) o.qty = num(it.qty);
  if (typeof it.unit === 'string') o.unit = clean(it.unit, 20);
  if (typeof it.inProposal === 'boolean') o.inProposal = it.inProposal;
  return o;
}
const photoUrl = (slug, id, size) => `/api/rfq?action=photo&slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(id)}&size=${size}`;
// a photo with no section takes its room's most-used section
function walkRoomDivs(w) {
  const roomDiv = {};
  for (const a of w.areas || []) {
    const c = {}; for (const x of w.items || []) if (x.area === a.id && x.div) c[x.div] = (c[x.div] || 0) + 1;
    roomDiv[a.id] = Object.keys(c).sort((p, q) => c[q] - c[p])[0] || '';
  }
  return roomDiv;
}
async function proposalPhotos(slug) {
  const w = await getJSON(`cg:walk:${slug}`);
  if (!w) return {};
  const areas = Object.fromEntries((w.areas || []).map((a) => [a.id, a.name]));
  const out = {};
  const roomDiv = walkRoomDivs(w);
  for (const it of w.items || []) {
    const div = it.div || roomDiv[it.area];
    if (it.type !== 'photo' || !it.inProposal || !div) continue;
    (out[div] = out[div] || []).push({ id: it.id, thumb: photoUrl(slug, it.id, 'thumb'), full: photoUrl(slug, it.id, 'full'), caption: it.caption || '', area: areas[it.area] || '' });
  }
  return out;
}

// ── editable client proposal: cg:propdoc:<slug> = { doc, updatedAt, by }
// doc = the whole proposal (hero, facts, objective, sections with price lines, schedule, payments, terms, approve box).
// The GC edits it at /proposal/<slug>/edit; /proposal/<slug> renders CG_PROP.doc (else the page's launch version).
const T = (v, n) => clean(v == null ? '' : String(v), n);
const arr = (v, n, f) => (Array.isArray(v) ? v : []).slice(0, n).map(f).filter(Boolean);
const strs = (v, n, len) => arr(v, n, (x) => T(String(x).replace(/^[•\-\s]+/, ''), len));
const ICON_SET = ['flask', 'shield', 'grid', 'ruler', 'stairs', 'home', 'check', 'clock', 'leaf', 'spark'];
function sanitizeDoc(d) {
  d = d && typeof d === 'object' ? d : {};
  const o = (x) => (x && typeof x === 'object' ? x : {});
  const h = o(d.hero), ad = o(d.address), ob = o(d.objective), obs = o(d.obs), iv = o(d.invest), sc = o(d.schedule), pay = o(d.payments), ac = o(d.accept);
  const ids = new Set();
  const uid = (v, pre) => { let id = T(v, 24).replace(/[^a-z0-9-]/gi, '') || pre + Math.random().toString(36).slice(2, 8); while (ids.has(id)) id += 'x'; ids.add(id); return id; };
  const pc = (v) => (v == null || v === '' ? undefined : Math.round(num(v, 500) * 100) / 100);
  return {
    mk: pc(d.mk),   // % added to every section on the client version
    status: T(d.status, 80),
    hero: { eyebrow: T(h.eyebrow, 120), lead: T(h.lead, 80), name: T(h.name, 80), intro: T(h.intro, 1200) },
    address: { line1: T(ad.line1, 120), line2: T(ad.line2, 120) },
    facts: arr(d.facts, 12, (f) => (f && (f.label || f.value) ? { label: T(f.label, 40), value: T(f.value, 40), sub: T(f.sub, 60) } : null)),
    factNote: T(d.factNote, 300),
    objective: { eyebrow: T(ob.eyebrow, 60), title: T(ob.title, 120), sub: T(ob.sub, 1200),
      pillars: arr(ob.pillars, 8, (x) => (x && (x.name || x.desc) ? { icon: ICON_SET.includes(x.icon) ? x.icon : 'check', name: T(x.name, 80), desc: T(x.desc, 400) } : null)) },
    obs: { title: T(obs.title, 120), sub: T(obs.sub, 600) },
    invest: { title: T(iv.title, 120), sub: T(iv.sub, 800), grandSub: T(iv.grandSub, 160), fine: T(iv.fine, 1200) },
    sections: arr(d.sections, 30, (x) => {
      if (!x || typeof x !== 'object') return null;
      const verify = x.type === 'verify';
      return {
        id: uid(x.id, 's'), name: T(x.name, 120) || 'New section', desc: T(x.desc, 600), type: verify ? 'verify' : 'priced',
        ins: ['fire', 'pre', 'elective', 'none'].includes(x.ins) ? x.ins : 'none',
        mk: pc(x.mk), fee: x.fee && typeof x.fee === 'object' ? { pct: pc(x.fee.pct) || 0 } : undefined,   // own %; or priced as a % of the job
        lines: verify ? [] : arr(x.lines, 40, (l) => (l && typeof l === 'object' ? {
          id: uid(l.id, 'l'), name: T(l.name, 240), qty: num(l.qty, 1e7), unit: T(l.unit, 24) || 'LS', rate: num(l.rate, 1e8), allow: !!l.allow, calc: T(l.calc, 3000),
        } : null)),
        items: strs(x.items, 30, 300), points: strs(x.points, 20, 300),
      };
    }),
    schedule: { title: T(sc.title, 120), sub: T(sc.sub, 600), steps: arr(sc.steps, 12, (x) => (x && (x.name || x.when) ? { when: T(x.when, 60), name: T(x.name, 120), desc: T(x.desc, 400) } : null)) },
    payments: { title: T(pay.title, 120), sub: T(pay.sub, 600), down: num(pay.down, 1e7), downName: T(pay.downName, 120), downNote: T(pay.downNote, 200),
      milestones: arr(pay.milestones, 12, (x) => (x && (x.name || x.pct) ? { name: T(x.name, 120), desc: T(x.desc, 200), pct: num(x.pct, 100) } : null)), note: T(pay.note, 600) },
    terms: arr(d.terms, 12, (x) => (x && (x.title || x.text || (x.items || []).length) ? { title: T(x.title, 120), text: T(x.text, 1500), items: strs(x.items, 20, 300) } : null)),
    accept: { title: T(ac.title, 120), sub: T(ac.sub, 600), fine: T(ac.fine, 400) },
    progress: d.progress && typeof d.progress === 'object' ? (() => { const pr = d.progress, st = (v) => (['done', 'now', 'next'].includes(v) ? v : 'next');
      return { title: T(pr.title, 120), sub: T(pr.sub, 600),
        phases: arr(pr.phases, 12, (x) => (x && x.name ? { name: T(x.name, 120), status: st(x.status), lock: !!x.lock || undefined, items: arr(x.items, 20, (i) => (i && i.name ? { name: T(i.name, 200), note: T(i.note, 300), status: st(i.status), cta: i.cta === 'approve' ? 'approve' : undefined } : null)) } : null)),
        payments: arr(pr.payments, 30, (x) => (x && (x.label || x.amount) ? { label: T(x.label, 120), date: T(x.date, 40), amount: num(x.amount, 1e8) } : null)) }; })() : undefined,
  };
}
// The master sheet holds the GC's own prices. This is the only form of it that ever goes to the client page:
// percentages are folded into the prices, then every trace of them (and the size notes) is dropped.
// Same function in proposal-edit.html (live preview) — keep the two identical.
function clientDoc(d) {
  const o = JSON.parse(JSON.stringify(d)), all = +o.mk || 0, lump = (u) => /^(LS|ALLOW)$/i.test(u || '');
  let job = 0;
  for (const s of o.sections || []) {
    if (s.type === 'verify' || s.fee) continue;
    const p = s.mk != null ? +s.mk : all;
    for (const x of s.lines || []) {
      if (p) { const v = (+x.rate || 0) * (1 + p / 100); x.rate = lump(x.unit) ? Math.round(v) : Math.round(v * 100) / 100; }
      job += lump(x.unit) ? +x.rate || 0 : (+x.qty || 0) * (+x.rate || 0);
    }
  }
  for (const s of o.sections || []) {
    if (s.fee && s.type !== 'verify') s.lines = [{ id: s.id + '-f', name: s.name, qty: 1, unit: 'LS', rate: Math.round(job * (+s.fee.pct || 0) / 100), allow: false }];
    delete s.mk; delete s.fee;
    for (const x of s.lines || []) delete x.calc;
  }
  delete o.mk;
  return o;
}

// ── versions of the master sheet for one GC or one sub: cg:propver:<slug> = [{ id, kind, name, pick, prices, note, sig, sentAt, open }]
// each version is a quote page of its own (cg:rfq:<id>, public at /rfq/<id>) holding a copy of only the sections and lines picked for him
async function listVersions(slug) {
  const vs = (await getJSON(`cg:propver:${slug}`)) || [];
  return Promise.all(vs.map(async (v) => Object.assign({}, v, { bids: await listBids(v.id) })));
}
function cleanPick(p) {
  const out = {};
  for (const [k, v] of Object.entries(p && typeof p === 'object' ? p : {}).slice(0, 40)) out[clean(String(k), 40)] = Array.isArray(v) ? v.slice(0, 60).map((x) => clean(String(x), 40)) : true;
  return out;
}
const PRIVATE_PAGE = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Private proposal</title><body style="background:#F4EFE7;color:#2E2924;font:16px/1.6 system-ui,sans-serif;text-align:center;padding:20vh 24px"><p><b>This proposal is private.</b></p><p>Open it with the link your contractor sent you.</p></body>';

function propdocSeed(slug) { try { return JSON.parse(readPage(`propdoc-seed-${slug}.json`)); } catch (e) { return null; } }

// ── project page (/progress/<slug>): one record, three views — homeowner, GC (edits), and each sub (only their own items).
// Threads are append-only: every message, status change and checked agenda line is kept with who and when.
const cookieVal = (req, k) => { try { return String(parseCookies(req)[k] || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60); } catch (e) { return ''; } };
const PM_HOME_WALK = {"on": true, "goal": "Walk both HVAC systems and every duct route with the HVAC company, so their quote covers exactly what the fire requires us to replace. Nothing missed, nothing extra.", "about": ["These notes come from the HVAC report on your house dated Mar 15.", "We use it to confirm on site exactly what has to be replaced after the fire, so the new quote is accurate."]};
const PM_KEY = (s) => `cg:pm:${s}`, PM_MSG = (s, i) => `cg:pmmsg:${s}:${i}`, PM_SEEN = (s, i) => `cg:pmseen:${s}:${i}`;
const PM_TYPES = ['note', 'question', 'decision', 'todo', 'proposal'];
function pmSeed(slug) { try { return JSON.parse(readPage(`pm-seed-${slug}.json`)); } catch (e) { return null; } }
function sanitizePm(d, prev) {
  d = d && typeof d === 'object' ? d : {};
  const o = (x) => (x && typeof x === 'object' ? x : {}), pj = o(d.project), st = (v) => (['done', 'now', 'next'].includes(v) ? v : 'next');
  const was = Object.fromEntries((((prev || {}).people) || []).map((p) => [p.id, p]));
  const ids = new Set(), uid = (v, pre) => { let id = T(v, 24).replace(/[^a-z0-9-]/gi, '') || pre + Math.random().toString(36).slice(2, 8); while (ids.has(id)) id += 'x'; ids.add(id); return id; };
  const people = arr(d.people, 30, (p) => {
    if (!p || !(p.name || p.company || p.trade)) return null;
    const id = uid(p.id, 'p'), role = ['pm', 'gc', 'sub'].includes(p.role) ? p.role : 'sub';
    const w = was[id] || {}, open = role === 'sub' && (w.id ? !!w.open : !!p.open);
    const key = role === 'pm' || open ? undefined : (w.key || token(18));   // private links are made here, never taken from the browser
    const tier = role === 'pm' ? 1 : role === 'gc' ? (+p.tier === 1 ? 1 : 2) : undefined;   // Tier 1 = master controls, Tier 2 = GC/PM who reports to Tier 1
    const peek = open && (w.id ? !!w.peek : !!p.peek);   // invite shows the trade's items before sign-up (off by default: register first)
    return { id, role, tier, open: open || undefined, peek: peek || undefined, bidFor: w.bidFor || undefined, status: w.status || undefined, joinedAt: w.joinedAt || undefined, name: T(p.name, 80), company: T(p.company, 120), trade: T(p.trade, 60), license: T(p.license, 60), phone: T(p.phone, 40), email: T(p.email, 120), key };
  });
  const pid = new Set(people.map((p) => p.id));
  const item = (x) => (x && x.name ? {
    id: uid(x.id, 'i'), name: T(x.name, 200), note: T(x.note, 300), status: st(x.status), who: strs(x.who, 10, 24).filter((w) => pid.has(w)),
    cta: x.cta === 'approve' ? 'approve' : undefined,
    // home: the brief shared with the homeowner, in her words
    home: x.home && x.home.on ? { on: true, goal: T(x.home.goal, 1500), about: strs(x.home.about, 6, 300) } : undefined,
    when: T(x.when, 80), where: T(x.where, 160), goal: T(x.goal, 1500),
    agenda: arr(x.agenda, 30, (a) => (a && a.text ? { text: T(a.text, 400), done: !!a.done, by: T(a.by, 80), at: T(a.at, 40), note: T(a.note, 3000), noteBy: T(a.noteBy, 80), noteAt: T(a.noteAt, 40) } : null)),
    refs: arr(x.refs, 10, (r) => (r && (r.title || (r.lines || []).length) ? { title: T(r.title, 120), lines: strs(r.lines, 30, 300) } : null)),
    bring: strs(x.bring, 20, 300),
    proposal: x.proposal && typeof x.proposal === 'object' ? { status: x.proposal.status === 'received' ? 'received' : 'pending', note: T(x.proposal.note, 1000), ask: T(x.proposal.ask, 1000), by: T(x.proposal.by, 30), file: T(x.proposal.file, 40), link: /^https:\/\//.test(String(x.proposal.link || '')) ? T(x.proposal.link, 500) : '' } : undefined,
  } : null);
  return {
    project: { address: T(pj.address, 120), city: T(pj.city, 120), title: T(pj.title, 120), client: T(pj.client, 80), askLang: pj.askLang === undefined ? true : !!pj.askLang },   // ask for the language on the first visit (new projects); Goucher keeps just the toggle
    people,
    phases: arr(d.phases, 12, (ph) => (ph && ph.name ? { id: uid(ph.id, 'ph'), name: T(ph.name, 120), status: st(ph.status), lock: !!ph.lock, items: arr(ph.items, 30, item) } : null)),
  };
}
async function loadPm(slug) {
  const seed = pmSeed(slug); if (!seed) return null;
  let r = storageReady() ? await getJSON(PM_KEY(slug)).catch(() => null) : null;
  if (!r || (+seed.seedRev || 0) > (+r.seedRev || 0)) {
    r = { data: sanitizePm(seed, r && r.data), seedRev: +seed.seedRev || 0, updatedAt: nowIso(), by: 'seed', approvedAt: (r && r.approvedAt) || '' };
    if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  if ((+r.mig || 0) < 1) {   // Dec 29: HVAC becomes an open invite; drop the "not in that report's estimate" notes
    for (const p of r.data.people) if (p.role === 'sub' && !p.name && !p.company && !p.bidFor) { p.open = true; delete p.key; }
    for (const it of pmItems(r.data)) if (it.refs) it.refs = it.refs.filter((x) => !/^Not in that report/.test(x.title || ''));
    r.mig = 1; if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  if ((+r.mig || 0) < 2 && slug === '1329goucher') {   // Goucher's HVAC invite shows the project before sign-up (Ben, Dec 28); other invites register first
    const h = r.data.people.find((p) => p.id === 'hvac' && p.open); if (h) h.peek = true;
    r.mig = 2; if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  if ((+r.mig || 0) < 3 && slug === '1329goucher') {   // the install reads "HVAC system" (Ben, Dec 28)
    const it = pmItems(r.data).find((i) => i.id === 'hvac-install' && /^Two new HVAC systems/.test(i.name)); if (it) { it.name = 'HVAC system'; it.note = 'Two new systems and ductwork · Weeks 2–6'; }
    r.mig = 3; if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  if ((+r.mig || 0) < 4 && slug === '1329goucher') {   // Maria gets the HVAC walkthrough checklist and review notes (Ben, Dec 28)
    const it = pmItems(r.data).find((i) => i.id === 'hvac-walk'); if (it && !it.home) it.home = PM_HOME_WALK;
    r.mig = 4; if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  if ((+r.mig || 0) < 5 && slug === '1329goucher') { r.data.project.askLang = false; r.mig = 5; if (storageReady()) await setJSON(PM_KEY(slug), r); }   // Goucher: toggle only (Ben, Dec 28)
  if ((+r.mig || 0) < 6 && slug === '1329goucher') {   // walkthrough moved to Sat, Jan 2 at 9 AM (Ben, Jan 1)
    const it = pmItems(r.data).find((i) => i.id === 'hvac-walk'); if (it && /Dec 29/.test(it.when || '')) it.when = 'Sat, Jan 2, 2027 · 9:00 AM';
    r.mig = 6; if (storageReady()) await setJSON(PM_KEY(slug), r);
  }
  r.slug = slug;
  if (r.approvedAt === '2026-12-29T02:19:12.125Z') { r.approvedAt = ''; if (storageReady()) await setJSON(PM_KEY(slug), r); }   // Dec 28 test click on a preview link, not Maria
  return r;
}
async function pmWho(req, r, g, s) {
  const ppl = r.data.people; PM_D = r.data;
  if (!s) s = cookieVal(req, `cg_pms_${r.slug || ''}`);
  if (s) { const p = ppl.find((x) => x.role === 'sub' && x.key && x.key === s); if (p) return { role: 'sub', me: p }; }
  if (g) { const p = ppl.find((x) => x.role === 'gc' && x.key && x.key === g); if (p) return { role: 'gc', tier: p.tier === 1 ? 1 : 2, me: p }; }
  const u = await currentUser(req).catch(() => null);
  if (u && u.admin) return { role: 'gc', tier: 1, admin: true, me: ppl.find((x) => x.role === 'pm') || { id: 'pm', role: 'pm', name: u.name || 'Admin', company: 'Common Ground' } };
  return { role: 'client', me: null };
}
const PM_ACT = (s) => `cg:pmact:${s}`;
// Tier 2 runs the job day to day; structure stays with Tier 1: who is on the team and at what tier, locks, and removing items or phases.
function pmTier2(prev, next) {
  const pp = Object.fromEntries(prev.people.map((p) => [p.id, p]));
  next.people = next.people.map((p) => (pp[p.id] ? Object.assign({}, p, { role: pp[p.id].role, tier: pp[p.id].tier, key: pp[p.id].key }) : Object.assign(p, p.role === 'sub' ? {} : { role: 'sub', tier: undefined })));
  for (const p of prev.people) if (!next.people.some((x) => x.id === p.id)) next.people.push(p);   // can't remove anyone
  const np = Object.fromEntries(next.phases.map((ph) => [ph.id, ph]));
  for (const ph of prev.phases) {
    if (!np[ph.id]) { next.phases.push(ph); continue; }                                            // can't remove a phase
    np[ph.id].lock = ph.lock;                                                                       // can't lock or unlock
    for (const it of ph.items) if (!pmItems(next).some((x) => x.id === it.id)) np[ph.id].items.push(it);   // can't remove an item
  }
  return next;
}
function pmDiff(a, b) {
  const out = [], ia = Object.fromEntries(pmItems(a).map((i) => [i.id, i])), SL = { done: 'Done', now: 'In progress', next: 'Up next' };
  const F = { name: 'name', note: 'note', when: 'time', where: 'place', goal: 'goal', agenda: 'checklist', refs: 'background', bring: 'bring list', proposal: 'proposal', who: 'who it\'s shared with' };
  for (const it of pmItems(b)) {
    const o = ia[it.id];
    if (!o) { out.push(`added ${it.name}`); continue; }
    if (o.status !== it.status) out.push(`moved ${it.name} to ${SL[it.status]}`);
    const ch = Object.keys(F).filter((k) => JSON.stringify(o[k] || '') !== JSON.stringify(it[k] || ''));
    if (ch.length) out.push(`edited ${it.name}: ${ch.map((k) => F[k]).join(', ')}`);
  }
  const pa = Object.fromEntries(a.people.map((p) => [p.id, p]));
  for (const p of b.people) { if (!pa[p.id]) out.push(`added ${p.company || p.name}${p.trade ? ' (' + p.trade + ')' : ''} to the team`); else if (['name', 'company', 'trade', 'phone', 'email', 'license'].some((k) => (pa[p.id][k] || '') !== (p[k] || ''))) out.push(`edited ${p.company || p.name}'s details`); }
  const ph = Object.fromEntries(a.phases.map((x) => [x.id, x]));
  for (const x of b.phases) { if (!ph[x.id]) out.push(`added the phase ${x.name}`); else if (ph[x.id].status !== x.status || ph[x.id].name !== x.name) out.push(`updated the phase ${x.name}`); }
  return out.slice(0, 20);
}
async function pmReport(slug, by, lines, item) {
  const at = nowIso();
  for (const t of lines) await redis(['LPUSH', PM_ACT(slug), JSON.stringify({ at, by, text: T(t, 300), item: item || '' })]);
  await redis(['LTRIM', PM_ACT(slug), '0', '199']);
}
const PM_DOCS = (s) => `cg:pmdocs:${s}`, PM_DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'], PM_DOC_MAX = 4_000_000; // base64 chars ≈ 3 MB
const pmDocsList = async (slug) => (await getJSON(PM_DOCS(slug)).catch(() => null)) || [];
// what a sub sees of their own upload (CG's read and the GC's decision stay with the GC side)
const pmDocPublic = (x, gc) => (gc ? x : { id: x.id, item: x.item, kind: x.kind, name: x.name, type: x.type, size: x.size, at: x.at, by: x.by, byId: x.byId, byName: x.byName, note: x.note, state: x.used ? 'added' : 'review' });
// CG filter: read the raw document and pull out what the GC needs, checked against the item's own questions
async function pmReadDoc(slug, doc, it) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const data = await redis(['GET', `cg:file:${doc.id}`]).catch(() => null);
  if (!data) return null;
  const block = doc.type === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: doc.type, data } };
  const qs = (it.agenda || []).map((a, i) => `${i + 1}. ${a.text}`).join('\n');
  const prompt = `You are Common Ground's document filter for a residential construction project. A ${doc.byTrade || 'subcontractor'} uploaded this ${doc.kind === 'proposal' ? 'proposal / quote' : 'document'} for the item "${it.name}".
Read it and reply with ONLY a JSON object, no prose:
{"title":"what the document is, a few words","company":"company on the document or empty","summary":"two plain sentences on what it covers","total":"the total price exactly as written, or empty","lines":[{"desc":"line item or scope piece","amount":"price as written, or empty"}],"exclusions":["what it says is not included"],"schedule":"dates or durations it gives, or empty","answers":[{"q":1,"a":"what the document says about that question, or empty"}],"flags":["anything unclear, missing or that conflicts with the questions"]}
The questions the GC needs answered for this item:
${qs || '(none listed)'}
Only report what is in the document. Never invent prices, quantities or dates.`;
  try {
    const resp = await fetch(process.env.CG_ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: process.env.CG_AI_MODEL || 'claude-sonnet-5', max_tokens: 3000, messages: [{ role: 'user', content: [block, { type: 'text', text: prompt }] }] }),
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok) return null;
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'), m = text.match(/\{[\s\S]*\}/);
    const x = m ? JSON.parse(m[0]) : null;
    if (!x) return null;
    return { title: T(x.title, 120), company: T(x.company, 120), summary: T(x.summary, 600), total: T(x.total, 60), schedule: T(x.schedule, 200),
      lines: arr(x.lines, 60, (l) => (l && l.desc ? { desc: T(l.desc, 240), amount: T(l.amount, 40) } : null)), exclusions: strs(x.exclusions, 20, 240),
      answers: arr(x.answers, 30, (a) => (a && a.a ? { q: Math.max(1, Math.min(30, +a.q || 1)), a: T(a.a, 400) } : null)), flags: strs(x.flags, 12, 300), at: nowIso() };
  } catch (e) { return null; }
}
const pmItems = (d) => d.phases.flatMap((ph) => ph.items);
const pmSlotOpen = (d, me) => { if (!me || !me.bidFor || me.status === 'passed') return false; const hired = d.people.find((p) => p.bidFor === me.bidFor && p.status === 'hired'); return !hired || hired.id === me.id; };
const pmSees = (d, me, it) => (it.who || []).includes(me.id) || (!!me.bidFor && (it.who || []).includes(me.bidFor) && pmSlotOpen(d, me));
let PM_D = null;   // the record being checked (set by pmWho)
const pmCanItem = (who, it) => !!it && (who.role === 'gc' || (who.role === 'sub' && pmSees(PM_D, who.me, it)));
// each bidder talks to the GC in their own thread on an item; everyone else shares the item's thread
const pmTk = (it, who, to) => (who.role === 'sub' && who.me.bidFor ? `${it}~${who.me.id}` : to ? `${it}~${to}` : it);
const pmBy = (who) => ({ id: who.me.id, name: who.me.name || who.me.company || who.me.trade || 'Sub', company: who.me.company, role: who.me.role, tier: who.tier || undefined });
function pmPublic(r, who) {
  const d = JSON.parse(JSON.stringify(r.data)), nokey = (p) => { delete p.key; return p; };
  if (who.role === 'gc') { d.people.forEach(nokey); return d; }
  if (who.role === 'sub') {
    const me = r.data.people.find((p) => p.id === who.me.id) || who.me;
    d.phases = d.phases.map((ph) => Object.assign(ph, { items: ph.items.filter((i) => pmSees(r.data, me, i)) })).filter((ph) => ph.items.length);
    d.phases.forEach((ph) => ph.items.forEach((i) => (i.agenda || []).forEach((a) => { delete a.note; delete a.noteBy; delete a.noteAt; })));
    if (me.bidFor) d.phases.forEach((ph) => ph.items.forEach((i) => { if (i.proposal) i.proposal = { status: i.proposal.by === me.id ? 'received' : 'pending', note: i.proposal.by === me.id ? i.proposal.note : (i.proposal.ask || (i.proposal.status === 'pending' ? i.proposal.note : '')) }; }));
    d.people = d.people.filter((p) => p.role !== 'sub' || p.id === who.me.id).map(nokey);
    d.project = { address: d.project.address, city: d.project.city, title: d.project.title };
    return d;
  }
  d.phases.forEach((ph) => ph.items.forEach((i) => (i.agenda || []).forEach((a) => { delete a.note; delete a.noteBy; delete a.noteAt; })));
  d.phases.forEach((ph) => ph.items.forEach((i) => {
    if (i.home && i.home.on) {   // the homeowner gets the same checklist and review notes, without the trade's bring list or proposal
      if (i.home.goal) i.goal = i.home.goal;
      if (i.home.about && i.home.about.length) i.refs = (i.refs || []).map((r) => (r.title === 'About these notes' ? { title: r.title, lines: i.home.about } : r));
      i.forHome = true; delete i.bring; delete i.proposal; delete i.home; return;
    }
    delete i.agenda; delete i.refs; delete i.bring; delete i.proposal; delete i.home;
  }));
  d.people = d.people.filter((p) => !p.bidFor).map((p) => ({ id: p.id, role: p.role, name: p.name, company: p.company, trade: p.trade }));   // companies quoting stay between them and the GC
  return d;
}
async function pmThreads(slug, items, who, people) {
  const out = {}, seen = {}, keys = [];
  for (const it of items) {
    if (who && who.role === 'sub' && who.me.bidFor) { keys.push(`${it.id}~${who.me.id}`); continue; }
    keys.push(it.id);
    if (who && who.role === 'gc') for (const p of people || []) if (p.bidFor && (it.who || []).includes(p.bidFor)) keys.push(`${it.id}~${p.id}`);
  }
  await Promise.all(keys.map(async (k) => {
    const [m, sn] = await Promise.all([redis(['LRANGE', PM_MSG(slug, k), '0', '499']).catch(() => []), redis(['HGETALL', PM_SEEN(slug, k)]).catch(() => [])]);
    if (m && m.length) out[k] = m.map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
    if (sn && sn.length) { seen[k] = {}; for (let i = 0; i < sn.length; i += 2) seen[k][sn[i]] = sn[i + 1]; }
  }));
  return { msgs: out, seen };
}
const pmLog = (slug, it, by, text) => redis(['RPUSH', PM_MSG(slug, it), JSON.stringify({ id: token(6), at: nowIso(), by, type: 'log', text: T(text, 600) })]);
// before approval the project lives at /preconstruction-progress/<address>, after it at /progress/<address>; the trade on the end names the view
const pmStage = (r) => (r.approvedAt ? 'progress' : 'preconstruction-progress');
const pmSlugify = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
// /hvac is the open invite every HVAC company quotes from; the one that's hired gets /hvac-<company>
const pmTrade = (p) => (!p ? '' : p.role === 'pm' ? 'master' : p.role === 'gc' ? 'gc' : p.role === 'sub' ? (pmSlugify(p.trade) || 'sub') + (p.bidFor && p.status === 'hired' ? '-' + (pmSlugify(p.company || p.name) || 'hired') : '') : '');
const pmPath = (r, slug, p) => `/${pmStage(r)}/${publicSlug(slug)}/${p ? pmTrade(p) : 'homeowner'}`;   // the homeowner's link ends in /homeowner
function pmLinks(req, r, slug, who) {
  const base = `${siteOrigin(req)}/${pmStage(r)}/${publicSlug(slug)}`, L = {};
  for (const p of r.data.people) {
    if (p.role === 'sub' && p.open) L[p.id] = `${base}/${pmTrade(p)}`;
    else if (p.role === 'sub' && p.key) L[p.id] = `${base}/${pmTrade(p)}?s=${p.key}`;
    if (p.role === 'gc' && p.key && who.tier === 1) L[p.id] = `${base}/gc?g=${p.key}`;
  }
  L.client = `${base}/homeowner`;
  if (who.tier === 1) L.master = `${base}/master`;
  return L;
}
// Spanish for the project page: one cached CG translation per English string, shared by every project and view
async function pmTranslate(texts, lang = 'es') {
  const LN = { es: 'clear, natural Latin American Spanish for construction crews and homeowners in Los Angeles. Use "tú"', el: 'clear, natural Modern Greek for construction crews and homeowners. Use the polite plural (εσείς)' }[lang] || 'clear Spanish', HK = `cg:tr:${lang}`;
  const crypto = await import('node:crypto'), h = (t) => crypto.createHash('sha1').update(t).digest('hex').slice(0, 20);
  const keys = texts.map(h), got = (await redis(['HMGET', HK, ...keys]).catch(() => [])) || [], out = texts.map((t, i) => got[i] || null);
  const miss = texts.map((t, i) => (out[i] ? -1 : i)).filter((i) => i >= 0);
  if (miss.length && !process.env.ANTHROPIC_API_KEY) out.why = 'no_key';
  if (miss.length && process.env.ANTHROPIC_API_KEY) {
    for (let k = 0; k < miss.length; k += 60) {
      const part = miss.slice(k, k + 60), src = part.map((i) => texts[i]);
      try {
        const resp = await fetch(process.env.CG_ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: process.env.CG_AI_MODEL || 'claude-sonnet-5', max_tokens: 6000, messages: [{ role: 'user', content: `Translate each string in this JSON array from English to ${LN}. Keep names of people and companies, street addresses, brand and product names, model numbers, units (ft, BTU, ton, MB), prices and dates' numbers exactly as written. Keep any leading or trailing punctuation. Reply with ONLY a JSON array of the same length, in the same order.\n${JSON.stringify(src)}` }] }),
        });
        const j = await resp.json().catch(() => ({})), text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''), m = text.match(/\[[\s\S]*\]/);
        if (!resp.ok) out.why = `ai_${resp.status}:${T((j.error && j.error.type) || '', 40)}`;
        const arr2 = m ? JSON.parse(m[0]) : null;
        if (Array.isArray(arr2) && arr2.length === src.length) {
          const kv = [];
          part.forEach((i, n) => { const v = T(arr2[n], 1200); if (v) { out[i] = v; kv.push(keys[i], v); } });
          if (kv.length) await redis(['HSET', HK, ...kv]);
        }
      } catch (e) { /* stays English */ }
    }
  }
  return out;
}
// what a link shows when it's texted or shared: a title and one line for each view
function pmMeta(html, r, view) {
  const pj = r.data.project || {}, addr = pj.address || 'Your project', lead = pmItems(r.data).find((i) => i.status === 'now' && i.home && i.home.on), walk = pmItems(r.data).find((i) => i.status === 'now');
  const M = {
    homeowner: [`Your Home · ${addr}`, lead ? `${lead.name}${lead.when ? ' · ' + lead.when : ''}. Your checklist, review notes and every phase of your project.` : 'Every phase of your project, what\'s done and what\'s next.'],
    trade: [`${(walk && walk.name) || 'Your invite'} · ${addr}`, walk ? `${walk.when ? walk.when + '. ' : ''}The walkthrough brief, checklist and where to send your proposal.` : 'Your part of the project and where to send your proposal.'],
    gc: [`${addr} · General contractor`, 'Every phase, item and conversation on the job.'],
    master: [`${addr} · Master`, 'The whole project, the team and everything reported to you.'],
  }[view] || [`${addr} · Common Ground`, 'Your project on Common Ground.'];
  const t = escHtml(M[0]), d = escHtml(M[1]);
  return html.replace('<title>Project · Common Ground</title>', `<title>${t}</title>\n<meta name="description" content="${d}">\n<meta property="og:title" content="${t}">\n<meta property="og:description" content="${d}">\n<meta property="og:site_name" content="Common Ground">\n<meta property="og:type" content="website">\n<meta name="twitter:card" content="summary">`);
}
async function loadPropdoc(slug) { return (await getJSON(`cg:propdoc:${slug}`)) || null; }

async function requireAdmin(req, res) {
  if (!storageReady()) { res.status(503).json({ error: 'storage_not_configured' }); return null; }
  const u = await currentUser(req);
  if (!u) { res.status(401).json({ error: 'sign_in_required' }); return null; }
  if (!u.admin) { res.status(403).json({ error: 'admin_only' }); return null; }
  return u;
}

export const config = { api: { bodyParser: { sizeLimit: '4.5mb' } } };   // project documents up to 3 MB

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {};
  let b = req.method === 'POST' ? (req.body || {}) : {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  const action = clean(req.method === 'GET' ? q.action : b.action, 30);
  const urlSlug = clean(String((req.method === 'GET' ? q.slug : b.slug) || ''), 62).toLowerCase();
  const slug = internalSlug(urlSlug), pubSlug = publicSlug(slug);
  const view = clean(q.view, 20);

  try {
    // ── pages
    if (req.method === 'GET' && !action) {
      // old name-based links → the address
      if (slug && urlSlug !== pubSlug) {
        const to = view === 'propedit' ? `/proposal/${pubSlug}/edit` : view === 'proposal' ? `/proposal/${pubSlug}` : view === 'manage' ? `/rfq/${pubSlug}/manage` : view === 'walk' ? `/walk/${pubSlug}` : `/rfq/${pubSlug}`;
        res.setHeader('Location', to); return res.status(308).end();
      }
      if (view === 'progress') {
        const r = await loadPm(slug);
        if (!r) return sendHtml(res, '<h1>Project not found</h1>', 404);
        const qs = q.s ? `?s=${encodeURIComponent(q.s)}` : q.g ? `?g=${encodeURIComponent(q.g)}` : q.k ? `?k=${encodeURIComponent(q.k)}` : '';
        let who = storageReady() ? await pmWho(req, r, String(q.g || ''), String(q.s || '')) : { role: 'client', me: null };
        const demoHost = process.env.VERCEL_ENV === 'preview' && who.role === 'client';
        // one address per stage and view: pre-approval links move to /progress by themselves once the homeowner approves
        const trade = clean(String(q.trade || ''), 40).toLowerCase(), slot = r.data.people.find((p) => p.open && pmTrade(p) === trade);
        if (who.role === 'client' && trade === 'master' && !demoHost) return sendHtml(res, PRIVATE_PAGE, 403);
        const previewAs = who.role === 'gc' && !!slot && !demoHost, previewHome = who.role === 'gc' && trade === 'homeowner' && !demoHost;   // the GC side opening a trade's or the homeowner's link sees exactly that view   // the GC side opening a trade's invite sees exactly what that trade sees
        const joining = (who.role === 'client' || previewAs) && !!slot && !demoHost;
        const want = demoHost || joining ? `/${pmStage(r)}/${pubSlug}` + (trade ? `/${trade}` : '') : pmPath(r, slug, who.role === 'client' || previewHome ? null : who.me);
        const have = `/${q.stage === 'pre' ? 'preconstruction-progress' : 'progress'}/${urlSlug}` + (q.trade ? `/${clean(String(q.trade), 30).toLowerCase()}` : '');
        if (canonicalRedirect(req, res, want + qs)) return;
        if (have !== want) { res.setHeader('Location', want + qs); return res.status(302).end(); }
        const demo = demoHost;
        if (joining) {   // anyone with the trade's link quotes from it: they add their name and company first
          let es = {}, el = {}; try { es = JSON.parse(readPage('pm-es.json')); el = JSON.parse(readPage('pm-el.json')); } catch (e) {}
          const look = slot.peek ? pmPublic(r, { role: 'sub', me: { id: '_invite', role: 'sub', bidFor: slot.id, status: 'viewed' } }) : { project: { address: r.data.project.address, city: r.data.project.city, title: r.data.project.title }, people: [], phases: [] };   // the trade's part of the project, read-only until they add their details
          return sendHtml(res, inject(pmMeta(readPage('progress.html'), r, 'trade'), 'CG_PM', { slug: pubSlug, es, el, askLang: !!r.data.project.askLang, stage: pmStage(r), role: 'join', slot: { id: slot.id, trade: slot.trade, path: trade, peek: !!slot.peek }, previewAs, data: look }));
        }
        if (who.role === 'client' && !demo) {
          const key = storageReady() ? await redis(['GET', `cg:propkey:${slug}`]).catch(() => null) : null;
          if (key && String(q.k || '') !== key) return sendHtml(res, PRIVATE_PAGE, 403);
        }
        await trackUsage();
        if (demo) who = { role: 'gc', tier: 1, demo: true, me: r.data.people.find((x) => x.role === 'pm') };
        if (previewHome) who = { role: 'client', me: null };
        const data = pmPublic(r, who), th = who.role === 'client' ? { msgs: {}, seen: {} } : await pmThreads(slug, pmItems(data), who, r.data.people);
        let es = {}, el = {}; try { es = JSON.parse(readPage('pm-es.json')); el = JSON.parse(readPage('pm-el.json')); } catch (e) {}
        return sendHtml(res, inject(pmMeta(readPage('progress.html'), r, who.role === 'client' ? 'homeowner' : who.role === 'sub' ? 'trade' : who.demo ? '' : who.tier === 1 ? 'master' : 'gc'), 'CG_PM', { slug: pubSlug, es, el, askLang: !!r.data.project.askLang, stage: pmStage(r), solo: demo ? clean(String(q.trade || ''), 30).toLowerCase() : '', role: who.role, demo: !!who.demo, admin: !!who.admin, me: who.me ? { id: who.me.id, name: who.me.name, company: who.me.company, role: who.me.role, trade: who.me.trade, tier: who.me.tier, bidFor: who.me.bidFor, status: who.me.bidFor && who.me.status !== 'passed' && !pmSlotOpen(r.data, who.me) ? 'passed' : who.me.status, phone: who.me.phone } : null,
          g: who.role === 'gc' && !who.admin && !who.demo ? String(q.g || '') : '', s: who.role === 'sub' ? String(q.s || cookieVal(req, `cg_pms_${slug}`) || '') : '',
          tier: who.tier || 0, activity: who.tier === 1 && !who.demo ? ((await redis(['LRANGE', PM_ACT(slug), '0', '39']).catch(() => [])) || []).map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean) : [],
          docs: who.role === 'client' ? [] : (await pmDocsList(slug)).filter((x) => pmItems(data).some((i) => i.id === x.item) && (who.role === 'gc' || x.byId === who.me.id)).map((x) => pmDocPublic(x, who.role === 'gc')),
          data, msgs: th.msgs, seen: th.seen, approvedAt: r.approvedAt || '', updatedAt: r.updatedAt, links: who.role === 'gc' && !who.demo ? pmLinks(req, r, slug, who) : null }));
      }
      if (view === 'proposal') {
        if (canonicalRedirect(req, res, `/proposal/${pubSlug}`)) return;
        let html; try { html = readPage(`proposal-${slug}.html`); } catch (e) { return sendHtml(res, '<h1>Proposal not found</h1>', 404); }
        const key = storageReady() ? await redis(['GET', `cg:propkey:${slug}`]).catch(() => null) : null;
        if (key && String(q.k || '') !== key && !(process.env.VERCEL_ENV === 'preview' && q.edit)) {
          const u = await currentUser(req).catch(() => null);
          if (!u || !u.admin) return sendHtml(res, PRIVATE_PAGE, 403);
        }
        await trackUsage();
        const photos = storageReady() ? await proposalPhotos(slug) : {};
        const ps = storageReady() ? await proposalSections(slug).catch(() => null) : null;
        const doc = storageReady() ? await loadPropdoc(slug).catch(() => null) : null;
        return sendHtml(res, inject(html, 'CG_PROP', { slug: pubSlug, photos, sections: ps && ps.sections, contingency: ps ? ps.contingency : 0, doc: doc && doc.doc ? clientDoc(doc.doc) : undefined, demo: process.env.VERCEL_ENV === 'preview', approvedAt: (((storageReady() && pmSeed(slug)) ? await loadPm(slug).catch(() => null) : null) || {}).approvedAt || '', respond: storageReady(), builder: storageReady() ? await builderFor(pubSlug).catch(() => null) : null }));
      }
      // a GC / sub version as he will see it: the page reads its content from the editor around it (or, in the demo, from this browser)
      if (view === 'version') return sendHtml(res, readPage('rfq.html').replace('</head>', `<script>window.CG_VSLUG=${safeJSON(pubSlug)};\n${readPage('version-view.js')}</script>\n</head>`));
      // demo copy only (Vercel preview hosts): open the editor without sign-in; the live site keeps the sign-in gate
      if (view === 'propedit' && process.env.VERCEL_ENV === 'preview') {
        if (canonicalRedirect(req, res, `/proposal/${pubSlug}/edit`)) return;
        const seed = propdocSeed(slug), doc = storageReady() ? await loadPropdoc(slug).catch(() => null) : null;
        const cfg = storageReady() ? await loadConfig(slug).catch(() => null) : null;
        return sendHtml(res, inject(readPage('proposal-edit.html'), 'CG_PEDIT', { me: null, demo: true, canPublish: false, slug: pubSlug, doc: doc ? clientDoc(doc.doc) : seed ? sanitizeDoc(seed.doc) : null, original: seed ? sanitizeDoc(seed.doc) : null, updatedAt: doc ? doc.updatedAt : '', by: doc ? doc.by : '', editable: !!(doc || seed), houseSf: cfg ? (cfg.houseSf || (slug === '1329goucher' ? 3400 : 0)) : 0 }));
      }
      if (view === 'manage' || view === 'index' || view === 'walk' || view === 'propedit') {
        const next = view === 'index' ? '/rfq' : view === 'walk' ? `/walk/${pubSlug}` : view === 'propedit' ? `/proposal/${pubSlug}/edit` : `/rfq/${pubSlug}/manage`;
        if (canonicalRedirect(req, res, next)) return;
        const loginData = (message, extra) => Object.assign({ project: '', role: '', invite: '', message: message || '', storage: storageReady(), next, adminPage: true }, extra || {});
        if (!storageReady()) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('The database isn\'t connected yet.')));
        await trackUsage();
        const u = await currentUser(req);
        const adminExists = !!(await redis(['GET', 'cg:admin:exists']));
        if (!u) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('', { adminExists })));
        if (!u.admin) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('Quote requests are managed by the platform admin.', { adminExists, signedIn: publicUser(u) })), 403);
        if ((view === 'manage' || view === 'walk') && slug) await loadConfig(slug); // seeds a bundled RFQ the first time it's opened
        if (view === 'walk') return sendHtml(res, inject(readPage('walk.html'), 'CG_WALK', { me: publicUser(u), slug: pubSlug }));
        if (view === 'propedit') {
          const seed = propdocSeed(slug), doc = await loadPropdoc(slug);
          const cfg = await loadConfig(slug).catch(() => null);
          return sendHtml(res, inject(readPage('proposal-edit.html'), 'CG_PEDIT', { me: publicUser(u), canPublish: true, key: (await redis(['GET', `cg:propkey:${slug}`])) || '', slug: pubSlug, doc: doc ? doc.doc : seed ? sanitizeDoc(seed.doc) : null, original: seed ? sanitizeDoc(seed.doc) : null, updatedAt: doc ? doc.updatedAt : '', by: doc ? doc.by : '', editable: !!(doc || seed), houseSf: cfg ? (cfg.houseSf || (slug === '1329goucher' ? 3400 : 0)) : 0 }));
        }
        return sendHtml(res, inject(readPage('rfq-manage.html'), 'CG_RFQM', { me: publicUser(u), slug: view === 'manage' ? pubSlug : '' }));
      }
      if (canonicalRedirect(req, res, `/rfq/${pubSlug}`)) return;
      if (!storageReady()) return sendHtml(res, '<h1>Quote requests are offline</h1>', 503);
      await trackUsage();
      const cfg = await loadConfig(slug);
      if (!cfg) return sendHtml(res, inject(readPage('rfq.html'), 'CG_RFQ', { missing: true }), 404);
      return sendHtml(res, inject(readPage('rfq.html'), 'CG_RFQ', publicConfig(cfg)));
    }

    if (!storageReady()) return res.status(503).json({ error: 'storage_not_configured' });

    // ── photos: public when shown in the proposal, otherwise platform admin only
    if (req.method === 'GET' && action === 'photo') {
      const id = clean(String(q.id || ''), 24), size = q.size === 'full' ? 'full' : 'thumb';
      const w = await getJSON(`cg:walk:${slug}`);
      const it = w && (w.items || []).find((x) => x.id === id && x.type === 'photo');
      if (!it) return res.status(404).json({ error: 'not_found' });
      if (!it.inProposal) { const u = await currentUser(req); if (!u || !u.admin) return res.status(404).json({ error: 'not_found' }); }
      const b64 = await redis(['GET', `cg:wph:${slug}:${id}:${size}`]);
      if (!b64) return res.status(404).json({ error: 'not_found' });
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', it.inProposal ? 'public, max-age=86400' : 'private, max-age=3600');
      return res.status(200).send(Buffer.from(b64, 'base64'));
    }

    // ── project page: a document someone uploaded, raw, to the GC side or the person who sent it
    if (req.method === 'GET' && action === 'pm-file') {
      const r = await loadPm(slug); if (!r) return res.status(404).end();
      const who = await pmWho(req, r, String(q.g || ''), String(q.s || ''));
      const x = (await pmDocsList(slug)).find((d) => d.id === clean(String(q.id || ''), 40));
      if (!x || who.role === 'client' || (who.role === 'sub' && x.byId !== who.me.id)) return res.status(404).end();
      const data = await redis(['GET', `cg:file:${x.id}`]);
      if (!data) return res.status(404).end();
      res.setHeader('Content-Type', x.type); res.setHeader('Content-Disposition', `inline; filename="${x.name.replace(/[^\w.\- ]/g, '_')}"`); res.setHeader('Cache-Control', 'private, max-age=600');
      return res.status(200).send(Buffer.from(data, 'base64'));
    }

    // ── public: homeowner approves or asks to discuss the proposal
    if (req.method === 'POST' && action === 'proposal-respond') {
      if (await rateLimited(`cg:rl:prop:${ip(req)}`, 10, 3600)) return res.status(429).json({ ok: false, error: 'Too many messages from this connection. Try again later.' });
      try { readPage(`proposal-${slug}.html`); } catch (e) { return res.status(404).json({ ok: false, error: 'Proposal not found' }); }
      const mode = b.mode === 'approve' ? 'approve' : b.mode === 'call' ? 'call' : 'discuss';
      if (process.env.VERCEL_ENV === 'preview') return res.status(200).json({ ok: true, demo: true, emailed: false });   // demo links never record or email a response
      const r = { mode, name: clean(b.name, 120) || 'Homeowner', note: clean(b.note, 3000), at: nowIso(), ip: ip(req) };
      if (mode === 'call') {
        r.phone = clean(b.phone, 40); r.day = clean(b.day, 20); r.slot = clean(b.slot, 40);
        if (r.phone.replace(/\D/g, '').length < 10) return res.status(400).json({ ok: false, error: 'Add a mobile number so we can text you' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day)) return res.status(400).json({ ok: false, error: 'Pick a day' });
      }
      await redis(['LPUSH', `cg:propresp:${slug}`, JSON.stringify(r)]);
      if (mode === 'approve') { const pm = await loadPm(slug).catch(() => null); if (pm && !pm.approvedAt) { pm.approvedAt = r.at; await setJSON(PM_KEY(slug), pm); } }
      const cfg = await getJSON(`cg:rfq:${slug}`);
      const title = (cfg && cfg.title ? cfg.title.split('·')[0].trim() : slug);
      let emailed = false;
      if (emailReady()) {
        const dayTxt = r.day ? new Date(r.day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '';
        const digits = (r.phone || '').replace(/[^\d+]/g, '');
        const head = mode === 'approve' ? 'approved the proposal' : mode === 'call' ? 'requested a call' : 'would like to discuss the proposal';
        const row = (k, v) => (v ? `<p style="margin:0 0 6px;font-size:14px;color:#9BA5A3">${k}: <strong style="color:#E8EAE6">${escHtml(v)}</strong></p>` : '');
        const body = `<p style="margin:0 0 12px;font-size:16px;font-weight:700;color:#E8EAE6">${escHtml(r.name)} ${head}.</p>` +
          (mode === 'call' ? row('Mobile', r.phone) + row('Day', dayTxt) + row('Time', r.slot) : '') +
          (r.note ? `<p style="margin:10px 0 0;font-size:14px;color:#E8EAE6;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;padding:10px 12px;white-space:pre-wrap">${escHtml(r.note)}</p>` : '');
        const subject = mode === 'approve' ? `${title} · Proposal approved · ${r.name}` : mode === 'call' ? `${title} · Call requested · ${r.name} · ${dayTxt}, ${(r.slot || '').split(' · ')[0]}` : `${title} · Homeowner wants to discuss · ${r.name}`;
        const m = await sendEmail({ to: (cfg && cfg.notify && cfg.notify.length) ? cfg.notify : DEFAULT_NOTIFY,
          subject: subject.slice(0, 150),
          html: emailLayout(`Proposal · ${title}`, body, mode === 'call' && digits ? { label: `Text ${r.name.split(' ')[0]}`, url: `sms:${digits}` } : { label: 'Open the proposal', url: `${siteOrigin(req)}/proposal/${pubSlug}` }),
          text: `${r.name} ${head} (${title}).` + (mode === 'call' ? `\nMobile: ${r.phone}\nDay: ${dayTxt}\nTime: ${r.slot}` : '') + (r.note ? '\n\n' + r.note : '') }).catch(() => null);
        emailed = !!(m && m.ok);
      }
      return res.status(200).json({ ok: true, emailed });
    }

    // ── project page: Spanish (anyone who can open the project)
    if (req.method === 'POST' && action === 'pm-tr') {
      if (!pmSeed(slug)) return res.status(404).json({ ok: false });
      const texts = (Array.isArray(b.texts) ? b.texts : []).slice(0, 150).map((t) => T(t, 600)).filter(Boolean);
      if (!texts.length) return res.status(200).json({ ok: true, es: [] });
      if (await rateLimited(`cg:rl:pmtr2:${ip(req)}`, 300, 3600)) return res.status(429).json({ ok: false, error: 'Too many translations. Try again shortly.' });
      const lang = ['es', 'el'].includes(b.lang) ? b.lang : 'es', es = await pmTranslate(texts, lang);
      return res.status(200).json({ ok: true, lang, en: texts, es, why: es.why || undefined });
    }

    // ── project page: GC saves, anyone on an item posts to its thread, checks agenda lines, marks it seen
    if (req.method === 'POST' && ['pm-save', 'pm-msg', 'pm-check', 'pm-seen', 'pm-me', 'pm-doc-up', 'pm-doc-read', 'pm-doc-use', 'pm-join', 'pm-status'].includes(action)) {
      const r = await loadPm(slug);
      if (!r) return res.status(404).json({ ok: false, error: 'Project not found' });
      if (action === 'pm-join') {   // a company quoting from the trade's open link
        if (process.env.VERCEL_ENV === 'preview') return res.status(200).json({ ok: true, demo: true });
        const slot = r.data.people.find((p) => p.open && pmTrade(p) === clean(String(b.trade || ''), 40).toLowerCase());
        if (!slot) return res.status(404).json({ ok: false, error: 'This invite is closed.' });
        if (await rateLimited(`cg:rl:pmjoin:${ip(req)}`, 10, 86400)) return res.status(429).json({ ok: false, error: 'Too many sign-ups today.' });
        const nm = T(b.name, 80), co = T(b.company, 120);
        if (!nm || !co || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.email || '')) || String(b.phone || '').replace(/\D/g, '').length < 10) return res.status(400).json({ ok: false, error: 'Add your name, company, email and mobile' });
        if (r.data.people.filter((p) => p.bidFor === slot.id).length >= 25) return res.status(409).json({ ok: false, error: 'This invite is full.' });
        const p = { id: 'b' + Date.now().toString(36) + token(3).replace(/[^a-zA-Z0-9]/g, ''), role: 'sub', trade: slot.trade, bidFor: slot.id, status: 'viewed', joinedAt: nowIso(), name: nm, company: co, phone: T(b.phone, 40), email: T(b.email, 120), license: '', key: token(18) };
        r.data.people.push(p); r.updatedAt = nowIso(); await setJSON(PM_KEY(slug), r);
        await pmReport(slug, { id: p.id, name: nm, company: co, role: 'sub' }, [`joined to quote the ${slot.trade}: ${co}`]);
        res.setHeader('Set-Cookie', `cg_pms_${slug}=${p.key}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
        return res.status(200).json({ ok: true });
      }
      const who = await pmWho(req, r, String(b.g || ''), String(b.s || ''));
      if (who.role === 'client') return res.status(401).json({ ok: false, error: 'Open your private link to do this.' });
      if (action === 'pm-status') {   // GC side: hire a bidder, pass on one, or reopen
        if (who.role !== 'gc') return res.status(403).json({ ok: false, error: 'Only the GC can do this.' });
        const p = r.data.people.find((x) => x.id === clean(String(b.id || ''), 30) && x.bidFor), st = ['hired', 'passed', 'bidding'].includes(b.status) ? b.status : '';
        if (!p || !st) return res.status(400).json({ ok: false, error: 'Pick a company and a status' });
        if (st === 'hired' && r.data.people.some((x) => x.bidFor === p.bidFor && x.status === 'hired' && x.id !== p.id)) return res.status(409).json({ ok: false, error: 'Another company is already hired for this. Undo that first.' });
        p.status = st === 'bidding' ? 'viewed' : st; r.updatedAt = nowIso(); await setJSON(PM_KEY(slug), r);
        const by = pmBy(who), L = { hired: `hired ${p.company || p.name}`, passed: `didn't select ${p.company || p.name}`, bidding: `reopened ${p.company || p.name}'s quote` }[st];
        for (const it of pmItems(r.data).filter((i) => (i.who || []).includes(p.bidFor))) await pmLog(slug, `${it.id}~${p.id}`, by, L);
        if (who.tier === 2) await pmReport(slug, by, [`${L} (${p.trade})`]);
        return res.status(200).json({ ok: true, data: pmPublic(r, who), links: pmLinks(req, r, slug, who) });
      }
      if (action === 'pm-save') {
        if (who.role !== 'gc') return res.status(403).json({ ok: false, error: 'Only the GC can edit the project.' });
        let next = sanitizePm(b.data, r.data);
        const by = pmBy(who), before = Object.fromEntries(pmItems(r.data).map((i) => [i.id, i]));
        if (who.tier !== 1) next = pmTier2(r.data, next);
        const report = who.tier !== 1 ? pmDiff(r.data, next) : [];
        const SL = { done: 'Done', now: 'In progress', next: 'Up next' };
        await Promise.all(pmItems(next).filter((i) => before[i.id] && before[i.id].status !== i.status).map((i) => pmLog(slug, i.id, by, `moved this to ${SL[i.status]}`)));
        r.data = next; r.updatedAt = nowIso(); r.by = by.name;
        await setJSON(PM_KEY(slug), r);
        if (report.length) await pmReport(slug, by, report);
        return res.status(200).json({ ok: true, data: pmPublic(r, who), links: pmLinks(req, r, slug, who), updatedAt: r.updatedAt });
      }
      if (action === 'pm-me') {   // anyone with a link can put their own name and mobile on the team card
        const p = r.data.people.find((x) => x.id === who.me.id);
        if (!p) return res.status(400).json({ ok: false, error: 'Open your private link to do this.' });
        const nm = T(b.name, 80), ph = T(b.phone, 40), co = T(b.company, 120);
        if (!nm) return res.status(400).json({ ok: false, error: 'Add your name' });
        const was = p.name; p.name = nm; if (ph) p.phone = ph; if (co && p.role === 'sub') p.company = co;
        r.updatedAt = nowIso(); await setJSON(PM_KEY(slug), r);
        if (who.role === 'sub' || who.tier === 2) await pmReport(slug, pmBy({ me: p, tier: who.tier }), [was ? `changed their name to ${nm}` : `added their name: ${nm}${p.trade ? ' (' + p.trade + ')' : ''}`]);
        return res.status(200).json({ ok: true, me: { id: p.id, name: p.name, company: p.company, role: p.role, trade: p.trade, tier: p.tier, phone: p.phone } });
      }
      if (action === 'pm-doc-read' || action === 'pm-doc-use') {
        const list = await pmDocsList(slug), x = list.find((d) => d.id === clean(String(b.id || ''), 40));
        const it = x && pmItems(r.data).find((i) => i.id === x.item);
        if (!x || !it || !(who.role === 'gc' || x.byId === who.me.id)) return res.status(404).json({ ok: false, error: 'Document not found' });
        if (action === 'pm-doc-read') {
          if (x.cg) return res.status(200).json({ ok: true, doc: pmDocPublic(x, who.role === 'gc') });
          if (await rateLimited(`cg:rl:pmread:${slug}`, 30, 3600)) return res.status(429).json({ ok: false, error: 'CG is busy reading documents. Try again shortly.' });
          const cg = await pmReadDoc(slug, x, it);
          x.status = cg ? 'read' : 'unread'; if (cg) x.cg = cg;
          await setJSON(PM_DOCS(slug), list);
          return res.status(200).json({ ok: true, doc: pmDocPublic(x, who.role === 'gc') });
        }
        if (who.role !== 'gc') return res.status(403).json({ ok: false, error: 'Only the GC adds documents to the project.' });
        const as = ['proposal', 'notes', 'dismiss'].includes(b.as) ? b.as : 'notes', by = pmBy(who);
        if (as === 'proposal') it.proposal = { ask: (it.proposal && (it.proposal.ask || (it.proposal.status === 'pending' ? it.proposal.note : ''))) || '', by: x.byId, status: 'received', note: (x.cg && x.cg.summary) || `${x.name}, uploaded ${x.at.slice(0, 10)}`, link: '', file: x.id };
        if (as === 'notes') { (it.refs = it.refs || []).push({ title: `From ${x.byName}: ${(x.cg && x.cg.title) || x.name}`, lines: x.cg ? [x.cg.summary].concat((x.cg.lines || []).map((l) => l.desc + (l.amount ? ' · ' + l.amount : '')), (x.cg.exclusions || []).map((e) => 'Not included: ' + e), x.cg.schedule ? ['Schedule: ' + x.cg.schedule] : []).filter(Boolean).slice(0, 30) : [x.name] }); }
        x.used = { as, at: nowIso(), by: by.name };
        await setJSON(PM_DOCS(slug), list); r.updatedAt = nowIso(); await setJSON(PM_KEY(slug), r);
        const bidder = r.data.people.find((p) => p.id === x.byId && p.bidFor);
        await pmLog(slug, bidder ? `${it.id}~${bidder.id}` : it.id, by, as === 'proposal' ? `accepted ${x.name} as ${x.byName}'s proposal` : as === 'notes' ? `added ${x.name} to this item's notes` : `set aside ${x.name}`);
        if (who.tier === 2) await pmReport(slug, by, [`${as === 'proposal' ? 'accepted' : as === 'notes' ? 'added' : 'set aside'} ${x.byName}'s ${x.name} on ${it.name}`], it.id);
        return res.status(200).json({ ok: true, doc: x, data: pmPublic(r, who) });
      }
      const it = pmItems(r.data).find((i) => i.id === clean(String(b.item || ''), 30));
      if (!pmCanItem(who, it)) return res.status(403).json({ ok: false, error: 'This item isn\'t shared with you.' });
      const to = who.role === 'gc' && b.to && r.data.people.some((p) => p.id === b.to && p.bidFor && (it.who || []).includes(p.bidFor)) ? clean(String(b.to), 30) : '', tk = pmTk(it.id, who, to);
      if (action === 'pm-seen') { await redis(['HSET', PM_SEEN(slug, tk), who.me.id, nowIso()]); return res.status(200).json({ ok: true }); }
      if (await rateLimited(`cg:rl:pm:${ip(req)}`, 120, 3600)) return res.status(429).json({ ok: false, error: 'Too many messages. Try again later.' });
      if (action === 'pm-doc-up') {
        if (await rateLimited(`cg:rl:pmdoc:${ip(req)}`, 30, 86400)) return res.status(429).json({ ok: false, error: 'Too many uploads today.' });
        const type = clean(String(b.type || ''), 40), data = typeof b.data === 'string' ? b.data : '';
        if (!PM_DOC_TYPES.includes(type)) return res.status(400).json({ ok: false, error: 'Upload a PDF or a photo (JPG, PNG).' });
        if (!data || data.length > PM_DOC_MAX || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(413).json({ ok: false, error: 'That file is over 3 MB. Send a smaller PDF, or photos of the pages.' });
        const list = await pmDocsList(slug);
        if (list.length >= 200) return res.status(409).json({ ok: false, error: 'This project has too many documents.' });
        const kind = b.kind === 'proposal' ? 'proposal' : 'doc', by = pmBy(who);
        const x = { id: 'pmd' + Date.now().toString(36) + token(3).replace(/[^a-zA-Z0-9]/g, ''), item: it.id, kind, name: T(b.name, 160) || (kind === 'proposal' ? 'Proposal' : 'Document'), type, size: Math.round(data.length * 0.75),
          note: T(b.note, 600), at: nowIso(), byId: who.me.id, byName: who.me.company || who.me.name || who.me.trade || 'Sub', byTrade: who.me.trade || '', by: by.name || by.company || who.me.trade || '', status: 'reading' };
        await redis(['SET', `cg:file:${x.id}`, data]);
        list.push(x); await setJSON(PM_DOCS(slug), list);
        if (kind === 'proposal' && who.me.bidFor) { const pp = r.data.people.find((q2) => q2.id === who.me.id); if (pp && !['hired', 'passed'].includes(pp.status)) { pp.status = 'proposal'; await setJSON(PM_KEY(slug), r); } }
        await pmLog(slug, tk, by.name ? by : Object.assign(by, { name: x.byName }), `uploaded ${kind === 'proposal' ? 'their proposal' : 'a document'}: ${x.name}`);
        if (who.tier === 2 || who.role === 'sub') await pmReport(slug, by.name ? by : Object.assign(by, { name: x.byName }), [`uploaded ${kind === 'proposal' ? 'their proposal' : 'a document'} on ${it.name}: ${x.name}`], it.id);
        return res.status(200).json({ ok: true, doc: pmDocPublic(x, who.role === 'gc') });
      }
      if (action === 'pm-check') {
        const a = (it.agenda || [])[+b.i];
        if (!a) return res.status(400).json({ ok: false, error: 'No such line' });
        if (typeof b.note === 'string') {   // the GC side's walkthrough note on one checklist line
          if (who.role !== 'gc') return res.status(403).json({ ok: false, error: 'Only the GC side takes notes here.' });
          const nt = T(b.note, 3000); if (nt === (a.note || '')) return res.status(200).json({ ok: true, line: a });
          a.note = nt; a.noteBy = who.me.name || who.me.company; a.noteAt = nowIso();
          await setJSON(PM_KEY(slug), r);
          if (nt) await pmLog(slug, it.id, pmBy(who), `noted on “${T(a.text.split(':')[0], 80)}”: ${T(nt, 400)}`);
          if (who.tier === 2 && nt) await pmReport(slug, pmBy(who), [`noted on ${it.name}: ${T(nt, 120)}`], it.id);
          return res.status(200).json({ ok: true, line: a });
        }
        a.done = !!b.done; a.by = a.done ? (who.me.name || who.me.company) : ''; a.at = a.done ? nowIso() : '';
        await setJSON(PM_KEY(slug), r);
        if (who.me.bidFor && who.me.status !== 'hired') return res.status(403).json({ ok: false, error: 'The GC ticks these on site.' });
        await pmLog(slug, it.id, pmBy(who), (a.done ? 'checked: ' : 'unchecked: ') + a.text);
        if (who.tier === 2) await pmReport(slug, pmBy(who), [`${a.done ? 'checked' : 'unchecked'} “${T(a.text, 80)}” on ${it.name}`], it.id);
        return res.status(200).json({ ok: true, line: a });
      }
      if (!who.me.name && b.name) { const p = r.data.people.find((x) => x.id === who.me.id); if (p) { p.name = T(b.name, 80); who.me = p; await setJSON(PM_KEY(slug), r); } }
      const text = T(b.text, 4000), type = PM_TYPES.includes(b.type) ? b.type : 'note';
      if (!text) return res.status(400).json({ ok: false, error: 'Write a message first' });
      const m = { id: token(6), at: nowIso(), by: pmBy(who), type, text };
      await redis(['RPUSH', PM_MSG(slug, tk), JSON.stringify(m)]);
      await redis(['HSET', PM_SEEN(slug, tk), who.me.id, m.at]);
      if (who.tier === 2 || who.role === 'sub') await pmReport(slug, m.by, [`posted a ${type === 'todo' ? 'to-do' : type} on ${it.name}: “${T(text, 90)}”`], it.id);
      return res.status(200).json({ ok: true, msg: m, tk });
    }

    // ── public: submit a quote
    if (req.method === 'POST' && action === 'submit') {
      if (await rateLimited(`cg:rl:rfq2:${ip(req)}`, 12, 3600)) return res.status(429).json({ ok: false, error: 'Too many submissions from this connection. Try again in an hour.' });
      const cfg = await loadConfig(slug);
      if (!cfg) return res.status(404).json({ ok: false, error: 'This quote request no longer exists.' });
      if (!cfg.open) return res.status(409).json({ ok: false, error: 'This quote request is closed.' });
      const company = clean(b.company, 160), contact = clean(b.contact, 160), email = clean(b.email, 200).toLowerCase(), phone = clean(b.phone, 60);
      if (!company) return res.status(400).json({ ok: false, error: 'Add your company name.' });
      if (!email && !phone) return res.status(400).json({ ok: false, error: 'Add an email or phone number so the GC can reach you.' });
      const divs = (Array.isArray(b.divs) ? b.divs : []).map(String).filter((d) => cfg.divs.some((x) => x.id === d));
      const prices = {}, lines = [], baseById = Object.fromEntries(cfg.lines.map((l) => [l.id, l]));
      // sections the bidder added (scope we didn't list)
      const idMap = {}, customDivs = [];
      for (const d of (Array.isArray(b.customDivs) ? b.customDivs : []).slice(0, 20)) {
        const sid = 'x' + clean(String(d && d.id || ''), 24).replace(/[^a-z0-9]/gi, '').slice(0, 20) || 'x' + token(4);
        idMap[String(d && d.id)] = sid; customDivs.push({ id: sid, name: clean(d && d.name, 120) || 'Additional scope' });
      }
      if (Array.isArray(b.lines)) {
        const seen = new Set();
        for (const it of b.lines.slice(0, 300)) {
          if (!it || typeof it !== 'object') continue;
          const base = baseById[String(it.id)];
          const price = Math.round(num(it.price, 1e7) * 100) / 100;
          if (base && !it.custom) {
            if (!divs.includes(base.div) || seen.has(base.id)) continue;
            seen.add(base.id);
            const l = { id: base.id, div: base.div, desc: clean(it.desc, 300) || base.desc, qty: num(it.qty), unit: clean(it.unit, 20) || base.unit, rate: base.rate };
            if (l.desc !== base.desc || l.qty !== base.qty || l.unit !== base.unit) l.orig = { desc: base.desc, qty: base.qty, unit: base.unit };
            if (base.pre) l.pre = base.pre;   // our starting price at the time, so his changes stay visible later
            lines.push(l); if (price > 0) prices[l.id] = price;
          } else if (it.custom) {
            const div = divs.includes(String(it.div)) ? String(it.div) : idMap[String(it.div)];
            const desc = clean(it.desc, 300);
            if (!div || (!desc && !price)) continue;
            const l = { id: 'c' + token(5), div, desc: desc || 'Added item', qty: num(it.qty), unit: clean(it.unit, 20) || 'LS', rate: 0, custom: true };
            lines.push(l); if (price > 0) prices[l.id] = price;
          }
        }
        // listed lines the page didn't send still belong to the sections they picked
        for (const l of cfg.lines) if (divs.includes(l.div) && !seen.has(l.id)) lines.push(Object.assign({ id: l.id, div: l.div, desc: l.desc, qty: l.qty, unit: l.unit, rate: l.rate, removed: true }, l.pre ? { pre: l.pre } : {}));
      } else {
        for (const l of cfg.lines.filter((x) => divs.includes(x.div))) {
          lines.push({ id: l.id, div: l.div, desc: l.desc, qty: l.qty, unit: l.unit, rate: l.rate });
          const p = num((b.prices || {})[l.id], 1e7); if (p > 0) prices[l.id] = Math.round(p * 100) / 100;
        }
      }
      if (!Object.keys(prices).length) return res.status(400).json({ ok: false, error: 'Enter a price on at least one line.' });
      const usedCustom = customDivs.filter((d) => lines.some((l) => l.div === d.id));
      // quick-tap specs and timing per trade
      const mapDiv = (k) => (divs.includes(String(k)) ? String(k) : idMap[String(k)]);
      const specs = {}, timing = {};
      for (const [k, v] of Object.entries(b.specs && typeof b.specs === 'object' ? b.specs : {}).slice(0, 40)) {
        const id = mapDiv(k); if (!id || !v || typeof v !== 'object') continue;
        const o = {};
        for (const [sk, sv] of Object.entries(v).slice(0, 20)) {
          const key = clean(String(sk), 40); if (!key) continue;
          const val = Array.isArray(sv) ? sv.slice(0, 12).map((x) => clean(String(x), 80)).filter(Boolean) : clean(String(sv || ''), 200);
          if (Array.isArray(val) ? val.length : val) o[key] = val;
        }
        if (Object.keys(o).length) specs[id] = o;
      }
      for (const [k, v] of Object.entries(b.timing && typeof b.timing === 'object' ? b.timing : {}).slice(0, 40)) {
        const id = mapDiv(k); if (!id || !v || typeof v !== 'object') continue;
        const t = { start: clean(String(v.start || ''), 40), days: Math.round(num(v.days, 3650)) || 0, warranty: clean(String(v.warranty || ''), 40) };
        if (t.start || t.days || t.warranty) timing[id] = t;
      }
      // the bidder's written approach per section
      const details = {};
      for (const [k, v] of Object.entries(b.details && typeof b.details === 'object' ? b.details : {}).slice(0, 40)) {
        const id = divs.includes(String(k)) ? String(k) : idMap[String(k)];
        const t = clean(String(v || ''), 4000);
        if (id && t) details[id] = t;
      }
      const bid = {
        id: token(6), submittedAt: nowIso(), company, contact, email, phone,
        license: clean(b.license, 40), start: clean(b.start, 80), notes: clean(b.notes, 3000),
        divs: divs.concat(usedCustom.map((d) => d.id)), customDivs: usedCustom, prices, lines, details, specs, timing, lang: b.lang === 'es' ? 'es' : 'en',
        status: 'new', gcNotes: '', edited: null, ip: ip(req),
      };
      bid.total = bidTotal(bid);
      await redis(['HSET', `cg:rfqbids:${slug}`, bid.id, JSON.stringify(bid)]);
      const mail = await emailBid(req, cfg, bid).catch(() => ({ ok: false }));
      return res.status(200).json({ ok: true, ref: bid.id.toUpperCase(), total: bid.total, emailed: !!(mail && mail.ok) });
    }

    // ── master sheet "Your builder": the GC directory (admin; open on preview hosts for the demo)
    if (req.method === 'GET' && action === 'gcp-list') {
      if (process.env.VERCEL_ENV !== 'preview') { const u = await currentUser(req); if (!u || !u.admin) return res.status(u ? 403 : 401).json({ error: 'admin_only' }); }
      return res.status(200).json({ ok: true, profiles: await listProfiles(), attach: await attachedTo(pubSlug) });
    }

    // ── GC console (platform admin)
    const me = await requireAdmin(req, res);
    if (!me) return;
    if (action === 'gcp-attach-save') {
      if (!SLUG_RE.test(pubSlug)) return res.status(400).json({ error: 'bad_slug' });
      const h = clean(String(b.handle || ''), 40).toLowerCase();
      if (!h) { await saveAttachment(pubSlug, '', []); return res.status(200).json({ ok: true, attach: null, builder: null }); }
      const p = await getProfile(h);
      if (!p) return res.status(404).json({ error: 'That builder isn\u2019t on the platform.' });
      const names = (p.groups || []).map((g) => g.name);
      const lead = (Array.isArray(b.lead) ? b.lead : []).map((x) => clean(String(x), 60)).filter((x) => names.includes(x)).slice(0, 8);
      await saveAttachment(pubSlug, h, lead);
      return res.status(200).json({ ok: true, attach: { handle: h, lead }, builder: await builderFor(pubSlug) });
    }
    if (action === 'propdoc-save') {
      if (!propdocSeed(slug) && !(await loadPropdoc(slug))) return res.status(404).json({ error: 'This proposal isn\'t editable yet.' });
      const clean_ = sanitizeDoc(b.doc);
      if (!clean_.sections.length) return res.status(400).json({ error: 'Keep at least one section.' });
      const doc = { doc: clean_, updatedAt: nowIso(), by: me.name || me.identifier || '' };
      await setJSON(`cg:propdoc:${slug}`, doc);
      return res.status(200).json({ ok: true, doc });
    }
    if (action === 'propdoc-reset') {
      await redis(['DEL', `cg:propdoc:${slug}`]);
      const seed = propdocSeed(slug);
      return res.status(200).json({ ok: true, doc: seed ? sanitizeDoc(seed.doc) : null });
    }
    if (req.method === 'GET' && action === 'ver-list') return res.status(200).json({ ok: true, versions: await listVersions(slug) });
    if (req.method === 'POST' && action === 'ver-save') {
      const v = b.version && typeof b.version === 'object' ? b.version : {}, vs = (await getJSON(`cg:propver:${slug}`)) || [];
      const prev = vs.find((x) => x.id === v.id);
      if (!prev && vs.length >= 60) return res.status(400).json({ error: 'Delete an old version first.' });
      const base = await getJSON(`cg:rfq:${slug}`), old = prev ? await getJSON(`cg:rfq:${prev.id}`) : null;
      const id = prev ? prev.id : `${pubSlug.slice(0, 40)}-${token(16).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}`;
      const cfg = sanitizeConfig(id, Object.assign({}, b.config || {}, { master: slug, open: prev ? prev.open !== false : true, showBudget: false,
        notify: (base && base.notify) || DEFAULT_NOTIFY, createdAt: old ? old.createdAt : nowIso() }));
      for (const l of cfg.lines) { l.rate = 0; if (!v.prices) delete l.pre; }
      if (!cfg.lines.length) return res.status(400).json({ error: 'Pick at least one section.' });
      const ver = { id, kind: v.kind === 'sub' ? 'sub' : 'gc', name: clean(v.name, 80) || (v.kind === 'sub' ? 'Sub' : 'GC'), pick: cleanPick(v.pick), prices: !!v.prices, note: clean(v.note, 1200), sig: clean(v.sig, 40), sentAt: nowIso(), open: cfg.open };
      await setJSON(`cg:rfq:${id}`, cfg);
      await setJSON(`cg:propver:${slug}`, prev ? vs.map((x) => (x.id === id ? ver : x)) : vs.concat(ver));
      return res.status(200).json({ ok: true, id, versions: await listVersions(slug) });
    }
    if (req.method === 'POST' && (action === 'ver-open' || action === 'ver-delete')) {
      const vs = (await getJSON(`cg:propver:${slug}`)) || [], v = vs.find((x) => x.id === b.id);
      if (!v) return res.status(404).json({ error: 'That version is gone. Reload the page.' });
      if (action === 'ver-delete') {
        await redis(['DEL', `cg:rfq:${v.id}`]); await redis(['DEL', `cg:rfqbids:${v.id}`]);
        await setJSON(`cg:propver:${slug}`, vs.filter((x) => x !== v));
      } else {
        v.open = !!b.open;
        const c = await getJSON(`cg:rfq:${v.id}`); if (c) { c.open = v.open; await setJSON(`cg:rfq:${v.id}`, c); }
        await setJSON(`cg:propver:${slug}`, vs);
      }
      return res.status(200).json({ ok: true, versions: await listVersions(slug) });
    }
    // private client link: /proposal/<slug>?k=<key>; the plain address stops opening
    if (req.method === 'POST' && action === 'prop-lock') {
      const key = b.on ? token(6) : '';
      if (key) await redis(['SET', `cg:propkey:${slug}`, key]); else await redis(['DEL', `cg:propkey:${slug}`]);
      return res.status(200).json({ ok: true, key });
    }

    if (req.method === 'GET' && action === 'admin-list') {
      const slugs = ((await redis(['SMEMBERS', 'cg:rfqs'])) || []).sort();
      const out = [];
      for (const s of slugs) {
        const c = await getJSON(`cg:rfq:${s}`); if (!c) continue;
        const n = await redis(['HLEN', `cg:rfqbids:${s}`]);
        out.push({ slug: publicSlug(s), title: c.title, open: c.open, bids: Number(n) || 0, updatedAt: c.updatedAt, lines: c.lines.length });
      }
      return res.status(200).json({ ok: true, rfqs: out });
    }
    if (req.method === 'GET' && action === 'admin-get') {
      const cfg = await loadConfig(slug);
      if (!cfg) return res.status(404).json({ error: 'not_found' });
      return res.status(200).json({ ok: true, config: Object.assign({}, cfg, { slug: pubSlug }), bids: await listBids(slug), layout: await getJSON(`cg:proplayout:${slug}`), url: `${siteOrigin(req)}/rfq/${pubSlug}` });
    }
    if (req.method === 'POST' && action === 'layout-save') {
      if (!(await loadConfig(slug))) return res.status(404).json({ error: 'not_found' });
      const layout = sanitizeLayout(b.layout);
      await setJSON(`cg:proplayout:${slug}`, layout);
      return res.status(200).json({ ok: true, layout });
    }
    if (req.method === 'GET' && action === 'prop-photos') {
      const w = await loadWalk(slug), roomDiv = walkRoomDivs(w);
      const areas = Object.fromEntries(w.areas.map((a) => [a.id, a.name]));
      const photos = w.items.filter((it) => it.type === 'photo').map((it) => ({ id: it.id, div: it.div || roomDiv[it.area] || '', area: areas[it.area] || '', caption: it.caption || '', inProposal: !!it.inProposal, thumb: photoUrl(slug, it.id, 'thumb'), full: photoUrl(slug, it.id, 'full') }));
      return res.status(200).json({ ok: true, photos });
    }
    if (req.method === 'GET' && action === 'walk-get') {
      const cfg = await loadConfig(slug);
      const w = await loadWalk(slug);
      const resp = ((await redis(['LRANGE', `cg:propresp:${slug}`, '0', '19'])) || []).map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
      let hasProposal = true; try { readPage(`proposal-${slug}.html`); } catch (e) { hasProposal = false; }
      return res.status(200).json({ ok: true, walk: w, divs: cfg ? cfg.divs : [], rfq: !!cfg, title: cfg ? cfg.title : slug, hasProposal, responses: resp });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

    if (action === 'walk-area') {
      const w = await loadWalk(slug), op = clean(b.op, 10), id = clean(String(b.id || ''), 40);
      if (op === 'add') { const name = clean(b.name, 80); if (!name) return res.status(400).json({ error: 'Name the area.' }); if (w.areas.length >= 120) return res.status(400).json({ error: 'Too many areas.' }); w.areas.push({ id: 'a' + token(4), name }); }
      else if (op === 'rename') { const a = w.areas.find((x) => x.id === id); if (a) a.name = clean(b.name, 80) || a.name; }
      else if (op === 'delete') {
        const gone = w.items.filter((x) => x.area === id && x.type === 'photo');
        for (const g of gone) { await redis(['DEL', `cg:wph:${slug}:${g.id}:thumb`]); await redis(['DEL', `cg:wph:${slug}:${g.id}:full`]); }
        w.areas = w.areas.filter((x) => x.id !== id); w.items = w.items.filter((x) => x.area !== id);
      }
      await saveWalk(w);
      return res.status(200).json({ ok: true, walk: w });
    }
    if (action === 'walk-batch') {
      // talk-through notes: many points at once; areas given by name are matched or created
      const w = await loadWalk(slug), list = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
      if (w.items.length + list.length > WALK_MAX_ITEMS) return res.status(400).json({ error: 'This walkthrough is full.' });
      const byName = (n) => w.areas.find((a) => a.name.toLowerCase() === n.toLowerCase());
      const out = [];
      for (const it of list) {
        let area = clean(String(it.area || ''), 40);
        if (!w.areas.some((a) => a.id === area)) {
          const name = clean(it.areaName, 80); if (!name) continue;
          let a = byName(name);
          if (!a) { if (w.areas.length >= 120) continue; a = { id: 'a' + token(4), name }; w.areas.push(a); }
          area = a.id;
        }
        const type = it.type === 'measure' ? 'measure' : 'note';
        const cur = Object.assign({ id: 'i' + token(5), type, at: nowIso(), by: me.name || me.identifier, via: 'voice' },
          cleanItem({ area, div: String(it.div || ''), text: type === 'note' ? String(it.text || '') : undefined, label: type === 'measure' ? String(it.text || '') : undefined, qty: type === 'measure' ? it.qty : undefined, unit: type === 'measure' ? String(it.unit || 'sf') : undefined }));
        if (!(cur.text || cur.label)) continue;
        w.items.push(cur); out.push(cur);
      }
      await saveWalk(w);
      return res.status(200).json({ ok: true, saved: out.length, walk: w });
    }
    if (action === 'walk-item') {
      const w = await loadWalk(slug), it = b.item || {};
      const id = clean(String(it.id || ''), 24);
      let cur = id ? w.items.find((x) => x.id === id) : null;
      if (cur) Object.assign(cur, cleanItem(it, cur), { editedAt: nowIso() });
      else {
        const type = it.type === 'measure' ? 'measure' : 'note';
        if (w.items.length >= WALK_MAX_ITEMS) return res.status(400).json({ error: 'This walkthrough is full.' });
        cur = Object.assign({ id: 'i' + token(5), type, at: nowIso(), by: me.name || me.identifier }, cleanItem(it));
        if (!cur.area || !w.areas.some((a) => a.id === cur.area)) return res.status(400).json({ error: 'Pick a room or area first.' });
        w.items.push(cur);
      }
      await saveWalk(w);
      return res.status(200).json({ ok: true, item: cur });
    }
    if (action === 'walk-photo') {
      const full = String(b.full || ''), thumb = String(b.thumb || '');
      if (!full || !B64_RE.test(full) || full.length > PHOTO_MAX_B64) return res.status(400).json({ error: 'Photo is too large or unreadable.' });
      if (!thumb || !B64_RE.test(thumb) || thumb.length > THUMB_MAX_B64) return res.status(400).json({ error: 'Thumbnail is too large or unreadable.' });
      const w = await loadWalk(slug);
      if (w.items.length >= WALK_MAX_ITEMS) return res.status(400).json({ error: 'This walkthrough is full.' });
      let area = clean(String(b.area || ''), 40);
      if (!area && b.fromProposal) {
        let a = w.areas.find((x) => x.name === 'Added in the proposal');
        if (!a) { a = { id: 'a' + token(4), name: 'Added in the proposal' }; w.areas.push(a); }
        area = a.id;
      }
      if (!w.areas.some((a) => a.id === area)) return res.status(400).json({ error: 'Pick a room or area first.' });
      const id = 'p' + token(6);
      await redis(['SET', `cg:wph:${slug}:${id}:full`, full]);
      await redis(['SET', `cg:wph:${slug}:${id}:thumb`, thumb]);
      const item = Object.assign({ id, type: 'photo', at: nowIso(), by: me.name || me.identifier, inProposal: true,
        photo: { w: Math.round(num(b.w, 20000)), h: Math.round(num(b.h, 20000)), bytes: Math.round(full.length * 0.75) } },
        cleanItem({ area, div: String(b.div || ''), caption: String(b.caption || '') }), b.note ? { note: clean(String(b.note), 24) } : {});
      w.items.push(item);
      await saveWalk(w);
      return res.status(200).json({ ok: true, item });
    }
    if (action === 'walk-delete-item') {
      const w = await loadWalk(slug), id = clean(String(b.id || ''), 24);
      const it = w.items.find((x) => x.id === id);
      if (!it) return res.status(404).json({ error: 'not_found' });
      if (it.type === 'photo') { await redis(['DEL', `cg:wph:${slug}:${id}:thumb`]); await redis(['DEL', `cg:wph:${slug}:${id}:full`]); }
      w.items = w.items.filter((x) => x.id !== id);
      await saveWalk(w);
      return res.status(200).json({ ok: true });
    }
    if (action === 'walk-to-rfq') {
      // measurements tagged to a section become (or update) quote-request line items
      const cfg = await loadConfig(slug);
      if (!cfg) return res.status(404).json({ error: 'Create the quote request for this project first.' });
      const w = await loadWalk(slug);
      const areas = Object.fromEntries(w.areas.map((a) => [a.id, a.name]));
      let added = 0, updated = 0;
      for (const it of w.items) {
        if (it.type !== 'measure' || !it.div || !cfg.divs.some((d) => d.id === it.div) || !(it.qty > 0)) continue;
        const desc = (it.label || 'Measured item') + (areas[it.area] ? ' — ' + areas[it.area] : '');
        const line = it.lineId && cfg.lines.find((l) => l.id === it.lineId);
        if (line) { Object.assign(line, { desc, qty: it.qty, unit: it.unit || line.unit, div: it.div }); updated++; }
        else { const lid = 'w' + token(5); cfg.lines.push({ id: lid, div: it.div, desc, qty: it.qty, unit: it.unit || 'sf', rate: 0 }); it.lineId = lid; added++; }
      }
      const saved = sanitizeConfig(slug, Object.assign({}, cfg, { createdAt: cfg.createdAt }));
      await setJSON(`cg:rfq:${slug}`, saved);
      await saveWalk(w);
      return res.status(200).json({ ok: true, added, updated });
    }

    if (action === 'create') {
      if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Use lowercase letters, numbers and dashes for the link (e.g. 2560coolidge).' });
      if (await getJSON(`cg:rfq:${slug}`)) return res.status(409).json({ error: 'That link is already taken.' });
      const from = clean(String(b.copyFrom || ''), 62).toLowerCase();
      const base = from ? await loadConfig(from) : null;
      const cfg = sanitizeConfig(slug, Object.assign({}, base || { divs: [{ id: 'd1', name: 'General' }], lines: [] },
        { title: clean(b.title, 120) || slug, createdAt: nowIso(), notify: base ? base.notify : DEFAULT_NOTIFY }));
      await setJSON(`cg:rfq:${slug}`, cfg); await redis(['SADD', 'cg:rfqs', slug]);
      return res.status(200).json({ ok: true, slug });
    }
    if (action === 'save-config') {
      const prev = await loadConfig(slug);
      if (!prev) return res.status(404).json({ error: 'not_found' });
      const cfg = sanitizeConfig(slug, Object.assign({}, b.config || {}, { createdAt: prev.createdAt }));
      await setJSON(`cg:rfq:${slug}`, cfg); await redis(['SADD', 'cg:rfqs', slug]);
      return res.status(200).json({ ok: true, config: Object.assign({}, cfg, { slug: pubSlug }) });
    }
    if (action === 'adopt-bid') {
      // his version becomes the quote page's starting prices, sizes and wording; his added lines join the list; his removed lines come off
      const cfg = await loadConfig(slug); if (!cfg) return res.status(404).json({ error: 'not_found' });
      const raw = await redis(['HGET', `cg:rfqbids:${slug}`, clean(String(b.id || ''), 20)]);
      if (!raw) return res.status(404).json({ error: 'not_found' });
      const bid = JSON.parse(raw), P = bid.prices || {};
      const removed = new Set((bid.lines || []).filter((l) => l.removed).map((l) => l.id));
      cfg.lines = cfg.lines.filter((l) => !removed.has(l.id));
      for (const l of bid.lines || []) {
        const p = num(P[l.id]);
        if (l.custom) {
          let div = l.div;
          if (!cfg.divs.some((d) => d.id === div)) {
            const cd = (bid.customDivs || []).find((d) => d.id === div); if (!cd) continue;
            if (!cfg.divs.some((d) => d.id === cd.id)) cfg.divs.push({ id: cd.id, name: cd.name, ref: [] });
          }
          if (!cfg.lines.some((x) => x.id === l.id)) cfg.lines.push({ id: l.id, div, desc: l.desc, qty: l.qty, unit: l.unit, rate: 0, pre: p || undefined });
          continue;
        }
        const base = cfg.lines.find((x) => x.id === l.id); if (!base || l.removed) continue;
        if (base.desc !== l.desc) { base.desc = l.desc; delete base.desc_es; }
        base.qty = l.qty; base.unit = l.unit; if (p) base.pre = p;
      }
      const saved = sanitizeConfig(slug, Object.assign({}, cfg));
      await setJSON(`cg:rfq:${slug}`, saved);
      const all = await listBids(slug), me2 = all.find((x) => x.id === bid.id);
      if (me2) { me2.adoptedAt = nowIso(); await redis(['HSET', `cg:rfqbids:${slug}`, me2.id, JSON.stringify(me2)]); }
      return res.status(200).json({ ok: true, config: Object.assign({}, saved, { slug: pubSlug }), bid: me2 || bid });
    }
    if (action === 'update-bid' || action === 'delete-bid') {
      const id = clean(String(b.id || ''), 20);
      const raw = await redis(['HGET', `cg:rfqbids:${slug}`, id]);
      if (!raw) return res.status(404).json({ error: 'not_found' });
      if (action === 'delete-bid') { await redis(['HDEL', `cg:rfqbids:${slug}`, id]); return res.status(200).json({ ok: true }); }
      const bid = JSON.parse(raw), p = b.patch || {};
      for (const k of ['company', 'contact', 'email', 'phone', 'license', 'start']) if (typeof p[k] === 'string') bid[k] = clean(p[k], 200);
      if (typeof p.notes === 'string') bid.notes = clean(p.notes, 3000);
      if (typeof p.gcNotes === 'string') bid.gcNotes = clean(p.gcNotes, 3000);
      if (STATUSES.includes(p.status)) bid.status = p.status;
      if (p.prices && typeof p.prices === 'object') {
        const ids = new Set((bid.lines || []).map((l) => l.id)), np = {};
        for (const [k, v] of Object.entries(p.prices)) { const n = num(v, 1e7); if (ids.has(k) && n > 0) np[k] = Math.round(n * 100) / 100; }
        if (!bid.original) bid.original = { prices: bid.prices, total: bid.total };
        bid.prices = np;
      }
      bid.total = bidTotal(bid);
      bid.edited = { at: nowIso(), by: me.name || me.identifier };
      await redis(['HSET', `cg:rfqbids:${slug}`, id, JSON.stringify(bid)]);
      return res.status(200).json({ ok: true, bid });
    }
    return res.status(400).json({ error: 'unknown_action' });
  } catch (err) {
    console.error('[rfq]', err);
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
  }
}
