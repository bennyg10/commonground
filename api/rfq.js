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
//          cg:propresp:<slug> (list of homeowner approve / discuss responses).
import fs from 'node:fs';
import path from 'node:path';
import {
  storageReady, redis, getJSON, setJSON, clean, currentUser, publicUser, rateLimited, ip, token, trackUsage,
  sendEmail, emailLayout, emailReady, escHtml, siteOrigin, canonicalRedirect,
} from './_lib.js';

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
  }));
  const divIds = new Set(divs.map((d) => d.id));
  const lines = (Array.isArray(c.lines) ? c.lines : []).slice(0, 400).filter((l) => divIds.has(String(l.div))).map((l) => ({
    id: clean(String(l.id || ''), 40) || 'l' + token(5), div: String(l.div), desc: clean(l.desc, 300),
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
    seedRev: Math.round(num(c.seedRev, 1000)) || 1,
    createdAt: c.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}
async function loadConfig(slug) {
  if (!SLUG_RE.test(slug)) return null;
  let c = await getJSON(`cg:rfq:${slug}`);
  const seed = readSeed(slug);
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
    slug: c.slug, rev: c.updatedAt, title: c.title, eyebrow: c.eyebrow, intro: c.intro, scopeNote: c.scopeNote, eyebrow_es: c.eyebrow_es, scopeNote_es: c.scopeNote_es, open: c.open, showBudget: c.showBudget,
    divs: c.divs,
    lines: c.lines.map((l) => {
      const o = { id: l.id, div: l.div, desc: l.desc, qty: l.qty, unit: l.unit };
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
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:14px 0">${rows || '<tr><td style="color:#9BA5A3;font-size:13px">No line prices entered.</td></tr>'}</table>
    <p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Total on measured lines: <strong style="color:#D5DC99;font-size:18px">${escHtml(money(bid.total))}</strong></p>
    ${Object.entries(bid.specs || {}).map(([k, o]) => `<p style="margin:14px 0 4px;font-size:12px;font-weight:700;color:#9BA5A3;text-transform:uppercase;letter-spacing:.06em">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Trade')} · specs</p><p style="margin:0;font-size:13px;color:#E8EAE6">${Object.entries(o).map(([sk, sv]) => escHtml(sk) + ': ' + escHtml(Array.isArray(sv) ? sv.join(', ') : sv)).join(' · ')}</p>`).join('')}
    ${Object.entries(bid.timing || {}).map(([k, t]) => `<p style="margin:6px 0 0;font-size:13px;color:#9BA5A3">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Trade')} timing: <strong style="color:#E8EAE6">${escHtml([t.start ? 'start ' + t.start : '', t.days ? t.days + ' days on site' : '', t.warranty ? 'warranty ' + t.warranty : ''].filter(Boolean).join(' · '))}</strong></p>`).join('')}
    ${Object.entries(bid.details || {}).map(([k, t]) => `<p style="margin:14px 0 4px;font-size:12px;font-weight:700;color:#9BA5A3;text-transform:uppercase;letter-spacing:.06em">${escHtml((cfg.divs.concat(bid.customDivs || []).find((d) => d.id === k) || {}).name || 'Section')} · their approach</p><p style="margin:0;font-size:13px;color:#E8EAE6;white-space:pre-wrap">${escHtml(t)}</p>`).join('')}
    ${bid.notes ? `<p style="margin:14px 0 0;font-size:13px;color:#E8EAE6;background:#1e1d24;border:1px solid #2a2930;border-radius:8px;padding:10px 12px">${escHtml(bid.notes)}</p>` : ''}`;
  const text = [`New quote: ${bid.company} · ${cfg.title}`, `Contact: ${bid.contact} ${bid.email} ${bid.phone}`, `Total (measured lines): ${money(bid.total)}`,
    ...(bid.lines || []).filter((l) => num(bid.prices[l.id]) > 0).map((l) => `- ${l.desc}: ${money(bid.prices[l.id])}/${l.unit}${l.qty > 0 ? ' x ' + l.qty + ' = ' + money(num(bid.prices[l.id]) * l.qty) : ''}`),
    bid.notes ? `\nNotes: ${bid.notes}` : '', `\nOpen on the platform: ${siteOrigin(req)}/rfq/${cfg.slug}/manage`].join('\n');
  return sendEmail({
    to: cfg.notify && cfg.notify.length ? cfg.notify : DEFAULT_NOTIFY,
    replyTo: bid.email || undefined,
    subject: `New quote · ${bid.company} · ${cfg.title} · ${money(bid.total)}`.slice(0, 150),
    html: emailLayout(`Request for quote · ${cfg.title}`, body, { label: 'Open bids on the platform', url: `${siteOrigin(req)}/rfq/${cfg.slug}/manage` }),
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
  if (w.seeded) return w;
  let seed = null;
  try { seed = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'api', '_pages', `walk-seed-${slug}.json`), 'utf8')); } catch (e) { return w; }
  const ids = {};
  for (const a of seed.areas || []) {
    const name = clean(a.name, 80); if (!name) continue;
    let ex = w.areas.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!ex) { ex = { id: 'a' + token(4), name }; w.areas.push(ex); }
    ids[a.key] = ex.id;
  }
  for (const it of seed.items || []) {
    if (!ids[it.area]) continue;
    w.items.push(Object.assign({ id: 'i' + token(5), type: it.type === 'measure' ? 'measure' : 'note', at: nowIso(), by: clean(seed.by, 80) || 'Site notes' },
      cleanItem({ area: ids[it.area], div: String(it.div || ''), text: it.text, label: it.label, qty: it.qty, unit: it.unit })));
  }
  w.seeded = true;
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
// ── walkthrough report: grouped by room, used by the printable page and the summary email
function walkReport(w, cfg) {
  const divName = (id) => { const d = cfg && (cfg.divs || []).find((x) => x.id === id); return d ? d.name : ''; };
  const rooms = w.areas.map((a) => {
    const its = w.items.filter((i) => i.area === a.id);
    const notes = its.filter((i) => i.type === 'note').map((n) => ({ text: n.text || '', section: divName(n.div), photos: its.filter((p) => p.type === 'photo' && p.note === n.id) }));
    const loose = its.filter((p) => p.type === 'photo' && (!p.note || !its.some((n) => n.id === p.note)));
    const sizes = its.filter((i) => i.type === 'measure').map((m) => ({ label: m.label || '', qty: m.qty, unit: m.unit || '', section: divName(m.div) }));
    return { name: a.name, notes, loose, sizes, photoCount: its.filter((i) => i.type === 'photo').length };
  }).filter((r) => r.notes.length || r.loose.length || r.sizes.length);
  const count = (t) => w.items.filter((i) => i.type === t).length;
  return { rooms, notes: count('note'), sizes: count('measure'), photos: count('photo') };
}
const fmtQty = (q, u) => (q > 0 ? Number(q).toLocaleString('en-US') + ' ' + u : '');
function walkReportHtml(slug, title, rep, by) {
  const e = escHtml, pu = (id, s) => e(photoUrl(slug, id, s));
  const ph = (list) => list.length ? `<div class="ph">${list.map((p) => `<a href="${pu(p.id, 'full')}" target="_blank"><img src="${pu(p.id, 'thumb')}" alt="${e(p.caption || '')}" loading="lazy">${p.inProposal === false ? '<span>hidden from proposal</span>' : ''}</a>`).join('')}</div>` : '';
  const date = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Los_Angeles' });
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Walkthrough · ${e(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Bungee&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}body{background:#F4EFE7;color:#2E2924;font:15px/1.55 'DM Sans',system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:820px;margin:0 auto;padding:28px 20px 60px}
.bar{display:flex;gap:10px;align-items:center;margin-bottom:28px}.bar a,.bar button{font:600 14px 'DM Sans';color:#6D604F;background:none;border:1px solid #D8CCBA;border-radius:20px;padding:8px 16px;cursor:pointer;text-decoration:none}
.bar button.pri{background:#6D604F;color:#FBF8F2;border-color:#6D604F}.bar .sp{flex:1}
.brand{font-family:Bungee;font-size:14px;color:#6D604F;letter-spacing:.02em}
h1{font-family:Bungee;font-weight:400;font-size:30px;line-height:1.15;margin:8px 0 6px}
.meta{color:#6A6054;font-size:14px}.stats{display:flex;gap:22px;margin:18px 0 8px;padding:14px 0;border-top:1px solid #E6DDCF;border-bottom:1px solid #E6DDCF}
.stats b{display:block;font-size:22px}.stats span{font-size:12px;color:#9C9183;text-transform:uppercase;letter-spacing:.08em}
.room{margin-top:30px;break-inside:avoid-page}.room h2{font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#6D604F;padding-bottom:8px;border-bottom:1px solid #D8CCBA;margin-bottom:12px}
.note{padding:10px 0 12px;border-bottom:1px solid #E6DDCF;break-inside:avoid}.note p{white-space:pre-wrap}
.tag{display:inline-block;font-size:11px;font-weight:600;color:#6D604F;border:1px solid #D8CCBA;border-radius:10px;padding:1px 8px;margin-top:6px}
.ph{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-top:10px}
.ph a{position:relative;display:block;aspect-ratio:4/3;border-radius:8px;overflow:hidden;background:#F1EBE1}.ph img{width:100%;height:100%;object-fit:cover;display:block}
.ph span{position:absolute;left:6px;bottom:6px;font-size:10px;background:rgba(46,41,36,.75);color:#FBF8F2;padding:1px 6px;border-radius:6px}
table{width:100%;border-collapse:collapse;margin-top:6px}td{padding:7px 0;border-bottom:1px solid #E6DDCF;font-size:14px}td.q{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;font-weight:600}td.s{color:#9C9183;font-size:12px;padding-left:12px;white-space:nowrap;text-align:right}
.sub{font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#9C9183;margin:16px 0 2px}
.empty{color:#9C9183;margin-top:30px}
@media print{.bar{display:none}body{background:#fff}.wrap{padding:0}.ph{grid-template-columns:repeat(4,1fr)}@page{margin:14mm}}
</style></head><body><div class="wrap">
<div class="bar"><a href="/walk/${e(slug)}">‹ Walkthrough</a><span class="sp"></span><button class="pri" onclick="window.print()">Save as PDF</button></div>
<div class="brand">CommonGround</div><h1>${e(title)}</h1><div class="meta">Site walkthrough · ${e(date)}${by ? ' · ' + e(by) : ''}</div>
<div class="stats"><div><b>${rep.rooms.length}</b><span>Rooms</span></div><div><b>${rep.notes}</b><span>Notes</span></div><div><b>${rep.sizes}</b><span>Sizes</span></div><div><b>${rep.photos}</b><span>Photos</span></div></div>
${rep.rooms.length ? rep.rooms.map((r) => `<section class="room"><h2>${e(r.name)}</h2>
${r.notes.map((n) => `<div class="note"><p>${e(n.text)}</p>${n.section ? `<span class="tag">${e(n.section)}</span>` : ''}${ph(n.photos)}</div>`).join('')}
${r.loose.length ? (r.notes.length ? '<div class="sub">More photos</div>' : '') + ph(r.loose) : ''}
${r.sizes.length ? `<div class="sub">Sizes</div><table>${r.sizes.map((m) => `<tr><td>${e(m.label)}</td><td class="q">${e(fmtQty(m.qty, m.unit))}</td><td class="s">${e(m.section)}</td></tr>`).join('')}</table>` : ''}
</section>`).join('') : '<p class="empty">Nothing in this walkthrough yet.</p>'}
</div></body></html>`;
}
const photoUrl = (slug, id, size) => `/api/rfq?action=photo&slug=${encodeURIComponent(slug)}&id=${encodeURIComponent(id)}&size=${size}`;
async function proposalPhotos(slug) {
  const w = await getJSON(`cg:walk:${slug}`);
  if (!w) return {};
  const areas = Object.fromEntries((w.areas || []).map((a) => [a.id, a.name]));
  const out = {};
  // a photo with no section takes its room's most-used section
  const roomDiv = {};
  for (const a of w.areas || []) {
    const c = {}; for (const x of w.items || []) if (x.area === a.id && x.div) c[x.div] = (c[x.div] || 0) + 1;
    roomDiv[a.id] = Object.keys(c).sort((p, q) => c[q] - c[p])[0] || '';
  }
  for (const it of w.items || []) {
    const div = it.div || roomDiv[it.area];
    if (it.type !== 'photo' || !it.inProposal || !div) continue;
    (out[div] = out[div] || []).push({ id: it.id, thumb: photoUrl(slug, it.id, 'thumb'), full: photoUrl(slug, it.id, 'full'), caption: it.caption || '', area: areas[it.area] || '' });
  }
  return out;
}

async function requireAdmin(req, res) {
  if (!storageReady()) { res.status(503).json({ error: 'storage_not_configured' }); return null; }
  const u = await currentUser(req);
  if (!u) { res.status(401).json({ error: 'sign_in_required' }); return null; }
  if (!u.admin) { res.status(403).json({ error: 'admin_only' }); return null; }
  return u;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {};
  let b = req.method === 'POST' ? (req.body || {}) : {};
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  const action = clean(req.method === 'GET' ? q.action : b.action, 30);
  const slug = clean(String((req.method === 'GET' ? q.slug : b.slug) || ''), 62).toLowerCase();
  const view = clean(q.view, 20);

  try {
    // ── pages
    if (req.method === 'GET' && !action) {
      if (view === 'proposal') {
        if (canonicalRedirect(req, res, `/proposal/${slug}`)) return;
        let html; try { html = readPage(`proposal-${slug}.html`); } catch (e) { return sendHtml(res, '<h1>Proposal not found</h1>', 404); }
        await trackUsage();
        const photos = storageReady() ? await proposalPhotos(slug) : {};
        return sendHtml(res, inject(html, 'CG_PROP', { slug, photos, respond: storageReady() }));
      }
      if (view === 'manage' || view === 'index' || view === 'walk' || view === 'walkreport') {
        const next = view === 'index' ? '/rfq' : view === 'walk' ? `/walk/${slug}` : view === 'walkreport' ? `/walk/${slug}/report` : `/rfq/${slug}/manage`;
        if (canonicalRedirect(req, res, next)) return;
        const loginData = (message, extra) => Object.assign({ project: '', role: '', invite: '', message: message || '', storage: storageReady(), next, adminPage: true }, extra || {});
        if (!storageReady()) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('The database isn\'t connected yet.')));
        await trackUsage();
        const u = await currentUser(req);
        const adminExists = !!(await redis(['GET', 'cg:admin:exists']));
        if (!u) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('', { adminExists })));
        if (!u.admin) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('Quote requests are managed by the platform admin.', { adminExists, signedIn: publicUser(u) })), 403);
        if ((view === 'manage' || view === 'walk') && slug) await loadConfig(slug); // seeds a bundled RFQ the first time it's opened
        if (view === 'walk') return sendHtml(res, inject(readPage('walk.html'), 'CG_WALK', { me: publicUser(u), slug }));
        if (view === 'walkreport') {
          const cfg = await loadConfig(slug), w = await loadWalk(slug);
          res.setHeader('Cache-Control', 'private, no-store');
          return sendHtml(res, walkReportHtml(slug, cfg ? cfg.title : slug, walkReport(w, cfg), ''));
        }
        return sendHtml(res, inject(readPage('rfq-manage.html'), 'CG_RFQM', { me: publicUser(u), slug: view === 'manage' ? slug : '' }));
      }
      if (canonicalRedirect(req, res, `/rfq/${slug}`)) return;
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

    // ── public: homeowner approves or asks to discuss the proposal
    if (req.method === 'POST' && action === 'proposal-respond') {
      if (await rateLimited(`cg:rl:prop:${ip(req)}`, 10, 3600)) return res.status(429).json({ ok: false, error: 'Too many messages from this connection. Try again later.' });
      try { readPage(`proposal-${slug}.html`); } catch (e) { return res.status(404).json({ ok: false, error: 'Proposal not found' }); }
      const mode = b.mode === 'approve' ? 'approve' : b.mode === 'call' ? 'call' : 'discuss';
      const r = { mode, name: clean(b.name, 120) || 'Homeowner', note: clean(b.note, 3000), at: nowIso(), ip: ip(req) };
      if (mode === 'call') {
        r.phone = clean(b.phone, 40); r.day = clean(b.day, 20); r.slot = clean(b.slot, 40);
        if (r.phone.replace(/\D/g, '').length < 10) return res.status(400).json({ ok: false, error: 'Add a mobile number so we can text you' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day)) return res.status(400).json({ ok: false, error: 'Pick a day' });
      }
      await redis(['LPUSH', `cg:propresp:${slug}`, JSON.stringify(r)]);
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
          html: emailLayout(`Proposal · ${title}`, body, mode === 'call' && digits ? { label: `Text ${r.name.split(' ')[0]}`, url: `sms:${digits}` } : { label: 'Open the proposal', url: `${siteOrigin(req)}/proposal/${slug}` }),
          text: `${r.name} ${head} (${title}).` + (mode === 'call' ? `\nMobile: ${r.phone}\nDay: ${dayTxt}\nTime: ${r.slot}` : '') + (r.note ? '\n\n' + r.note : '') }).catch(() => null);
        emailed = !!(m && m.ok);
      }
      return res.status(200).json({ ok: true, emailed });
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
        for (const l of cfg.lines) if (divs.includes(l.div) && !seen.has(l.id)) lines.push({ id: l.id, div: l.div, desc: l.desc, qty: l.qty, unit: l.unit, rate: l.rate });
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

    // ── GC console (platform admin)
    const me = await requireAdmin(req, res);
    if (!me) return;

    if (req.method === 'GET' && action === 'admin-list') {
      const slugs = ((await redis(['SMEMBERS', 'cg:rfqs'])) || []).sort();
      const out = [];
      for (const s of slugs) {
        const c = await getJSON(`cg:rfq:${s}`); if (!c) continue;
        const n = await redis(['HLEN', `cg:rfqbids:${s}`]);
        out.push({ slug: s, title: c.title, open: c.open, bids: Number(n) || 0, updatedAt: c.updatedAt, lines: c.lines.length });
      }
      return res.status(200).json({ ok: true, rfqs: out });
    }
    if (req.method === 'GET' && action === 'admin-get') {
      const cfg = await loadConfig(slug);
      if (!cfg) return res.status(404).json({ error: 'not_found' });
      return res.status(200).json({ ok: true, config: cfg, bids: await listBids(slug), url: `${siteOrigin(req)}/rfq/${slug}` });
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
    if (action === 'walk-email') {
      const cfg = await loadConfig(slug), w = await loadWalk(slug), rp = walkReport(w, cfg);
      const title = cfg ? cfg.title : slug;
      const to = (me.identifier && me.identifier.includes('@')) ? me.identifier : 'bmgordon10@gmail.com';
      if (!emailReady()) return res.status(503).json({ error: 'Email isn\'t set up on the platform yet.' });
      const t = (x) => `<p style="margin:0 0 4px;font-size:13px;color:#E8EAE6;white-space:pre-wrap">${escHtml(x)}</p>`;
      const body = `<p style="margin:0 0 14px;font-size:14px;color:#9BA5A3">${rp.rooms.length} rooms · ${rp.notes} notes · ${rp.sizes} sizes · ${rp.photos} photos</p>` +
        rp.rooms.map((r) => `<p style="margin:16px 0 6px;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#D5DC99">${escHtml(r.name)}</p>` +
          r.notes.map((n) => t('• ' + n.text + (n.photos.length ? `  (${n.photos.length} photo${n.photos.length === 1 ? '' : 's'})` : ''))).join('') +
          r.sizes.map((m) => t('◦ ' + m.label + (fmtQty(m.qty, m.unit) ? ' — ' + fmtQty(m.qty, m.unit) : ''))).join('') +
          (r.loose.length ? t(`${r.loose.length} more photo${r.loose.length === 1 ? '' : 's'}`) : '')).join('');
      const r = await sendEmail({ to, subject: `Walkthrough summary · ${title}`, html: emailLayout(`Site walkthrough · ${title}`, body, { label: 'Open the full report with photos', url: `${siteOrigin(req)}/walk/${slug}/report` }) });
      if (!r || !r.ok) return res.status(502).json({ error: 'The email didn\'t send. Try again in a minute.' });
      return res.status(200).json({ ok: true, to });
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
      const area = clean(String(b.area || ''), 40);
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
      return res.status(200).json({ ok: true, config: cfg });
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
