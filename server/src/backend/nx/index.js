// Antiplex: wires the chat + social database into the backend — the account bridge (one Antiplex
// account = one sign-in, with the workspace's passwords, 2FA and passkeys), the PostgREST-style
// API, RPCs, realtime, file storage and the NextDimension storage link.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { HttpError, send, readJson, str } from '../../lib/http.js';
import { VERSION } from '../../lib/config.js';
import { Pg, jsonSafe } from './pg.js';
import { runRest, runRpc, restErrorBody } from './rest.js';
import { Realtime } from './realtime.js';
import { Media, cleanKey } from './media.js';
import { hashPassword, passwordProblems, createSession, sessionCookie, sessionUser, rateLimit } from '../auth.js';
import { audit, tx } from '../db.js';

const USERNAME = /^[a-zA-Z0-9][a-zA-Z0-9._]{2,31}$/;

export function setupAntiplex(ctx) {
  const { cfg, db, settings } = ctx;
  const pg = new Pg(cfg.dataDir);
  const rt = new Realtime(pg);
  const media = new Media({ cfg, pg, settings });
  const nx = { pg, rt, media };
  ctx.nx = nx;

  /* ---------------- account bridge ---------------- */
  // Every workspace account gets a matching auth.users row (and, through the schema's trigger, a
  // profile). The uuid is stored on the workspace account.
  const pending = new Map();
  nx.ensure = async (u) => {
    if (!u) return null;
    if (u.nx_id && nx.known?.has(u.nx_id)) return u.nx_id;
    if (pending.has(u.id)) return pending.get(u.id);
    const p = (async () => {
      let id = u.nx_id || db.prepare('SELECT nx_id FROM users WHERE id = ?').get(u.id)?.nx_id;
      if (!id) { id = crypto.randomUUID(); db.prepare('UPDATE users SET nx_id = ? WHERE id = ? AND nx_id IS NULL').run(id, u.id); id = db.prepare('SELECT nx_id FROM users WHERE id = ?').get(u.id).nx_id; }
      await pg.admin(`insert into auth.users (id, email, raw_user_meta_data, last_sign_in_at) values ($1, $2, $3, now())
                      on conflict (id) do update set last_sign_in_at = now()`,
      [id, `${u.username.toLowerCase()}@users.antiplex.local`, JSON.stringify({ username: u.username, display_name: u.username })]);
      // The workspace Owner is also the Owner of the social side.
      if (u.is_owner) await pg.admin(`update public.profiles set platform_role = 'owner', is_platform_admin = true where id = $1 and platform_role is distinct from 'owner'`, [id]);
      (nx.known ??= new Set()).add(id);
      return id;
    })().finally(() => pending.delete(u.id));
    pending.set(u.id, p);
    return p;
  };
  nx.uidFor = async (req) => {
    const u = req.user ?? (req.user = sessionUser(db, req));
    return u ? nx.ensure(u) : null;
  };
  nx.userByNx = (id) => db.prepare('SELECT * FROM users WHERE nx_id = ?').get(String(id));
  const needUid = async (req) => { const id = await nx.uidFor(req); if (!id) throw new HttpError(401, 'Sign in first'); return id; };

  // Removing an account removes its social data too (posts, messages stay as "deleted user").
  nx.deleteAccount = async (nxId) => {
    if (!nxId) return;
    rt.kick(nxId);
    const keys = (await pg.admin('select key from antiplex.objects where owner_id = $1 and (key like $2 or key like $3)', [nxId, 'social/%', 'vault/%'])).rows;
    for (const k of keys) await media.removeQuiet(k.key).catch(() => {});
    await pg.admin('delete from auth.users where id = $1', [nxId]);
    nx.known?.delete(nxId);
  };
  // Owner transfer: move the social Owner badge along.
  nx.syncOwner = async () => {
    const owner = db.prepare('SELECT * FROM users WHERE is_owner = 1').get();
    if (!owner) return;
    const id = await nx.ensure(owner);
    await pg.admin(`update public.profiles set platform_role = null, is_platform_admin = false where platform_role = 'owner' and id <> $1`, [id]);
    await pg.admin(`update public.profiles set platform_role = 'owner', is_platform_admin = true where id = $1`, [id]);
  };

  /* ---------------- session (supabase-js auth shape) ---------------- */
  nx.session = async (req) => {
    const u = req.user ?? (req.user = sessionUser(db, req));
    if (!u) return null;
    const id = await nx.ensure(u);
    const s = db.prepare('SELECT expires FROM sessions WHERE id = ?').get(u.sessionId);
    return {
      access_token: 'cookie', token_type: 'cookie', expires_at: Math.floor((s?.expires || Date.now() + 3600e3) / 1000),
      user: { id, aud: 'authenticated', role: 'authenticated', email: `${u.username.toLowerCase()}@users.antiplex.local`, user_metadata: { username: u.username }, app_metadata: { provider: 'antiplex', owner: !!u.is_owner, role: u.role_key }, created_at: new Date(u.created_at).toISOString() },
    };
  };

  // New regular account (web sign-up and apxc "Create an Account"). Admin → Sign-ups can close it.
  nx.createAccount = async (b, ip) => {
    if (!settings.get('antiplex.signup', true)) throw new HttpError(403, 'Sign-ups are closed on this server. Ask its owner for an account.');
    if (!db.prepare('SELECT COUNT(*) AS n FROM users').get().n) throw new HttpError(409, 'This server has no Owner yet. Finish setup first.');
    const username = str(b.username, 'Username', { min: 3, max: 32, pattern: USERNAME });
    const problem = passwordProblems(b.password, username); if (problem) throw new HttpError(400, problem);
    const exists = await pg.admin('select 1 from public.profiles where lower(username) = lower($1)', [username]);
    if (exists.rows.length) throw new HttpError(409, 'That username is taken');
    const role = db.prepare("SELECT * FROM roles WHERE key = 'user'").get();
    const def = settings.get('limits.default', { storage_mb: 1024, ram_mb: 512, cpu_pct: 50, browser_sessions: 1, terminal_sessions: 2 });
    const tools = settings.get('antiplex.signupWorkspace', false);
    const lim = { ...def, ...(tools ? {} : { browser_sessions: 0, terminal_sessions: 0 }) };
    const pw = await hashPassword(b.password);
    let id;
    try {
      id = tx(db, () => {
        const id2 = db.prepare('INSERT INTO users (username, pw_hash, role_id, created_at, last_login) VALUES (?, ?, ?, ?, ?)').run(username, pw, role.id, Date.now(), Date.now()).lastInsertRowid;
        db.prepare('INSERT INTO limits (user_id, storage_mb, ram_mb, cpu_pct, browser_sessions, terminal_sessions) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id2, lim.storage_mb, lim.ram_mb, lim.cpu_pct, lim.browser_sessions, lim.terminal_sessions);
        return id2;
      });
    } catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'That username is taken'); throw e; }
    const u = nx.getUser(id);
    ctx.workspaces.ensure(u);
    const nxId = await nx.ensure(u);
    const display = String(b.display_name || '').trim().slice(0, 64);
    if (display) await pg.admin('update public.profiles set display_name = $2 where id = $1', [nxId, display]);
    audit(db, u, 'auth.signup', `user:${id}`, b.via ? { via: b.via } : null, ip);
    return u;
  };

  return {
    nx,
    routes(router, api) {
      nx.getUser = api.getUser;
      router.get('/api/nx/session', async (req, res) => send(res, 200, {
        session: await nx.session(req), version: VERSION, signup: settings.get('antiplex.signup', true),
        // a brand-new server sends visitors to first-time setup (in the workspace app)
        setup: { initialized: !!ctx.init?.done, hasOwner: db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0 },
      }));

      // Open sign-up (Admin → Sign-ups can turn it off). New accounts are regular users; whether
      // they also get the workspace tools (browser, terminal) is its own setting.
      router.post('/api/nx/signup', async (req, res) => {
        api.guardInsecureAuth(req);
        rateLimit('signup:' + req.clientIp, 6);
        const b = await readJson(req);
        const u = await nx.createAccount(b, req.clientIp);
        const s = createSession(db, u, req);
        send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, s.token, s.expires) });
      });

      /* ---------- data API ---------- */
      router.post('/api/nx/rest', async (req, res) => {
        const uid = await nx.uidFor(req);
        const body = await readJson(req, 8 << 20);
        try {
          const out = await runRest(pg, uid, body);
          send(res, 200, jsonSafe({ data: out.data, count: out.count ?? null, status: out.status, error: null }));
        } catch (e) {
          const { status, body: err } = restErrorBody(e);
          send(res, 200, { data: null, count: null, status, error: err });
        }
      });

      // RPCs that also touch the account system run their database part first (which does the
      // permission checks and auditing) and then apply the account change.
      const accountHooks = {
        async delete_my_account(uid) {
          const u = nx.userByNx(uid);
          if (u?.is_owner) throw new HttpError(403, 'The Owner account can’t be deleted. Transfer ownership first.');
          if (u) { api.kickUser(u.id, 'Account deleted.'); db.prepare('DELETE FROM users WHERE id = ?').run(u.id); await ctx.workspaces.remove(u.id).catch(() => {}); }
          await nx.deleteAccount(uid);
        },
        async admin_delete_user(uid, args) {
          const t = nx.userByNx(args.p_user_id);
          if (t?.is_owner) throw new HttpError(403, 'The Owner account can’t be deleted.');
          if (t) { api.kickUser(t.id, 'Account deleted.'); db.prepare('DELETE FROM users WHERE id = ?').run(t.id); await ctx.workspaces.remove(t.id).catch(() => {}); }
          await nx.deleteAccount(args.p_user_id);
        },
        async admin_set_password(uid, args) {
          const t = nx.userByNx(args.p_user_id);
          if (!t) return;
          const problem = passwordProblems(args.p_password, t.username); if (problem) throw new HttpError(400, problem);
          db.prepare('UPDATE users SET pw_hash = ?, wrapped_key = NULL, failed_logins = 0, lock_until = NULL WHERE id = ?').run(await hashPassword(args.p_password), t.id);
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(t.id);
          rt.kick(args.p_user_id);
        },
        async set_user_ban(uid, args) {
          const t = nx.userByNx(args.p_user_id);
          if (t && args.p_banned) { db.prepare('DELETE FROM sessions WHERE user_id = ?').run(t.id); rt.kick(args.p_user_id); }
        },
      };
      router.post('/api/nx/rpc/:fn', async (req, res, { params }) => {
        const uid = await nx.uidFor(req);
        const body = await readJson(req, 4 << 20);
        try {
          const fn = params.fn;
          if (fn === 'admin_set_password') {
            const t = nx.userByNx(body.args?.p_user_id);
            const problem = t && passwordProblems(body.args?.p_password, t.username); if (problem) throw new HttpError(400, problem);
          }
          if (fn === 'admin_delete_user' && nx.userByNx(body.args?.p_user_id)?.is_owner) throw new HttpError(403, 'The Owner account can’t be deleted.');
          if (fn === 'delete_my_account' && uid && nx.userByNx(uid)?.is_owner) throw new HttpError(403, 'The Owner account can’t be deleted. Transfer ownership first.');
          let out;
          if (fn === 'admin_user_auth') {
            out = await runRpc(pg, uid, fn, body.args || {}, body);
            const t = nx.userByNx(body.args?.p_user_id);
            if (t) out.data = [{ last_sign_in_at: t.last_login ? new Date(t.last_login).toISOString() : null, sessions: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires > ?').get(t.id, Date.now()).n }];
          } else out = await runRpc(pg, uid, fn, body.args || {}, body);
          if (accountHooks[fn]) await accountHooks[fn](uid, body.args || {});
          send(res, 200, jsonSafe({ data: out.data, status: 200, error: null }));
        } catch (e) {
          const { status, body: err } = restErrorBody(e);
          send(res, 200, { data: null, status, error: err });
        }
      });

      /* ---------- files ---------- */
      router.put('/api/nx/files', async (req, res, { query }) => {
        const uid = await needUid(req);
        const key = cleanKey(query.get('key'));
        if (!key) throw new HttpError(400, 'Bad file name');
        const size = req.headers['content-length'] ? Number(req.headers['content-length']) : null;
        try {
          send(res, 200, await media.put(uid, key, req, { size, type: String(req.headers['x-file-type'] || '').slice(0, 100) || undefined }));
        } catch (e) { throw new HttpError(e.status || 500, e.status ? e.message : 'Upload failed: ' + e.message); }
      });
      router.post('/api/nx/files/delete', async (req, res) => {
        const uid = await needUid(req);
        const b = await readJson(req);
        const key = cleanKey(String(b.key || '').replace(/^\/?m\//, ''));
        if (!key) throw new HttpError(400, 'Bad file name');
        try { await media.remove(uid, key); } catch (e) { throw new HttpError(e.status || 500, e.message); }
        send(res, 200, { ok: true });
      });
      router.get('/api/nx/files/list', async (req, res, { query }) => {
        const uid = await needUid(req);
        const prefix = cleanKey(query.get('prefix'));
        if (!prefix) throw new HttpError(400, 'Bad folder');
        try { send(res, 200, jsonSafe(await media.list(uid, prefix))); } catch (e) { throw new HttpError(e.status || 500, e.message); }
      });
      router.post('/api/nx/files/folder', async (req, res) => {
        const uid = await needUid(req);
        const b = await readJson(req);
        const prefix = cleanKey(b.prefix);
        if (!prefix) throw new HttpError(400, 'Bad folder');
        try { await media.mkdir(uid, prefix); } catch (e) { throw new HttpError(e.status || 500, e.message); }
        send(res, 200, { ok: true });
      });
      router.post('/api/nx/files/move', async (req, res) => {
        const uid = await needUid(req);
        const b = await readJson(req);
        const from = cleanKey(b.from), to = cleanKey(b.to);
        if (!from || !to) throw new HttpError(400, 'Bad file name');
        try { send(res, 200, { moved: await media.move(uid, from, to) }); } catch (e) { throw new HttpError(e.status || 500, e.message); }
      });
      router.get('/api/nx/files/exists', async (req, res, { query }) => {
        await needUid(req);
        const key = cleanKey(query.get('key'));
        send(res, 200, { exists: !!(key && (await media.info(key))) });
      });
      // GET /m/<key>: the files themselves (the frontend forwards /m/ here)
      const serveFile = async (req, res, { params }) => {
        const uid = await nx.uidFor(req);
        const key = cleanKey(decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/^\/m\//, '')));
        if (!key) throw new HttpError(400, 'Bad file name');
        await media.serve(uid, key, req, res, { download: new URL(req.url, 'http://x').searchParams.has('download') });
      };
      router.add('GET', '/m/.+', serveFile);

      /* ---------- small helpers the chat app calls as "edge functions" ---------- */
      // Weather for the home screen: one server call (Open-Meteo), so the page doesn't have to.
      router.post('/api/nx/functions/weather', async (req, res) => {
        await needUid(req);
        const b = await readJson(req);
        let lat = Number(b.lat), lon = Number(b.lon), place = null;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          // first visit: a rough place from the visitor's IP (only for public addresses)
          const ip = String(req.clientIp || '').replace(/^::ffff:/, '');
          if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fe80|fc|fd)/i.test(ip)) throw new HttpError(400, 'Location needed');
          const g = await fetch('https://ipwho.is/' + encodeURIComponent(ip), { signal: AbortSignal.timeout(6000) }).then((r) => r.json()).catch(() => null);
          if (!g || g.success === false) throw new HttpError(400, 'Location needed');
          lat = +g.latitude; lon = +g.longitude; place = { lat, lon, name: g.city || g.region || g.country, cc: g.country_code };
        }
        const F = b.units === 'imperial' || b.units === 'f' || b.units === 'F';
        const q = new URLSearchParams({
          latitude: lat.toFixed(4), longitude: lon.toFixed(4), timezone: 'auto', forecast_days: '7',
          current: 'temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,uv_index,precipitation,is_day',
          minutely_15: 'precipitation', hourly: 'temperature_2m,weather_code,precipitation_probability,is_day',
          daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset,uv_index_max,wind_speed_10m_max',
          temperature_unit: F ? 'fahrenheit' : 'celsius', wind_speed_unit: F ? 'mph' : 'kmh', precipitation_unit: F ? 'inch' : 'mm',
        });
        const [main, air] = await Promise.all([
          fetch('https://api.open-meteo.com/v1/forecast?' + q, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=us_aqi,european_aqi,pm2_5,pm10,ozone&timezone=auto`, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (!main) throw new HttpError(502, 'Weather is unavailable right now');
        send(res, 200, { main, sources: [], air: air?.current || null, ...(place ? { place } : {}) });
      });

      /* ---------- Admin → Storage (NextDimension) and sign-ups ---------- */
      const ndPublic = (c) => c && { base: c.base, service: c.service, serviceName: c.serviceName || null, folder: c.folder, enabled: !!c.enabled, keyHint: c.key ? c.key.slice(0, 15) + '…' : null, linkedAt: c.linkedAt || null };
      router.get('/api/admin/antiplex', async (req, res) => {
        api.needPerm(req, 'policy.manage');
        send(res, 200, jsonSafe({
          signup: settings.get('antiplex.signup', true), signupWorkspace: settings.get('antiplex.signupWorkspace', false),
          maxUploadMb: settings.get('storage.maxUploadMb', 500), nd: ndPublic(settings.get('storage.nd', null)),
          usage: await media.usage(), migrate: nx.migrateState || null,
        }));
      });
      router.put('/api/admin/antiplex', async (req, res) => {
        const actor = api.needPerm(req, 'policy.manage');
        const b = await readJson(req);
        if (b.signup !== undefined) settings.set('antiplex.signup', !!b.signup);
        if (b.signupWorkspace !== undefined) settings.set('antiplex.signupWorkspace', !!b.signupWorkspace);
        if (b.maxUploadMb !== undefined) settings.set('storage.maxUploadMb', Math.max(1, Math.min(10240, Number(b.maxUploadMb) | 0)));
        audit(db, actor, 'admin.antiplex_settings', null, b, req.clientIp);
        send(res, 200, { ok: true });
      });
      const ndInput = (b, keep) => {
        const base = String(b.base || keep?.base || 'https://nextdimension.top').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/[^\s/]+/i.test(base)) throw new HttpError(400, 'Enter the NextDimension address, like https://nextdimension.top');
        const key = String(b.key || '').trim() || keep?.key;
        if (!/^nd_[a-z0-9]{12}_[A-Za-z0-9]{40}$/.test(key || '')) throw new HttpError(400, 'Paste a NextDimension API key (it starts with nd_).');
        const folder = String(b.folder ?? keep?.folder ?? 'antiplex').trim().replace(/^\/+|\/+$/g, '');
        if (folder && !/^[A-Za-z0-9._ -]+(\/[A-Za-z0-9._ -]+)*$/.test(folder)) throw new HttpError(400, 'The folder name has characters that aren’t allowed.');
        return { base, key, folder, service: String(b.service || keep?.service || '') };
      };
      router.post('/api/admin/antiplex/nd/services', async (req, res) => {
        api.needPerm(req, 'policy.manage');
        const c = ndInput(await readJson(req), settings.get('storage.nd', null));
        try {
          const list = await media.ndServices(c);
          const arr = Array.isArray(list) ? list : list.services || [];
          send(res, 200, { services: arr.map((s) => ({ id: s.id, name: s.name || s.label || s.id, provider: s.provider || s.kind || null, used: s.used ?? null, size: s.size ?? s.capacity ?? null })) });
        } catch (e) { throw new HttpError(400, 'NextDimension refused the key: ' + e.message); }
      });
      router.put('/api/admin/antiplex/nd', async (req, res) => {
        const actor = api.needPerm(req, 'policy.manage');
        const b = await readJson(req);
        const cur = settings.get('storage.nd', null);
        if (b.enabled === false && !b.key) { if (cur) settings.set('storage.nd', { ...cur, enabled: false }); audit(db, actor, 'admin.storage_nd_off', null, null, req.clientIp); return send(res, 200, { nd: ndPublic(settings.get('storage.nd', null)) }); }
        if (b.remove) { settings.delete('storage.nd'); audit(db, actor, 'admin.storage_nd_removed', null, null, req.clientIp); return send(res, 200, { nd: null }); }
        const c = ndInput(b, cur);
        if (!c.service) throw new HttpError(400, 'Pick the storage service to keep Antiplex files in.');
        let info;
        try { info = await media.testNd(c); } catch (e) { throw new HttpError(400, 'The storage check failed: ' + e.message); }
        const saved = { ...c, enabled: true, serviceName: info.service, linkedAt: new Date().toISOString() };
        settings.set('storage.nd', saved);
        audit(db, actor, 'admin.storage_nd_linked', null, { base: c.base, service: c.service, folder: c.folder }, req.clientIp);
        send(res, 200, { nd: ndPublic(saved) });
      });
      router.post('/api/admin/antiplex/nd/migrate', async (req, res) => {
        const actor = api.needPerm(req, 'policy.manage');
        if (nx.migrateState?.running) throw new HttpError(409, 'Already moving files');
        if (!media.nd()) throw new HttpError(400, 'Link NextDimension first.');
        nx.migrateState = { running: true, done: 0, failed: 0, total: 0, started: Date.now() };
        audit(db, actor, 'admin.storage_nd_migrate', null, null, req.clientIp);
        media.migrateToNd((p) => Object.assign(nx.migrateState, p))
          .then((r) => Object.assign(nx.migrateState, r, { running: false, finished: Date.now() }))
          .catch((e) => Object.assign(nx.migrateState, { running: false, error: e.message }));
        send(res, 202, nx.migrateState);
      });
    },

    // WebSocket upgrade for /ws/nx
    wss: new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 }),
    async upgrade(req, socket, head) {
      const uid = await nx.uidFor(req).catch(() => null);
      if (!uid) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => rt.attach(ws, uid));
    },
  };
}
