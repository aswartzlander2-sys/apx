// apx: the terminal door into Antiplex. Listens on TCP 515 and 915 (configurable) for apxc, the
// client. apxc only connects, signs in and relays keys/screen; the whole app runs here.
// Everyone with an account can sign in (admins too); the terminal app has no admin features.
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import os from 'node:os';
import { VERSION } from '../../lib/config.js';
import { verifyPassword, dummyVerify, verifyTotp } from '../auth.js';
import { audit } from '../db.js';
import { hostKey, SecureConn, T_JSON, T_DATA, T_SIZE } from './proto.js';
import { Term, Closed, C } from './tui.js';
import { ApxApp } from './app.js';

const REJECTED = 'The information entered was rejected by the apx server';

export function startApx(ctx) {
  const { cfg, db, settings } = ctx;
  const conf = { enabled: true, ports: [515, 915], bind: '::', maxSessions: 200, ...(cfg.apx || {}) };
  if (process.env.APX_PORTS) conf.ports = process.env.APX_PORTS.split(',').map(Number).filter(Boolean);
  if (!conf.enabled) return null;
  const host = hostKey(cfg.dataDir);
  const sessions = new Set();
  const tries = new Map(); // ip -> { n, at }
  setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (now - v.at > 15 * 60_000) tries.delete(k); }, 60_000).unref();

  const isAdmin = async (u) => {
    if (u.is_owner || (u.role_key && u.role_key !== 'user')) return true;
    const nxId = await ctx.nx.ensure(u);
    const r = await ctx.nx.pg.admin('select platform_role, is_platform_admin from public.profiles where id = $1', [nxId]);
    return !!(r.rows[0]?.platform_role || r.rows[0]?.is_platform_admin);
  };
  const getUser = (username) => {
    const u = db.prepare('SELECT u.*, r.key AS role_key, r.rank FROM users u JOIN roles r ON r.id = u.role_id WHERE u.username = ?').get(String(username || '').slice(0, 64));
    return u || null;
  };

  function handle(sock, port) {
    const ip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    if (sessions.size >= conf.maxSessions) { sock.end(); return; }
    let state = 'hello', user = null, term = null, size = { cols: 80, rows: 24 }, pendingTotp = null;
    const sess = { sock };
    sessions.add(sess);
    const conn = new SecureConn(sock, host, {
      onFrame: (type, payload) => {
        if (type === T_SIZE && payload.length >= 4) { size = { cols: payload.readUInt16BE(0), rows: payload.readUInt16BE(2) }; term?.resize(size.cols, size.rows); return; }
        if (type === T_DATA) { if (state === 'app') term?.feed(payload); return; }
        if (type !== T_JSON) return;
        let m; try { m = JSON.parse(payload.toString('utf8')); } catch { return; }
        onJson(m).catch((e) => { console.error('[apx]', e); conn.json({ op: 'auth', ok: false, message: REJECTED }); });
      },
      onClose: () => { sessions.delete(sess); term?.close(); },
    });

    async function onJson(m) {
      if (m.op === 'hello' && state === 'hello') {
        if (m.cols) size = { cols: +m.cols || 80, rows: +m.rows || 24 };
        state = 'auth';
        return conn.json({ op: 'hello', server: 'apx', version: VERSION, name: cfg.hostname || os.hostname(), signup: settings.get('antiplex.signup', true), fingerprint: host.fingerprint });
      }
      if (state !== 'auth') return;
      const t = tries.get(ip) || { n: 0, at: Date.now() };
      if (t.n >= 10) return conn.json({ op: 'auth', ok: false, message: 'Too many attempts. Wait a few minutes and try again.' });

      if (m.op === 'signup') {
        try {
          const u = await ctx.nx.createAccount({ username: m.username, password: m.password, display_name: m.display_name, via: 'apxc' }, ip);
          return start(getUser(u.username), 'signup');
        } catch (e) { return conn.json({ op: 'auth', ok: false, message: e.status && e.status < 500 ? e.message : 'The account could not be created.', signup: true }); }
      }
      if (m.op === 'login') {
        const u = getUser(m.username);
        const good = u ? await verifyPassword(String(m.password || ''), u.pw_hash) : (await dummyVerify(String(m.password || '')), false);
        if (!good) { tries.set(ip, { n: t.n + 1, at: Date.now() }); if (u) { db.prepare('UPDATE users SET failed_logins = failed_logins + 1 WHERE id = ?').run(u.id); audit(db, null, 'apx.login_failed', `user:${u.id}`, null, ip); } return conn.json({ op: 'auth', ok: false, message: REJECTED }); }
        if (u.status !== 'active' || u.locked || (u.lock_until && u.lock_until > Date.now())) {
          audit(db, u, 'apx.login_refused', `user:${u.id}`, { reason: 'inactive' }, ip);
          return conn.json({ op: 'auth', ok: false, message: REJECTED });
        }
        if (u.totp_enabled) { pendingTotp = u; return conn.json({ op: 'totp' }); }
        return start(u, 'password');
      }
      if (m.op === 'totp' && pendingTotp) {
        const u = pendingTotp; pendingTotp = null;
        if (!verifyTotp(u.totp_secret, m.code)) { tries.set(ip, { n: t.n + 1, at: Date.now() }); return conn.json({ op: 'auth', ok: false, message: REJECTED }); }
        return start(u, 'password+totp');
      }
    }

    async function start(u, method) {
      user = u; state = 'app';
      tries.delete(ip);
      db.prepare('UPDATE users SET failed_logins = 0, last_login = ? WHERE id = ?').run(Date.now(), u.id);
      audit(db, u, 'apx.login', `user:${u.id}`, { method, port }, ip);
      const uid = await ctx.nx.ensure(u);
      conn.json({ op: 'auth', ok: true, username: u.username });
      term = new Term((s) => conn.data(s), size);
      const app = new ApxApp({ term, pg: ctx.nx.pg, rt: ctx.nx.rt, uid, user: u });
      try { await app.run(); }
      catch (e) { if (!(e instanceof Closed)) { console.error('[apx] session', e); term.write(`\n  ${C.red}✘${C.reset} Something went wrong on the server.\n`); } }
      if (!conn.closed) {
        term.write(C.show + '\x1b[2J\x1b[H');
        conn.json({ op: 'bye', message: 'Signed out.' });
        setTimeout(() => conn.close(), 200);
      }
    }
  }

  // The same encrypted apx session can also travel inside a WebSocket (wss://host/apx), so apxc
  // works through web proxies (vpsd, Caddy, Aegis, Cloudflare…) that only pass web traffic.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 << 20 });
  const webFor = (port) => {
    const web = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('This is an apx server (Antiplex). Connect with apxc.\n');
    });
    web.on('upgrade', (req, socket, head) => {
      if (!/^\/apx\/?(\?.*)?$/.test(req.url || '')) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        // a stream-like wrapper so the same SecureConn runs over WebSocket messages
        const stream = new EventEmitter();
        stream.remoteAddress = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        stream.write = (b) => { try { ws.send(b, { binary: true }); } catch { /* closed */ } return true; };
        stream.end = () => { try { ws.close(); } catch { /* closed */ } };
        stream.destroy = () => { try { ws.terminate(); } catch { /* closed */ } };
        ws.on('message', (d) => stream.emit('data', Buffer.isBuffer(d) ? d : Buffer.from(d)));
        ws.on('close', () => stream.emit('close'));
        ws.on('error', () => stream.emit('error'));
        handle(stream, port);
      });
    });
    return web;
  };
  // https / wss on the same ports, with the web app's certificate (your own, or the self-signed one)
  const secure = new Map();
  const secureFor = (port) => {
    if (secure.has(port)) return secure.get(port);
    let files = null;
    try {
      files = cfg.tls?.mode === 'files' && cfg.tls.cert
        ? { cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) }
        : { cert: fs.readFileSync(path.join(cfg.dataDir, 'tls-auto-cert.pem')), key: fs.readFileSync(path.join(cfg.dataDir, 'tls-auto-key.pem')) };
    } catch { return null; }   // no certificate yet: try again on the next connection
    const web = webFor(port);
    const srv = https.createServer({ ...files, minVersion: 'TLSv1.2' }, (req, res) => web.emit('request', req, res));
    srv.on('upgrade', (req, socket, head) => web.emit('upgrade', req, socket, head));
    srv.on('tlsClientError', () => {});
    secure.set(port, srv);
    return srv;
  };
  const servers = [];
  for (const port of conf.ports) {
    const web = webFor(port);
    // one port, two languages: native apx ("APX1…") or web (HTTP / WebSocket)
    const srv = net.createServer((s) => {
      s.once('data', (first) => {
        s.pause();
        s.unshift(first);
        if (first.subarray(0, 4).toString('latin1') === 'APX1') { handle(s, port); s.resume(); return; }
        // https / wss, or plain http (a browser gets "This is an apx server…")
        (first[0] === 0x16 && secureFor(port) ? secureFor(port) : web).emit('connection', s);
        process.nextTick(() => s.resume());
      });
      s.on('error', () => {});
    });
    srv.on('error', (e) => console.error(`[apx] can't listen on port ${port}: ${e.code === 'EACCES' ? 'permission denied (run "apx start" so it can allow ports below 1024 with sudo)' : e.message}`));
    srv.listen({ port, host: conf.bind, ipv6Only: false }, () => console.log(`[apx] terminal door open on port ${port} (host key ${host.fingerprint})`));
    servers.push(srv);
  }
  ctx.apx = { fingerprint: host.fingerprint, ports: conf.ports, sessions };
  return { close: () => { servers.forEach((s) => s.close()); for (const s of sessions) s.sock.destroy(); } };
}
