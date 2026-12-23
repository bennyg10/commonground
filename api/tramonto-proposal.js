// api/tramonto-proposal.js
// Tramonto client project page (/tramonto-project; /tramonto-proposal redirects here), its plant-pricing
// master sheet (/tramonto-project/edit), and the client's form posts.
// GET                → project page, with window.CG_PLANTS = client plant prices (never costs or markups)
// GET ?view=edit     → Tramonto project master (all funnels: overview, plant pricing, payments) (admin; preview hosts open it without sign-in, read-only)
// POST {name}        → proposal acceptance (unchanged)
// POST {kind:'design', mode, name, note} → front design approval / note
// POST {kind:'plants-save', data} → admin: publish plant pricing
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendEmail, emailLayout, emailReady, clean, getJSON, setJSON, storageReady, currentUser, publicUser } from './_lib.js';

const NOTIFY_EMAIL = 'bmgordon10@gmail.com';
const PROJECT_NAME = 'Tramonto Landscape Proposal';
const PLANTS_KEY = 'cg:tramonto:plants';

const readPage = (f) => readFileSync(join(process.cwd(), 'api', '_pages', f), 'utf8');
const safeJSON = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');
const inject = (html, name, data) => html.replace('</head>', `<script>window.${name}=${safeJSON(data)};</script>\n</head>`);
const isPreview = () => process.env.VERCEL_ENV === 'preview';

// ── plant pricing (same math as Tramonto_Plant_Pricing.xlsx) ──
const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (v === null || v === undefined || v === '' || !isFinite(Number(v)) ? null : Number(v));
export function sellUnit(line, globalMarkup) {
  if (num(line.fixed) !== null) return r2(num(line.fixed));
  const cost = num(line.cost);
  if (cost === null) return null;
  const pct = num(line.pct) === null ? num(globalMarkup) || 0 : num(line.pct);
  const method = num(line.pct) === null ? 'Markup' : (line.method === 'Margin' ? 'Margin' : 'Markup');
  if (pct < 0 || (method === 'Margin' && pct >= 1)) return null;
  return r2(method === 'Margin' ? cost / (1 - pct) : cost * (1 + pct));
}
export function sanitizePlants(d) {
  const s = (v, n) => clean(typeof v === 'string' ? v : String(v ?? ''), n);
  const out = { seedRev: Number(d?.seedRev) || 0, globalMarkup: Math.max(0, Math.min(5, num(d?.globalMarkup) ?? 0.1)), yards: [] };
  (Array.isArray(d?.yards) ? d.yards : []).slice(0, 6).forEach((y) => {
    const yard = { id: s(y.id, 20).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'yard', name: s(y.name, 40), phase: s(y.phase, 40), title: s(y.title, 80), sub: s(y.sub, 240),
      img: /^\/assets\/[a-z0-9._-]+$/i.test(String(y.img || '')) ? y.img : '',
      changes: (Array.isArray(y.changes) ? y.changes : []).slice(0, 8).map((c) => [['minus', 'plus', 'same'].includes(c?.[0]) ? c[0] : 'same', s(c?.[1], 160)]),
      materials: (Array.isArray(y.materials) ? y.materials : []).slice(0, 12).map((m) => s(m, 80)).filter(Boolean),
      lines: [] };
    (Array.isArray(y.lines) ? y.lines : []).slice(0, 60).forEach((l, i) => {
      const line = { id: s(l.id, 30).replace(/[^a-z0-9-]/gi, '') || `l${i}`, name: s(l.name, 80), bot: s(l.bot, 120), size: s(l.size, 30),
        qty: Math.max(0, Math.min(100000, Math.round(num(l.qty) ?? 0))), note: s(l.note, 240) };
      if (num(l.fixed) !== null) line.fixed = Math.max(0, num(l.fixed));
      else { line.cost = num(l.cost) === null ? null : Math.max(0, num(l.cost)); line.method = l.method === 'Margin' ? 'Margin' : (l.method === 'Markup' ? 'Markup' : ''); line.pct = num(l.pct) === null ? null : Math.max(0, Math.min(0.99, num(l.pct))); }
      if (line.name) yard.lines.push(line);
    });
    out.yards.push(yard);
  });
  // money on the client page: change orders + payments received (client amounts, shown to the homeowner)
  const money = (v) => Math.max(-1e7, Math.min(1e7, r2(num(v) ?? 0)));
  if (Array.isArray(d?.changeOrders)) out.changeOrders = d.changeOrders.slice(0, 30).map((c, i) => ({ id: s(c.id, 20).replace(/[^a-z0-9-]/gi, '') || `co${i}`, label: s(c.label, 80), sub: s(c.sub, 160), amount: money(c.amount) })).filter((c) => c.label);
  if (Array.isArray(d?.payments)) out.payments = d.payments.slice(0, 60).map((p, i) => ({ id: s(p.id, 20).replace(/[^a-z0-9-]/gi, '') || `p${i}`, date: s(p.date, 40), label: s(p.label, 120), amount: money(p.amount) })).filter((p) => p.label || p.amount);
  if (d?.page && typeof d.page === 'object') out.page = sanitizePage(d.page);
  return out;
}
// the client page's own text: hero, progress phases, scope lines (client prices), timeline, warranties, footer
const CATS = ['planting', 'site-prep', 'ground-works', 'site-finishing'];
export function sanitizePage(pg) {
  const s = (v, n) => clean(typeof v === 'string' ? v : String(v ?? ''), n);
  const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  const id = (v, f) => s(v, 30).replace(/[^a-z0-9-]/gi, '') || f;
  const h = pg.hero || {};
  return {
    hero: { eyebrow: s(h.eyebrow, 160), line1: s(h.line1, 80), line2: s(h.line2, 80), sub1: s(h.sub1, 160), sub2: s(h.sub2, 160) },
    phases: arr(pg.phases, 12).map((ph, i) => ({
      id: id(ph.id, `ph${i}`), status: ['done', 'next', 'later'].includes(ph.status) ? ph.status : 'later',
      title: s(ph.title, 120), sub: s(ph.sub, 240), subtotalLabel: s(ph.subtotalLabel, 80),
      groups: arr(ph.groups, 10).map((g) => ({ label: s(g.label, 60), items: arr(g.items, 30).map((it) => ({ name: s(it.name, 120), note: s(it.note, 300), tag: s(it.tag, 120), price: s(it.price, 30) })).filter((it) => it.name) })),
      boxes: arr(ph.boxes, 4).map((b) => ({ kind: b.kind === 'paid' ? 'paid' : 'co', title: s(b.title, 120), right: s(b.right, 30), sub: s(b.sub, 160),
        rows: arr(b.rows, 12).map((r) => ({ label: s(r.label, 120), value: s(r.value, 30), credit: !!r.credit })).filter((r) => r.label), totalLabel: s(b.totalLabel, 80), totalValue: s(b.totalValue, 30) })),
    })).filter((ph) => ph.title),
    scope: arr(pg.scope, 80).map((it, i) => ({ id: id(it.id, `x-${i}`), cat: CATS.includes(it.cat) ? it.cat : 'ground-works', name: s(it.name, 120),
      qty: Math.max(0, Math.min(100000, num(it.qty) ?? 1)), unit: s(it.unit, 20), price: Math.max(0, Math.min(1e7, r2(num(it.price) ?? 0))), desc: s(it.desc, 600), spec: s(it.spec, 160) })).filter((it) => it.name && !/^(p-|fy-)/.test(it.id)),
    timeline: arr(pg.timeline, 12).map((t) => ({ title: s(t.title, 80), sub: s(t.sub, 160) })).filter((t) => t.title),
    warranties: arr(pg.warranties, 10).map((w) => ({ icon: s(w.icon, 8), label: s(w.label, 120), period: s(w.period, 120) })).filter((w) => w.label),
    footer: { title: s(pg.footer?.title, 80), by: s(pg.footer?.by, 120), note: s(pg.footer?.note, 200) },
  };
}
// what the client sees: sell prices only
export function clientPlants(d) {
  const yards = d.yards.map((y) => {
    const lines = y.lines.map((l) => {
      const unit = sellUnit(l, d.globalMarkup);
      return { id: l.id, name: l.name, bot: l.bot, size: l.size, qty: l.qty, unit, total: unit === null ? null : r2(unit * l.qty), pending: unit === null };
    });
    return { id: y.id, name: y.name, phase: y.phase, title: y.title, sub: y.sub, img: y.img, changes: y.changes, materials: y.materials, lines,
      total: r2(lines.reduce((a, l) => a + (l.total || 0), 0)), pending: lines.filter((l) => l.pending).length };
  });
  return { yards, grand: r2(yards.reduce((a, y) => a + y.total, 0)), pending: yards.reduce((a, y) => a + y.pending, 0),
    changeOrders: (d.changeOrders || []).map((c) => ({ label: c.label, sub: c.sub, amount: c.amount })),
    payments: (d.payments || []).map((p) => ({ date: p.date, label: p.label, amount: p.amount })), page: d.page || null };
}
const plantsSeed = () => sanitizePlants(JSON.parse(readPage('tramonto-plants-seed.json')));
async function loadPlants() {
  const seed = plantsSeed();
  if (!storageReady()) return { data: seed, updatedAt: '', by: '' };
  const saved = await getJSON(PLANTS_KEY).catch(() => null);
  if (!saved || !saved.data || (saved.data.seedRev || 0) < seed.seedRev) return { data: seed, updatedAt: '', by: '' };
  const data = sanitizePlants(saved.data);
  // records published before payments lived here take them from the seed
  if (!data.changeOrders) data.changeOrders = seed.changeOrders || [];
  if (!data.payments) data.payments = seed.payments || [];
  if (!data.page) data.page = seed.page || null;
  return { data, updatedAt: saved.updatedAt || '', by: saved.by || '' };
}

export default async function handler(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const view = String(req.query?.view || '');
    const plants = await loadPlants();
    if (view === 'edit') {
      const seed = plantsSeed();
      if (isPreview()) return res.status(200).send(inject(readPage('tramonto-plants-edit.html'), 'CG_TPE', { demo: true, canPublish: false, data: plants.data, original: seed, updatedAt: plants.updatedAt, by: plants.by }));
      const u = storageReady() ? await currentUser(req).catch(() => null) : null;
      if (!u || !u.admin) {
        const loginData = { project: '', role: '', invite: '', message: u ? 'The Tramonto master sheet is for the platform admin.' : '', storage: storageReady(), next: '/tramonto-project/edit', adminPage: true, signedIn: u ? publicUser(u) : undefined };
        return res.status(u ? 403 : 200).send(inject(readPage('login.html'), 'CG_LOGIN', loginData));
      }
      return res.status(200).send(inject(readPage('tramonto-plants-edit.html'), 'CG_TPE', { me: publicUser(u), canPublish: true, data: plants.data, original: seed, updatedAt: plants.updatedAt, by: plants.by }));
    }
    return res.status(200).send(inject(readPage('tramonto-proposal.html'), 'CG_PLANTS', clientPlants(plants.data)));
  }

  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

    // Publish plant pricing from the master sheet (admin only)
    if (body?.kind === 'plants-save') {
      if (!storageReady()) return res.status(503).json({ ok: false, error: 'storage_not_configured' });
      const u = await currentUser(req).catch(() => null);
      if (!u) return res.status(401).json({ ok: false, error: 'sign_in_required' });
      if (!u.admin) return res.status(403).json({ ok: false, error: 'admin_only' });
      const data = sanitizePlants(body.data || {});
      const seedNow = plantsSeed();
      if (!data.changeOrders) data.changeOrders = seedNow.changeOrders || [];
      if (!data.payments) data.payments = seedNow.payments || [];
      if (!data.page) data.page = seedNow.page || null;
      data.seedRev = Math.max(data.seedRev, plantsSeed().seedRev);
      const rec = { data, updatedAt: new Date().toISOString(), by: u.name || u.identifier || 'admin' };
      await setJSON(PLANTS_KEY, rec);
      return res.status(200).json({ ok: true, updatedAt: rec.updatedAt, by: rec.by, client: clientPlants(data) });
    }

    const name = clean(body?.name || '', 200);
    if (!name) return res.status(400).json({ ok: false, error: 'Name is required.' });

    const ts = new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'full', timeStyle: 'short' });

    // Front design approval / note
    if (body?.kind === 'design') {
      const mode = body?.mode === 'approve' ? 'approve' : 'note';
      const note = clean(body?.note || '', 1000);
      if (mode === 'note' && !note) return res.status(400).json({ ok: false, error: 'Note is required.' });
      if (emailReady()) {
        try {
          await sendEmail({
            to: NOTIFY_EMAIL,
            subject: mode === 'approve' ? '✅ Front design approved — Tramonto' : '✏️ Front design note — Tramonto',
            html: emailLayout(
              'Tramonto · Revised front landscape',
              `<p style="margin:0 0 14px"><strong>${escHtml(name)}</strong> ${mode === 'approve' ? 'approved the revised front landscape design (67 plants, no statement tree).' : 'sent a note on the revised front landscape design.'}</p>
               ${note ? `<p style="margin:0 0 14px">Their note: ${escHtml(note)}</p>` : ''}
               <p style="margin:0 0 14px;font-size:13px;color:#9BA5A3">${escHtml(ts)} PT</p>`,
              { label: 'Open the project page', url: 'https://buildcommonground.io/tramonto-project' },
              `<p style="margin:0;font-size:12px">Verify spacing, rose container size, irrigation and material takeoffs on site before ordering.</p>`
            ),
            text: `${name} ${mode === 'approve' ? 'approved' : 'sent a note on'} the revised Tramonto front design.${note ? '\nNote: ' + note : ''}\n${ts} PT`,
          });
        } catch (err) { console.error('[tramonto] design email error:', err); }
      }
      return res.status(200).json({ ok: true, name, mode, ts });
    }

    // Proposal acceptance (unchanged)
    let emailResult = { skipped: true };
    if (emailReady()) {
      try {
        emailResult = await sendEmail({
          to: NOTIFY_EMAIL,
          subject: `✅ Project Approved! — ${PROJECT_NAME}`,
          html: emailLayout(
            PROJECT_NAME,
            `<p style="margin:0 0 14px"><strong>${escHtml(name)}</strong> has accepted and signed the ${PROJECT_NAME}.</p>
             <p style="margin:0 0 14px;font-size:13px;color:#9BA5A3">Signed: ${escHtml(ts)} PT</p>`,
            null,
            `<p style="margin:0;font-size:12px">This notification was sent to ${NOTIFY_EMAIL} because you are the project owner.</p>`
          ),
          text: `${name} accepted the ${PROJECT_NAME}.\nSigned: ${ts} PT`,
        });
        console.log('[tramonto] email result:', JSON.stringify(emailResult));
      } catch (err) {
        console.error('[tramonto] email error:', err);
        emailResult = { error: String(err) };
      }
    } else {
      console.error('[tramonto] emailReady() false — RESEND_API_KEY or CG_NOTIFY_FROM not set');
    }
    return res.status(200).json({ ok: true, name, ts });
  }

  res.setHeader('Allow', 'GET, HEAD, POST');
  return res.status(405).json({ error: 'Method not allowed' });
}

function escHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
