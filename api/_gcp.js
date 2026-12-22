// Common Ground — public GC profiles.
//   Every contractor account gets one (made at sign-up, or the first time they open /profile).
//   Public page: buildcommonground.io/<handle>   (served by page.js when the path isn't a project)
//   Editor:      buildcommonground.io/profile    (the owner, or a platform admin with ?h=<handle>)
//   A proposal links to it as /<handle>?from=<proposal slug>, which adds the way back.
// Redis: cg:gcp:<handle> profile JSON · cg:gcps set of handles · cg:gcp-owner:<identifier> → handle
//        cg:gcpimg:<handle>:<id> base64 JPEG (uploads; built-in seeds use /assets paths)
import fs from 'node:fs';
import path from 'node:path';
import { redis, getJSON, setJSON, clean, RESERVED_PATHS, BUILTIN, projectIdFromPath } from './_lib.js';

const RESERVED = new Set(RESERVED_PATHS.concat(['profile', 'gc', 'rfq', 'walk', 'proposal', 'start', 'tramonto-rfq', 'tramonto-design', 'tramonto-project', 'coolidge-rfq',
  'tramonto-proposal', 'join-gc', 'join', 'login', 'logout', 'settings', 'pricing', 'about', 'terms', 'privacy', 'contact', 'gcs', 'pros']));
const HANDLE_RE = /^[a-z0-9][a-z0-9-]{2,39}$/;
export const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

// built-in profiles shipped with the code (seeded into Redis once; edits made on the platform win after that)
const SEEDS = { trujillo: 'gcp-seed-trujillo.json' };
function readSeed(h) {
  try { return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'api', '_pages', SEEDS[h]), 'utf8')); } catch (e) { return null; }
}

// Two states per profile:
//   standalone showcase — /<handle>, no project ties (default; what a GC shares, what anyone finds)
//   attached            — reached from a proposal that links this GC: that project's kind of work leads,
//                         plus the way back. Only proposals listed here (or attached from the console later,
//                         cg:gcp-attach:<slug> → same JSON) get it; a made-up ?from is ignored.
// slug = the proposal's URL slug (address); lead = group names that match that project, in order.
const ATTACHED = {
  '16821sunset': { handle: 'trujillo', lead: ['Driveways & slabs', 'Steps & stairs', 'Outdoor showers'] },
  '1329goucher': { handle: 'trujillo', lead: ['Foundations', 'Driveways & slabs', 'Steps & stairs', 'More concrete work'] },
};
// the builder a proposal links (the master sheet's "Your builder" saves cg:gcp-attach:<slug>; a saved
// record — even an empty one, meaning "no builder" — wins over the code map)
export async function attachedTo(slug) {
  slug = String(slug || '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)) return null;
  const rec = await getJSON(`cg:gcp-attach:${slug}`);
  const a = rec || ATTACHED[slug];
  if (!a || !a.handle) return null;
  return { handle: a.handle, lead: Array.isArray(a.lead) ? a.lead.slice(0, 8).map((x) => clean(String(x), 60)).filter(Boolean) : [] };
}
export async function attachment(slug, handle) {
  const a = await attachedTo(slug);
  if (!a || a.handle !== handle) return null;
  return { from: String(slug).toLowerCase(), lead: a.lead };
}
export async function saveAttachment(slug, handle, lead) {
  await setJSON(`cg:gcp-attach:${slug}`, { handle: handle || '', lead: handle ? lead : [], updatedAt: new Date().toISOString() });
}
// the "Your builder" card on a client proposal (only a published profile; clients can't open drafts)
export async function builderFor(slug) {
  const a = await attachedTo(slug);
  const p = a && await getProfile(a.handle);
  if (!p || p.published === false) return null;
  return { handle: p.handle, name: p.name, company: p.company, avatar: p.avatar };
}
// every GC profile, for the master sheet's directory (newly sent-in first)
export async function listProfiles() {
  const hs = new Set([...((await redis(['SMEMBERS', 'cg:gcps'])) || []), ...Object.keys(SEEDS)]);
  const out = [];
  for (const h of hs) {
    const p = await getProfile(h).catch(() => null);
    if (!p) continue;
    out.push({ handle: p.handle, name: p.name, company: p.company, city: p.city, avatar: p.avatar, published: p.published !== false,
      verified: !!p.verified, topGc: !!p.topGc, submittedAt: p.submittedAt || '', hasOwner: !!p.owner,
      groups: (p.groups || []).map((g) => ({ name: g.name, n: g.items.length, img: (g.items[0] || {}).img || '' })),
      works: (p.groups || []).reduce((a, g) => a + g.items.length, 0) + (p.portfolio || []).length });
  }
  return out.sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || '') || (a.name || a.handle).localeCompare(b.name || b.handle));
}

export async function handleProblem(h, ownHandle) {
  if (!HANDLE_RE.test(h)) return 'Use 3–40 lowercase letters, numbers or dashes.';
  if (h === ownHandle) return '';
  if (RESERVED.has(h) || BUILTIN[h] || Object.values(BUILTIN).some((b) => b.path === h)) return 'That link is taken.';
  if (await projectIdFromPath(h)) return 'That link is taken.';
  if (SEEDS[h] || await redis(['SISMEMBER', 'cg:gcps', h])) return 'That link is taken.';
  return '';
}

export async function getProfile(h) {
  h = String(h || '').toLowerCase();
  if (!HANDLE_RE.test(h)) return null;
  let p = await getJSON(`cg:gcp:${h}`);
  if (!p && SEEDS[h] && !(await redis(['GET', `cg:gcp-moved:${h}`]))) {
    p = sanitize(Object.assign(readSeed(h) || {}, { handle: h }), true);
    p.createdAt = p.updatedAt = new Date().toISOString(); p.seedRev = (readSeed(h) || {}).seedRev || 1;
    await setJSON(`cg:gcp:${h}`, p);
    await redis(['SADD', 'cg:gcps', h]);
  } else if (p && SEEDS[h]) {
    // a newer built-in seed (seedRev) replaces the content once; link, owner and history stay
    const seed = readSeed(h);
    if (seed && (seed.seedRev || 1) > (p.seedRev || 1)) {
      const keep = { owner: p.owner || '', createdAt: p.createdAt, updatedAt: new Date().toISOString(), seedRev: seed.seedRev };
      if (seed.patch) {
        // a patch seed changes only what it names, so edits made on the platform stay
        const next = Object.assign({}, p), pt = seed.patch;
        if (Array.isArray(pt.stats)) next.stats = pt.stats;
        (pt.upsertGroups || []).slice().reverse().forEach((g) => {
          const gs = (next.groups || []).slice(); const i = gs.findIndex((x) => x.name === g.name);
          if (i >= 0) gs[i] = g; else gs.unshift(g);
          next.groups = gs;
        });
        p = Object.assign(sanitize(next, true), keep);
      } else {
        p = Object.assign(sanitize(Object.assign({}, seed, { handle: h }), true), keep);
      }
      await setJSON(`cg:gcp:${h}`, p);
    }
  }
  return p;
}

export async function profileFor(u) {
  if (!u) return null;
  const h = await redis(['GET', `cg:gcp-owner:${u.identifier}`]);
  return h ? getProfile(h) : null;
}

// every contractor gets a profile; returns it (creates a draft the first time)
export async function ensureProfile(u) {
  if (!u || u.accountType !== 'contractor') return null;
  const have = await profileFor(u);
  if (have) return have;
  const base = slugify(u.company || u.name) || 'gc';
  let h = base.length < 3 ? `${base}-gc` : base;
  for (let i = 2; await handleProblem(h, ''); i++) h = `${base.slice(0, 36)}-${i}`;
  const p = sanitize({ handle: h, name: u.name, company: u.company || '', published: false }, false);
  p.owner = u.identifier; p.createdAt = p.updatedAt = new Date().toISOString();
  await setJSON(`cg:gcp:${h}`, p);
  await redis(['SADD', 'cg:gcps', h]);
  await redis(['SET', `cg:gcp-owner:${u.identifier}`, h]);
  return p;
}

const IMG_RE = /^(\/assets\/[a-z0-9/_.-]{1,120}\.(jpg|jpeg|png|webp)|\/api\/page\?view=gcimg&h=[a-z0-9-]{3,40}&id=[a-z0-9]{6,24})$/i;
const img = (v) => (typeof v === 'string' && IMG_RE.test(v) ? v : '');
const list = (a, n) => (Array.isArray(a) ? a.slice(0, n) : []);

// keeps only known fields; badges are admin-only (kept from `prev` unless `admin`)
export function sanitize(p, admin, prev) {
  p = p || {}; prev = prev || {};
  const out = {
    handle: clean(p.handle, 40).toLowerCase(),
    name: clean(p.name, 80), company: clean(p.company, 80), city: clean(p.city, 80),
    about: clean(p.about, 1200), avatar: img(p.avatar),
    pills: list(p.pills, 8).map((x) => clean(String(x), 60)).filter(Boolean),
    stats: list(p.stats, 4).map((s) => ({ n: clean(String((s || {}).n || ''), 12), l: clean(String((s || {}).l || ''), 30) })).filter((s) => s.n && s.l),
    groups: list(p.groups, 8).map((g) => ({
      name: clean((g || {}).name, 60),
      items: list((g || {}).items, 12).map((i) => ({ img: img((i || {}).img), t: clean((i || {}).t, 80), d: clean((i || {}).d, 240) })).filter((i) => i.img),
    })).filter((g) => g.name && g.items.length),
    portfolio: list(p.portfolio, 40).map((i) => ({
      img: img((i || {}).img), t: clean((i || {}).t, 80), m: clean((i || {}).m, 60), d: clean((i || {}).d, 240),
      type: ['concrete', 'landscape', 'other'].includes((i || {}).type) ? i.type : 'other',
    })).filter((i) => i.img),
    contact: { email: clean(((p.contact || {}).email) || '', 120), phone: clean(((p.contact || {}).phone) || '', 30) },
    published: p.published !== false,
    verified: admin ? !!p.verified : !!prev.verified,
    topGc: admin ? !!p.topGc : !!prev.topGc,
  };
  return out;
}

// what the public page gets (no owner id, no contact unless they filled it in)
export const publicProfile = (p) => p && ({
  handle: p.handle, name: p.name, company: p.company, city: p.city, about: p.about, avatar: p.avatar,
  pills: p.pills || [], stats: p.stats || [], groups: p.groups || [], portfolio: p.portfolio || [],
  verified: !!p.verified, topGc: !!p.topGc, contact: p.contact || {}, published: p.published !== false,
});

export const canEditProfile = (u, p) => !!u && !!p && (u.admin || (p.owner && p.owner === u.identifier));

// rename: move the record and its pointer (uploaded images keep their old-handle URLs, still served)
export async function renameProfile(p, newHandle) {
  const old = p.handle;
  p.handle = newHandle;
  await setJSON(`cg:gcp:${newHandle}`, p);
  await redis(['SADD', 'cg:gcps', newHandle]);
  await redis(['DEL', `cg:gcp:${old}`]);
  await redis(['SREM', 'cg:gcps', old]);
  if (p.owner) await redis(['SET', `cg:gcp-owner:${p.owner}`, newHandle]);
  await redis(['SET', `cg:gcp-moved:${old}`, newHandle]);
}
export const movedTo = (h) => redis(['GET', `cg:gcp-moved:${String(h || '').toLowerCase()}`]);
