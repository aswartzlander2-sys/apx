// Antiplex accounts: first-run Owner, sign-in / sign-out, password change. Passwords are scrypt
// hashes, sessions are HttpOnly cookies. Everything else (profiles, friends, follows, chats,
// posts…) lives in the chat + social database and is managed from the app's own admin console.
import { HttpError, send, readJson, str } from '../lib/http.js';
import { VERSION } from '../lib/config.js';
import { audit, tx } from './db.js';
import {
  hashPassword, verifyPassword, dummyVerify, passwordProblems, createSession, sessionCookie, sessionUser,
  destroySession, rateLimit,
} from './auth.js';

const USERNAME = /^[a-zA-Z0-9][a-zA-Z0-9._]{2,31}$/;

export function registerAccountRoutes(router, ctx) {
  const { db, settings } = ctx;

  const getUser = (id) => {
    const u = db.prepare('SELECT u.*, r.key AS role_key, r.name AS role_name, r.rank, r.perms FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(id);
    if (!u) throw new HttpError(404, 'Account not found');
    u.perms = JSON.parse(u.perms); return u;
  };
  const needUser = (req) => {
    const u = req.user ?? (req.user = sessionUser(db, req));
    if (!u) throw new HttpError(401, 'Sign in required');
    return u;
  };
  const kickUser = (uid) => { db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid); };
  // Passwords never go over plain http to a remote address (only localhost / HTTPS / a trusted proxy).
  const isLoopback = (ip) => !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');
  const insecure = (req) => !req.isHttps && !isLoopback(req.clientIp);
  const guardInsecureAuth = (req) => {
    if (insecure(req) && !settings.get('security.allowInsecureAuth', ctx.cfg.allowInsecureAuth || false)) {
      throw new HttpError(403, 'For your security, signing in over an unencrypted (http) connection to a remote address is blocked, so your password is never sent in the clear. Put Antiplex behind HTTPS (a reverse proxy, or "apx tls --self-signed" on the host), or on a trusted private network set "allowInsecureAuth": true in the server config.');
    }
  };
  const publicUser = (u) => ({ id: u.id, username: u.username, isOwner: !!u.is_owner, role: u.role_key });

  router.get('/api/health', (req, res) => send(res, 200, { ok: true, version: VERSION, uptime: process.uptime() }));

  router.get('/api/setup/status', (req, res) => {
    const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    send(res, 200, { version: VERSION, hostname: ctx.cfg.hostname, initialized: true, hasOwner: n > 0, insecure: insecure(req) });
  });

  // The very first account becomes the Owner (from the sign-in screen of a brand-new server).
  router.post('/api/setup/owner', async (req, res) => {
    guardInsecureAuth(req);
    rateLimit('owner:' + req.clientIp, 10);
    const b = await readJson(req);
    const username = str(b.username, 'Username', { min: 3, max: 32, pattern: USERNAME });
    const problem = passwordProblems(b.password, username);
    if (problem) throw new HttpError(400, problem);
    const pw = await hashPassword(b.password);
    const user = tx(db, () => {
      if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) throw new HttpError(409, 'This server already has an Owner');
      const role = db.prepare("SELECT id FROM roles WHERE key = 'owner'").get();
      const id = db.prepare('INSERT INTO users (username, pw_hash, role_id, is_owner, created_at, last_login) VALUES (?, ?, ?, 1, ?, ?)')
        .run(username, pw, role.id, Date.now(), Date.now()).lastInsertRowid;
      return getUser(id);
    });
    const nxId = await ctx.nx.ensure(user);
    const display = String(b.display_name || '').trim().slice(0, 64);
    if (display) await ctx.nx.pg.admin('update public.profiles set display_name = $2 where id = $1', [nxId, display]);
    const s = createSession(db, user, req);
    audit(db, user, 'setup.owner_created', `user:${user.id}`, null, req.clientIp);
    send(res, 200, { user: publicUser(user) }, { 'set-cookie': sessionCookie(req, s.token, s.expires) });
  });

  router.post('/api/auth/login', async (req, res) => {
    guardInsecureAuth(req);
    rateLimit('login:' + req.clientIp, 20);
    const b = await readJson(req);
    const username = str(b.username, 'Username', { max: 64 });
    const u = db.prepare('SELECT u.*, r.key AS role_key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.username = ?').get(username);
    if (!u) { await dummyVerify(String(b.password || '')); throw new HttpError(401, 'Wrong username or password'); }
    if (u.status !== 'active') throw new HttpError(403, 'This account has been disabled.');
    if (u.lock_until && u.lock_until > Date.now()) throw new HttpError(403, `Too many failed sign-ins. Try again in ${Math.ceil((u.lock_until - Date.now()) / 60000)} minute(s).`);
    if (!(await verifyPassword(String(b.password || ''), u.pw_hash))) {
      const n = u.failed_logins + 1;
      db.prepare('UPDATE users SET failed_logins = ?, lock_until = ? WHERE id = ?').run(n >= 5 ? 0 : n, n >= 5 ? Date.now() + 15 * 60_000 : null, u.id);
      audit(db, null, 'auth.failed', `user:${u.id}`, { attempts: n }, req.clientIp);
      throw new HttpError(401, 'Wrong username or password');
    }
    db.prepare('UPDATE users SET failed_logins = 0, lock_until = NULL, last_login = ? WHERE id = ?').run(Date.now(), u.id);
    const s = createSession(db, u, req);
    audit(db, u, 'auth.login', `user:${u.id}`, null, req.clientIp);
    send(res, 200, { user: publicUser(u) }, { 'set-cookie': sessionCookie(req, s.token, s.expires) });
  });

  router.post('/api/auth/logout', (req, res) => {
    const u = sessionUser(db, req);
    destroySession(db, req);
    if (u) audit(db, u, 'auth.logout', `user:${u.id}`, null, req.clientIp);
    send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, '', 0) });
  });

  router.post('/api/auth/password', async (req, res) => {
    const u = needUser(req);
    const b = await readJson(req);
    if (!(await verifyPassword(String(b.current || ''), u.pw_hash))) throw new HttpError(401, 'Your current password is wrong');
    const problem = passwordProblems(b.password, u.username); if (problem) throw new HttpError(400, problem);
    db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(await hashPassword(b.password), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(u.id, u.sessionId);
    audit(db, u, 'auth.password_changed', `user:${u.id}`, null, req.clientIp);
    send(res, 200, { ok: true });
  });

  // Confirms the password without signing in again (used before deleting your own account).
  router.post('/api/auth/check', async (req, res) => {
    const u = needUser(req);
    rateLimit('check:' + u.id, 10);
    const b = await readJson(req);
    send(res, 200, { ok: await verifyPassword(String(b.password || ''), u.pw_hash) });
  });

  return { needUser, getUser, kickUser, guardInsecureAuth };
}
