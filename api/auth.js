// Common Ground — accounts: first-admin setup, sign in/out, invites, members.
import {
  storageReady, redis, getJSON, setJSON, clean, validProject, ROLES, normalizeIdentifier,
  hashPassword, verifyPassword, passwordProblem, token, createSession, destroySession,
  currentUser, publicUser, rateLimited, ip, trackUsage, monthKey, PROJECTS, indexUser, siteOrigin, projectPath, listProjects, notify, roleSlug,
  sendEmail, emailLayout, escHtml,
} from './_lib.js';
import { ensureProfile, getProfile, sanitize, canEditProfile, handleProblem, renameProfile } from './_gcp.js';

const INVITE_DAYS = 14;
const origin = (req) => siteOrigin(req);
const canManage = (u, project) => !!u && (u.admin || (u.projects || {})[project] === 'gc');
// owners can see the team and add co-owners (e.g. a spouse); GCs/admins manage everyone
const canSeeTeam = (u, project) => canManage(u, project) || (!!u && (u.projects || {})[project] === 'client');
const ACCOUNT_TYPES = ['homeowner', 'contractor', 'designer', 'architect', 'trade'];
// ── Specialty Trades: the list Common Ground uses to answer "Find a sub" requests near a job
export const TRADE_LIST = ['Electrical', 'Plumbing', 'HVAC', 'Framing', 'Concrete', 'Roofing', 'Drywall', 'Painting', 'Tile', 'Flooring', 'Cabinets',
  'Landscape', 'Demolition', 'Surveying', 'Environmental testing', 'Other'];
const TRADE_RADII = [10, 25, 50, 100];
function cleanTradeProfile(t) {
  t = t || {};
  const trades = (Array.isArray(t.trades) ? t.trades : []).map((x) => clean(x, 40)).filter((x) => TRADE_LIST.includes(x));
  const uniq = [...new Set(trades)];
  if (!uniq.length) return { error: 'trade_required' };
  const zip = String(t.zip || '').replace(/\D/g, '').slice(0, 5);
  if (zip.length !== 5) return { error: 'zip_required' };
  const radius = TRADE_RADII.includes(Number(t.radius)) ? Number(t.radius) : 25;
  return { profile: { trades: uniq, zip, radius, updatedAt: new Date().toISOString() } };
}
async function saveTradeProfile(u, profile) {
  u.tradeProfile = profile;
  await setJSON(`cg:user:${u.identifier}`, u);
  await redis(['HSET', 'cg:trades', u.identifier, JSON.stringify(Object.assign({ name: u.name, company: u.company || '', identifier: u.identifier, joinedAt: u.createdAt }, profile))]);
}
// ── project hierarchy: owner (client) > GC > trade ──
// Owners have final say: they can invite, re-role or remove anyone. A GC can start a project and invite
// any role (including the homeowner, who then sits above them), and manages trades + GC team.
const RANK = { client: 3, gc: 2, designer: 2, trade: 1 };   // designers sit beside the GC, hired by the owner
const myRole = (u, project) => (u && (u.projects || {})[project]) || (u && u.admin ? 'admin' : null);
function canInviteRole(u, project, role) {
  const me = myRole(u, project);
  return me === 'admin' || me === 'client' || (me === 'gc' && ['client', 'gc', 'trade', 'designer'].includes(role))
    || (me === 'designer' && ['client', 'trade'].includes(role));   // a designer can bring in the homeowner and their own trades
}
async function canActOn(u, project, target) {       // remove / re-role another member
  const me = myRole(u, project);
  if (!target || target.identifier === u.identifier) return false;
  if (me === 'admin' || me === 'client') return true;
  if (me !== 'gc' || target.role === 'client' || target.role === 'designer') return false;   // the owner manages their designer
  const st = (await getJSON(`cg:project:${project}`)) || {};
  return !(st.hiredGc && st.hiredGc.identifier === target.identifier);   // only the owner can remove the hired GC
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!storageReady()) return res.status(503).json({ error: 'storage_not_configured' });
  const q = req.query || {};
  const b = req.method === 'POST' ? (req.body || {}) : {};
  const action = clean(req.method === 'GET' ? q.action : b.action, 30);
  await trackUsage();

  try {
    // ── who am I
    if (req.method === 'GET' && action === 'me') {
      const u = await currentUser(req);
      const adminExists = !!(await redis(['GET', 'cg:admin:exists']));
      return res.status(200).json({ ok: true, user: publicUser(u), adminExists });
    }

    // ── look up an invite (to show "Welcome, Name")
    if (req.method === 'GET' && action === 'invite') {
      const inv = await getJSON(`cg:invite:${clean(q.token, 80)}`);
      if (!inv) return res.status(404).json({ error: 'invite_invalid' });
      const existing = await getJSON(`cg:user:${inv.identifier}`);
      return res.status(200).json({ ok: true, invite: { name: inv.name, identifier: inv.identifier, role: inv.role, project: inv.project, hasAccount: !!existing } });
    }

    // ── members list (GC / admin)
    if (req.method === 'GET' && action === 'members') {
      const project = clean(q.project, 60);
      const u = await currentUser(req);
      if (!(await validProject(project)) || !canSeeTeam(u, project)) return res.status(403).json({ error: 'forbidden' });
      const flat = (await redis(['HGETALL', `cg:members:${project}`])) || [];
      const members = [];
      for (let i = 0; i < flat.length; i += 2) { try { members.push(JSON.parse(flat[i + 1])); } catch (e) {} }
      return res.status(200).json({ ok: true, members });
    }

    // ── platform usage + upgrade alerts (admin only)
    if (req.method === 'GET' && action === 'stats') {
      const u = await currentUser(req);
      if (!u || !u.admin) return res.status(403).json({ error: 'forbidden' });
      const flat = (await redis(['HGETALL', `cg:usage:${monthKey()}`])) || [];
      const usage = {}; for (let i = 0; i < flat.length; i += 2) usage[flat[i]] = Number(flat[i + 1]) || 0;
      let members = 0; for (const p of (await listProjects()).map((x) => x.id)) members += Number(await redis(['HLEN', `cg:members:${p}`])) || 0;
      const keys = Number(await redis(['DBSIZE'])) || 0;
      const requests = usage.requests || 0, emails = usage.emails || 0;
      const limits = { commands: 500000, invocations: 1000000, membersSoft: 50, emails: 3000 };
      // days elapsed → projected month-end
      const now = new Date(); const day = now.getUTCDate(); const dim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
      const estCommands = requests * 7;   // ~7 database commands per request on average
      const proj = (v) => Math.round(v / Math.max(day, 1) * dim);
      const alerts = [];
      if ((process.env.CG_VERCEL_PLAN || '').toLowerCase() !== 'pro')
        alerts.push({ level: 'soon', text: 'Vercel Hobby is for non-commercial use. Move to Vercel Pro ($20/mo) before homeowners on paid jobs rely on this, then set CG_VERCEL_PLAN=pro to clear this note.' });
      if (proj(estCommands) >= limits.commands * 0.8) alerts.push({ level: 'now', text: `Database on pace for ~${proj(estCommands).toLocaleString()} commands this month (free limit 500K). Switch Upstash to Pay-as-you-go now (about $0.20 per 100K).` });
      else if (proj(estCommands) >= limits.commands * 0.6) alerts.push({ level: 'soon', text: 'Database usage is past 60% of the free tier pace. Plan to switch Upstash to Pay-as-you-go.' });
      if (proj(requests) >= limits.invocations * 0.7) alerts.push({ level: 'soon', text: 'Server requests are trending toward the Vercel Hobby limit. Vercel Pro covers this.' });
      if (emails >= limits.emails * 0.6) alerts.push({ level: emails >= limits.emails * 0.85 ? 'now' : 'soon', text: `Email notifications: ${emails.toLocaleString()} of 3,000 free this month. Resend Pro is $20/mo for 50K.` });
      if (members >= 40) alerts.push({ level: 'soon', text: 'Approaching 50 people with access. Time to move sign-in to a full auth provider (self-serve password reset, 2-factor).' });
      const support = ((await redis(['LRANGE', 'cg:support', '0', '9'])) || []).map((r) => { try { const x = JSON.parse(r); delete x.ip; return x; } catch (e) { return null; } }).filter(Boolean);
      const supportTotal = Number(await redis(['LLEN', 'cg:support'])) || 0;
      return res.status(200).json({ ok: true, month: monthKey(), requests, estCommands, emails, members, keys, limits, alerts, support, supportTotal });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

    // ── one-time first admin (Ben) — needs CG_ADMIN_SETUP_CODE from Vercel env
    if (action === 'setup') {
      if (await redis(['GET', 'cg:admin:exists'])) return res.status(409).json({ error: 'admin_exists' });
      const code = process.env.CG_ADMIN_SETUP_CODE || '';
      if (!code || clean(b.code, 100) !== code) return res.status(401).json({ error: 'bad_setup_code' });
      const identifier = normalizeIdentifier(b.identifier);
      if (!identifier) return res.status(400).json({ error: 'bad_identifier' });
      const pp = passwordProblem(b.password); if (pp) return res.status(400).json({ error: 'weak_password', message: pp });
      const name = clean(b.name, 80) || 'GC';
      const user = { name, identifier, hash: hashPassword(b.password), admin: true, projects: { anita: 'gc' }, createdAt: new Date().toISOString() };
      await setJSON(`cg:user:${identifier}`, user);
      await indexUser(identifier);
      await redis(['SET', 'cg:admin:exists', identifier]);
      await redis(['HSET', 'cg:members:anita', identifier, JSON.stringify({ name, identifier, role: 'gc', status: 'active', admin: true })]);
      await createSession(req, res, identifier);
      return res.status(200).json({ ok: true, user: publicUser(user) });
    }

    // ── sign in
    if (action === 'login') {
      const identifier = normalizeIdentifier(b.identifier);
      if (!identifier || typeof b.password !== 'string') return res.status(400).json({ error: 'bad_login' });
      if (await rateLimited(`cg:rl:login:${identifier}`, 10, 900) || await rateLimited(`cg:rl:ip:${ip(req)}`, 40, 900)) {
        return res.status(429).json({ error: 'too_many_attempts' });
      }
      const u = await getJSON(`cg:user:${identifier}`);
      if (!u || !verifyPassword(b.password, u.hash)) return res.status(401).json({ error: 'bad_login' });
      if (u.disabled) return res.status(403).json({ error: 'account_disabled' });
      await createSession(req, res, identifier);
      return res.status(200).json({ ok: true, user: publicUser(u) });
    }

    // ── self sign-up from the landing page ("Use Tool")
    if (action === 'signup') {
      if (await rateLimited(`cg:rl:signup:${ip(req)}`, 10, 3600)) return res.status(429).json({ error: 'too_many_attempts' });
      const identifier = normalizeIdentifier(b.identifier);
      if (!identifier) return res.status(400).json({ error: 'bad_identifier' });
      const name = clean(b.name, 80);
      if (name.length < 2) return res.status(400).json({ error: 'name_required' });
      const accountType = clean(b.accountType, 20);
      if (!ACCOUNT_TYPES.includes(accountType)) return res.status(400).json({ error: 'account_type_required' });
      const pp = passwordProblem(b.password); if (pp) return res.status(400).json({ error: 'weak_password', message: pp });
      let tp = null;
      if (accountType === 'trade') { tp = cleanTradeProfile(b.trade); if (tp.error) return res.status(400).json({ error: tp.error }); }
      if (await getJSON(`cg:user:${identifier}`)) return res.status(409).json({ error: 'account_exists' });
      const user = { name, identifier, hash: hashPassword(b.password), admin: false, projects: {}, accountType,
                     company: clean(b.company, 80), createdAt: new Date().toISOString(), source: 'signup' };
      await setJSON(`cg:user:${identifier}`, user);
      await indexUser(identifier);
      if (tp) await saveTradeProfile(user, tp.profile);
      if (accountType === 'contractor') await ensureProfile(user).catch(() => {});   // every GC gets a public profile
      await createSession(req, res, identifier);
      return res.status(200).json({ ok: true, user: publicUser(user), next: '/dashboard' });
    }

    // ── choose homeowner / contractor later (accounts made from invites)
    if (action === 'set-type') {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: 'sign_in_required' });
      const accountType = clean(b.accountType, 20);
      if (!ACCOUNT_TYPES.includes(accountType)) return res.status(400).json({ error: 'account_type_required' });
      u.accountType = accountType; await setJSON(`cg:user:${u.identifier}`, u);
      if (accountType === 'contractor') await ensureProfile(u).catch(() => {});
      return res.status(200).json({ ok: true, user: publicUser(u) });
    }

    // ── a Specialty Trade's list entry: trades + where they work (also used to join the list after signing in)
    if (action === 'trade-profile') {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: 'sign_in_required' });
      if (b.leave === true) { delete u.tradeProfile; await setJSON(`cg:user:${u.identifier}`, u); await redis(['HDEL', 'cg:trades', u.identifier]); return res.status(200).json({ ok: true, user: publicUser(u) }); }
      const tp = cleanTradeProfile(b.trade);
      if (tp.error) return res.status(400).json({ error: tp.error });
      if (!u.accountType) u.accountType = 'trade';
      if (clean(b.company, 80)) u.company = clean(b.company, 80);
      await saveTradeProfile(u, tp.profile);
      return res.status(200).json({ ok: true, user: publicUser(u) });
    }

    // ── GC public profile: upload one photo (already shrunk in the browser) → URL
    if (action === 'gcp-photo') {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: 'sign_in_required' });
      const p = await getProfile(clean(b.handle, 40));
      if (!canEditProfile(u, p)) return res.status(403).json({ error: 'not_allowed' });
      if (await rateLimited(`cg:rl:gcp-photo:${u.identifier}`, 120, 3600)) return res.status(429).json({ error: 'too_many', message: 'Too many uploads. Try again in an hour.' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data || ''));
      if (!m) return res.status(400).json({ error: 'bad_image', message: 'That file isn’t a photo we can use.' });
      if (m[1].length > 2_400_000) return res.status(413).json({ error: 'too_big', message: 'That photo is too large.' });
      const id = token(9).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || String(Date.now());
      await redis(['SET', `cg:gcpimg:${p.handle}:${id}`, m[1]]);
      return res.status(200).json({ ok: true, url: `/api/page?view=gcimg&h=${p.handle}&id=${id}` });
    }

    // ── GC public profile: save (owner, or platform admin; badges are admin-only)
    if (action === 'gcp-save') {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: 'sign_in_required' });
      const p = await getProfile(clean(b.handle, 40));
      if (!canEditProfile(u, p)) return res.status(403).json({ error: 'not_allowed' });
      const next = sanitize(b.profile || {}, !!u.admin, p);
      const want = next.handle || p.handle;
      const prob = await handleProblem(want, p.handle);
      if (prob) return res.status(400).json({ error: 'handle', message: prob });
      const saved = Object.assign({}, next, { handle: p.handle, owner: p.owner || '', createdAt: p.createdAt, updatedAt: new Date().toISOString(), seedRev: p.seedRev, submittedAt: p.submittedAt || '' });
      if (want !== p.handle) await renameProfile(saved, want);
      else await setJSON(`cg:gcp:${p.handle}`, saved);
      return res.status(200).json({ ok: true, profile: Object.assign({}, saved, { handle: want }) });
    }

    // ── GC public profile: send it in to Common Ground (from the /join-gc invite) → turns it on, tells Ben
    if (action === 'gcp-submit') {
      const u = await currentUser(req);
      if (!u) return res.status(401).json({ error: 'sign_in_required' });
      const p = await getProfile(clean(b.handle, 40));
      if (!canEditProfile(u, p)) return res.status(403).json({ error: 'not_allowed' });
      if (await rateLimited(`cg:rl:gcp-submit:${u.identifier}`, 10, 3600)) return res.status(429).json({ error: 'too_many', message: 'Already sent. We\u2019ll be in touch.' });
      const first = !p.submittedAt;
      p.submittedAt = new Date().toISOString(); p.published = true; p.updatedAt = p.submittedAt;
      await setJSON(`cg:gcp:${p.handle}`, p);
      const url = origin(req) + '/' + p.handle;
      const who = [p.name, p.company].filter(Boolean).join(' · ') || p.handle;
      await sendEmail({ to: (process.env.CG_GCP_NOTIFY || 'bmgordon10@gmail.com').split(',').map((x) => x.trim()).filter(Boolean),
        subject: (first ? 'New GC profile: ' : 'GC profile updated: ') + who,
        html: emailLayout('GC profile', `<p style="margin:0 0 10px;font-size:15px;color:#FDFFFE">${escHtml(who)} ${first ? 'sent in a profile' : 'sent in an updated profile'}${p.city ? ' (' + escHtml(p.city) + ')' : ''}.</p><p style="margin:0;font-size:14px;color:rgba(253,255,254,.65)">They show up in Your builder on every master sheet, ready to pick for a project.</p>`, { url, label: 'See his profile' }),
        text: `${who} ${first ? 'sent in a profile' : 'updated his profile'}: ${url}`,
        replyTo: (p.contact || {}).email || undefined }).catch(() => {});
      return res.status(200).json({ ok: true, submittedAt: p.submittedAt });
    }

    if (action === 'logout') {
      await destroySession(req, res);
      return res.status(200).json({ ok: true });
    }

    // ── accept an invite: set password (new account, or reset) and join the project
    if (action === 'accept') {
      const t = clean(b.token, 80);
      const inv = await getJSON(`cg:invite:${t}`);
      if (!inv) return res.status(404).json({ error: 'invite_invalid' });
      const pp = passwordProblem(b.password); if (pp) return res.status(400).json({ error: 'weak_password', message: pp });
      const existing = await getJSON(`cg:user:${inv.identifier}`);
      const user = existing || { name: inv.name, identifier: inv.identifier, admin: false, projects: {}, createdAt: new Date().toISOString() };
      user.hash = hashPassword(b.password);
      user.projects = Object.assign({}, user.projects, { [inv.project]: user.admin ? 'gc' : inv.role });
      if (clean(b.name, 80)) user.name = clean(b.name, 80);
      await setJSON(`cg:user:${inv.identifier}`, user);
      await indexUser(inv.identifier);
      await redis(['DEL', `cg:invite:${t}`]);
      await redis(['DEL', `cg:invitefor:${inv.project}:${inv.identifier}`]);
      await redis(['HSET', `cg:members:${inv.project}`, inv.identifier, JSON.stringify({ name: user.name, identifier: inv.identifier, role: inv.role, status: 'active', joinedAt: new Date().toISOString() })]);
      await createSession(req, res, inv.identifier);
      if (inv.role === 'designer') await notify(req, inv.project, { text: `${user.name} joined as the designer`, targets: ['client', 'gc'], by: user.name, byAccount: user.identifier });
      if (inv.role === 'client') {
        const owners = (await redis(['HGETALL', `cg:members:${inv.project}`])) || [];
        let active = 0; for (let i = 1; i < owners.length; i += 2) { try { const m = JSON.parse(owners[i]); if (m.role === 'client' && m.status === 'active') active++; } catch (e) {} }
        if (active === 1) await notify(req, inv.project, { text: `${user.name} joined as the homeowner — they now have final say on approvals`, targets: ['gc'], by: user.name, byAccount: user.identifier });
      }
      return res.status(200).json({ ok: true, user: publicUser(user), project: inv.project, role: user.projects[inv.project] });
    }

    // ── invite someone (GC / admin) — also used to reset a password
    if (action === 'invite') {
      const u = await currentUser(req);
      const project = clean(b.project, 60);
      const role = clean(b.role, 10);
      if (!(await validProject(project)) || !canInviteRole(u, project, role)) return res.status(403).json({ error: 'forbidden' });
      if (!ROLES.includes(role)) return res.status(400).json({ error: 'bad_role' });
      const identifier = normalizeIdentifier(b.identifier);
      if (!identifier) return res.status(400).json({ error: 'bad_identifier' });
      const name = clean(b.name, 80);
      if (!name) return res.status(400).json({ error: 'name_required' });
      const t = token(24);
      const oldTok = await redis(['GET', `cg:invitefor:${project}:${identifier}`]);
      if (oldTok) await redis(['DEL', `cg:invite:${oldTok}`]);
      await setJSON(`cg:invite:${t}`, { project, role, name, identifier, by: u.identifier, at: new Date().toISOString() }, INVITE_DAYS * 86400);
      await redis(['SET', `cg:invitefor:${project}:${identifier}`, t, 'EX', String(INVITE_DAYS * 86400)]);
      const prev = await redis(['HGET', `cg:members:${project}`, identifier]);
      const status = prev ? (JSON.parse(prev).status === 'active' ? 'active' : 'invited') : 'invited';
      const specialty = role === 'trade' ? clean(b.trade, 60) : '';
      const entry = { name, identifier, role, status, invitedAt: new Date().toISOString() };
      if (specialty) entry.trade = specialty; else if (prev && role === 'trade' && JSON.parse(prev).trade) entry.trade = JSON.parse(prev).trade;
      await redis(['HSET', `cg:members:${project}`, identifier, JSON.stringify(entry)]);
      return res.status(200).json({ ok: true, link: `${origin(req)}/${projectPath(project)}/${roleSlug(role)}?invite=${t}`, expiresInDays: INVITE_DAYS });
    }

    // ── remove someone from a project (GC / admin)
    // ── change someone's role on a project (hierarchy-checked)
    if (action === 'set-role') {
      const u = await currentUser(req);
      const project = clean(b.project, 60), role = clean(b.role, 10);
      if (!u || !(await validProject(project)) || !ROLES.includes(role)) return res.status(400).json({ error: 'bad_request' });
      const identifier = normalizeIdentifier(b.identifier);
      const raw = identifier && await redis(['HGET', `cg:members:${project}`, identifier]);
      const target = raw ? JSON.parse(raw) : null;
      if (!target) return res.status(404).json({ error: 'not_found' });
      if (!(await canActOn(u, project, target)) || !canInviteRole(u, project, role) || (myRole(u, project) === 'gc' && role === 'client')) return res.status(403).json({ error: 'forbidden' });
      target.role = role;
      await redis(['HSET', `cg:members:${project}`, identifier, JSON.stringify(target)]);
      const tu = await getJSON(`cg:user:${identifier}`);
      if (tu) { tu.projects = Object.assign({}, tu.projects, { [project]: tu.admin ? 'gc' : role }); await setJSON(`cg:user:${identifier}`, tu); }
      const pend = await redis(['GET', `cg:invitefor:${project}:${identifier}`]);
      if (pend) { const inv = await getJSON(`cg:invite:${pend}`); if (inv) { inv.role = role; await setJSON(`cg:invite:${pend}`, inv, INVITE_DAYS * 86400); } }
      return res.status(200).json({ ok: true });
    }

    if (action === 'remove') {
      const u = await currentUser(req);
      const project = clean(b.project, 60);
      if (!u || !(await validProject(project))) return res.status(403).json({ error: 'forbidden' });
      const identifier = normalizeIdentifier(b.identifier);
      if (!identifier || identifier === u.identifier) return res.status(400).json({ error: 'bad_identifier' });
      const raw = await redis(['HGET', `cg:members:${project}`, identifier]);
      if (!(await canActOn(u, project, raw ? JSON.parse(raw) : { identifier, role: 'trade' }))) return res.status(403).json({ error: 'forbidden' });
      await redis(['HDEL', `cg:members:${project}`, identifier]);
      const pendTok = await redis(['GET', `cg:invitefor:${project}:${identifier}`]);
      if (pendTok) { await redis(['DEL', `cg:invite:${pendTok}`]); await redis(['DEL', `cg:invitefor:${project}:${identifier}`]); }
      const target = await getJSON(`cg:user:${identifier}`);
      if (target && target.projects) { delete target.projects[project]; await setJSON(`cg:user:${identifier}`, target); }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'bad_action' });
  } catch (err) {
    return res.status(500).json({ error: 'server_error', message: String(err.message || err).slice(0, 200) });
  }
}

