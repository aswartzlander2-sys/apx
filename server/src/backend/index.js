// Antiplex backend: accounts, the chat + social database API, realtime, files, and the apx
// terminal door. Listens on the backend port (loopback by default); the frontend server proxies
// /api, /ws and /m to it.
import http from 'node:http';
import { loadConfig, VERSION } from '../lib/config.js';
import { Router, HttpError, send } from '../lib/http.js';
import { openDb, Settings, seedRoles } from './db.js';
import { registerAccountRoutes } from './accounts.js';
import { setupAntiplex } from './nx/index.js';
import { startApx } from './apx/index.js';

const cfg = loadConfig();
const db = openDb(cfg.dataDir);
seedRoles(db);
const settings = new Settings(db);
const ctx = { cfg, db, settings };

const router = new Router();
const antiplex = setupAntiplex(ctx);
const accounts = registerAccountRoutes(router, ctx);
antiplex.routes(router, accounts);
const apx = startApx(ctx); // the terminal door for apxc (ports 515 + 915)

function decorate(req) {
  const trusted = req.headers['x-gnito-proxy'] === cfg.internalSecret;
  req.viaFrontend = trusted;
  req.clientIp = (trusted && req.headers['x-gnito-client-ip']) || req.socket.remoteAddress;
  req.isHttps = trusted && req.headers['x-forwarded-proto'] === 'https';
  req.publicHost = (trusted && req.headers['x-forwarded-host']) || req.headers.host;
}

const server = http.createServer(async (req, res) => {
  decorate(req);
  const url = new URL(req.url, 'http://x');
  res.setHeader('x-content-type-options', 'nosniff');
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD' && url.pathname.startsWith('/api/')) {
      // CSRF: require our custom header (cannot be sent cross-site without CORS) and a same-host Origin.
      if (req.headers['x-gnito'] !== '1') throw new HttpError(403, 'Missing request header');
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.publicHost && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site request refused');
    }
    const m = router.match(req.method === 'HEAD' ? 'GET' : req.method, url.pathname);
    if (!m) throw new HttpError(404, 'Not found');
    for (const h of m.handlers) await h(req, res, { params: m.params, query: url.searchParams });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    send(res, status, { error: status === 500 ? 'Internal error' : e.message, ...(e.extra || {}) });
  }
});

server.on('upgrade', (req, socket, head) => {
  decorate(req);
  const url = new URL(req.url, 'http://x');
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.publicHost && new URL(origin).host !== req.headers.host) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  if (url.pathname === '/ws/nx') return antiplex.upgrade(req, socket, head);
  socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});

server.listen(cfg.ports.backend, cfg.bind.backend, () => {
  console.log(`[antiplex] backend v${VERSION} listening on http://${cfg.bind.backend}:${cfg.ports.backend}`);
});

process.on('SIGTERM', () => {
  apx?.close();
  ctx.nx?.pg.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
});
// Ignore stray console control events so a Windows background service isn't killed spuriously.
for (const sig of ['SIGINT', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => {}); } catch { /* not supported */ } }
