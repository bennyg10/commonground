// Common Ground — Requests for Quote (one unique link per project).
//   GET  /rfq                         → GC console: every RFQ, create a new one (platform admin)
//   GET  /rfq/<slug>                  → public quote page for subs
//   GET  /rfq/<slug>/manage           → GC console for one RFQ: bids, line items, settings (platform admin)
//   POST /api/rfq {action:'submit'}   → public: save a sub's quote + email the GC
//   GET  /api/rfq?action=admin-list | admin-get&slug=…
//   POST /api/rfq {action:'create'|'save-config'|'update-bid'|'delete-bid'}
// Storage: cg:rfq:<slug> (config JSON), cg:rfqs (set of slugs), cg:rfqbids:<slug> (hash id → bid JSON).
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
    open: c.open !== false,
    showBudget: c.showBudget !== false,
    notify: notify.length ? notify : DEFAULT_NOTIFY.slice(),
    divs, lines,
    createdAt: c.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}
async function loadConfig(slug) {
  if (!SLUG_RE.test(slug)) return null;
  let c = await getJSON(`cg:rfq:${slug}`);
  if (!c) {
    const seed = readSeed(slug);
    if (!seed) return null;
    c = sanitizeConfig(slug, seed);
    await setJSON(`cg:rfq:${slug}`, c);
    await redis(['SADD', 'cg:rfqs', slug]);
  }
  return c;
}
// what a sub can see: no notify list, budget only if the GC allows it
function publicConfig(c) {
  return {
    slug: c.slug, rev: c.updatedAt, title: c.title, eyebrow: c.eyebrow, intro: c.intro, scopeNote: c.scopeNote, open: c.open, showBudget: c.showBudget,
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
    <p style="margin:0 0 8px;font-size:16px;font-weight:700;color:#E8EAE6">${escHtml(bid.company)}</p>
    ${line('Contact', bid.contact)}${line('Email', bid.email)}${line('Phone', bid.phone)}${line('CSLB #', bid.license)}${line('Earliest start', bid.start)}
    ${line('Bidding', divNames)}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:14px 0">${rows || '<tr><td style="color:#9BA5A3;font-size:13px">No line prices entered.</td></tr>'}</table>
    <p style="margin:0 0 4px;font-size:13px;color:#9BA5A3">Total on measured lines: <strong style="color:#D5DC99;font-size:18px">${escHtml(money(bid.total))}</strong></p>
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
      if (view === 'manage' || view === 'index') {
        const next = view === 'index' ? '/rfq' : `/rfq/${slug}/manage`;
        if (canonicalRedirect(req, res, next)) return;
        const loginData = (message, extra) => Object.assign({ project: '', role: '', invite: '', message: message || '', storage: storageReady(), next, adminPage: true }, extra || {});
        if (!storageReady()) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('The database isn\'t connected yet.')));
        await trackUsage();
        const u = await currentUser(req);
        const adminExists = !!(await redis(['GET', 'cg:admin:exists']));
        if (!u) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('', { adminExists })));
        if (!u.admin) return sendHtml(res, inject(readPage('login.html'), 'CG_LOGIN', loginData('Quote requests are managed by the platform admin.', { adminExists, signedIn: publicUser(u) })), 403);
        if (view === 'manage' && slug) await loadConfig(slug); // seeds a bundled RFQ the first time it's opened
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
      const bid = {
        id: token(6), submittedAt: nowIso(), company, contact, email, phone,
        license: clean(b.license, 40), start: clean(b.start, 80), notes: clean(b.notes, 3000),
        divs: divs.concat(usedCustom.map((d) => d.id)), customDivs: usedCustom, prices, lines,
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
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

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
