// Indognito frontend server: serves the web UI and the browser-engine files, and reverse-proxies
// /api, /ws and /wisp to the backend (which listens on loopback by default).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { loadConfig, APP_ROOT, VERSION } from '../lib/config.js';

const cfg = loadConfig();
const WEB = path.join(APP_ROOT, 'web');
const NM = path.join(APP_ROOT, 'server', 'node_modules');

// URL prefix -> directory. Only these trees are served.
// The workspace tools (browser, terminal, files, workspace admin) live under /workspace/; their
// engine files are mounted there too, since the workspace app loads them relative to itself.
const MOUNTS = [
  ['/workspace/vendor/scramjet/', path.join(NM, '@mercuryworkshop/scramjet/dist')],
  ['/workspace/vendor/controller/', path.join(NM, '@mercuryworkshop/scramjet-controller/dist')],
  ['/workspace/vendor/epoxy/', path.join(NM, '@mercuryworkshop/epoxy-transport/dist')],
  ['/workspace/vendor/libcurl/', path.join(NM, '@mercuryworkshop/libcurl-transport/dist')],
  ['/workspace/vendor/xterm/', path.join(NM, '@xterm/xterm')],
  ['/workspace/vendor/xterm-fit/', path.join(NM, '@xterm/addon-fit')],
  ['/workspace/vendor/webauthn/', path.join(NM, '@simplewebauthn/browser/dist/bundle')],
  ['/workspace/fonts/bricolage/', path.join(NM, '@fontsource/bricolage-grotesque/files')],
  ['/workspace/fonts/inter/', path.join(NM, '@fontsource-variable/inter/files')],
  ['/workspace/fonts/mono/', path.join(NM, '@fontsource-variable/jetbrains-mono/files')],
  ['/vendor/scramjet/', path.join(NM, '@mercuryworkshop/scramjet/dist')],
  ['/vendor/controller/', path.join(NM, '@mercuryworkshop/scramjet-controller/dist')],
  ['/vendor/epoxy/', path.join(NM, '@mercuryworkshop/epoxy-transport/dist')],
  ['/vendor/libcurl/', path.join(NM, '@mercuryworkshop/libcurl-transport/dist')],
  ['/vendor/xterm/', path.join(NM, '@xterm/xterm')],
  ['/vendor/xterm-fit/', path.join(NM, '@xterm/addon-fit')],
  ['/vendor/webauthn/', path.join(NM, '@simplewebauthn/browser/dist/bundle')],
  ['/fonts/bricolage/', path.join(NM, '@fontsource/bricolage-grotesque/files')],
  ['/fonts/inter/', path.join(NM, '@fontsource-variable/inter/files')],
  ['/fonts/mono/', path.join(NM, '@fontsource-variable/jetbrains-mono/files')],
  ['/', WEB],
];

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'", // unsafe-eval: Scramjet's controller compiles its URL codec at runtime
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:", "font-src 'self' data:",
  // weather + place search on the home screen talk to these public services directly
  "connect-src 'self' data: blob: ws: wss: https://*.open-meteo.com https://api.met.no https://api.weather.gov https://wttr.in https://get.geojs.io https://ipwho.is", "worker-src 'self' blob:",
  "frame-src 'self' blob:", "media-src 'self' blob: mediastream:", "object-src 'none'", "base-uri 'self'", "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

const tlsOn = cfg.tls?.mode === 'files' && cfg.tls.cert && cfg.tls.key;

function baseHeaders(req) {
  const h = {
    'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'SAMEORIGIN',
    // camera + microphone: calls and snaps; display-capture: screen sharing in calls
    'permissions-policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=(self), interest-cohort=()',
    'x-antiplex': `v${VERSION}`, // identifies this service openly to network security products
  };
  if (tlsOn || req.headers['x-forwarded-proto'] === 'https') h['strict-transport-security'] = 'max-age=31536000';
  return h;
}

function serveStatic(req, res, pathname) {
  for (const [prefix, dir] of MOUNTS) {
    if (!pathname.startsWith(prefix)) continue;
    let rel = pathname.slice(prefix.length);
    if (prefix === '/' && (rel === '' || rel.endsWith('/'))) rel += 'index.html';
    const file = path.resolve(dir, rel);
    if (file !== dir && !file.startsWith(dir + path.sep)) return false;
    let st; try { st = fs.statSync(file); } catch { return false; }
    if (!st.isFile()) return false;
    const ext = path.extname(file);
    const headers = { ...baseHeaders(req), 'content-type': TYPES[ext] || 'application/octet-stream', 'content-length': st.size };
    if (ext === '.html') headers['content-security-policy'] = CSP;
    headers['cache-control'] = prefix === '/' ? 'no-cache' : 'public, max-age=86400';
    if (rel === 'workspace/sw.js') { headers['service-worker-allowed'] = '/workspace/'; headers['cache-control'] = 'no-cache'; }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end(), true;
    fs.createReadStream(file).pipe(res);
    return true;
  }
  return false;
}

function forwardHeaders(req) {
  const h = { ...req.headers };
  h['x-gnito-proxy'] = cfg.internalSecret;
  h['x-gnito-client-ip'] = cfg.trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress;
  h['x-forwarded-proto'] = tlsOn ? 'https' : (req.headers['x-forwarded-proto'] || 'http');
  h['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host;
  return h;
}

function proxyHttp(req, res) {
  const up = http.request({ host: '127.0.0.1', port: cfg.ports.backend, method: req.method, path: req.url, headers: forwardHeaders(req) }, (r) => {
    res.writeHead(r.statusCode, { ...r.headers, ...baseHeaders(req) });
    r.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'The Antiplex backend is not responding. Run "antiplex status" on the host.' }));
  });
  req.pipe(up);
}

function proxyUpgrade(req, socket, head) {
  const up = net.connect(cfg.ports.backend, '127.0.0.1', () => {
    const h = forwardHeaders(req);
    let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(h)) for (const vv of [].concat(v)) raw += `${k}: ${vv}\r\n`;
    up.write(raw + '\r\n'); if (head?.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  const end = () => { up.destroy(); socket.destroy(); };
  up.on('error', end); socket.on('error', end); up.on('close', end); socket.on('close', end);
}

const wellKnown = JSON.stringify({
  service: 'Antiplex', version: VERSION, kind: 'self-hosted browser workspace',
  description: 'Remote browser isolation and workspace platform. Traffic is not disguised; see docs/NETWORK.md.',
  relay: { path: '/wisp/', protocol: 'Wisp over WebSocket' },
}, null, 2);

// The app's internal view modules (everything behind the sign-in) are served only to a request that
// carries a session cookie, so an unauthenticated visitor viewing the sign-in page cannot download
// the source of the admin, browser, terminal, files or settings code and learn what's behind it.
// The sign-in/setup code (onboarding, init, core, crypto, security, app) stays public so the page
// can render.
const PROTECTED_MODULE = /^\/workspace\/js\/views\/(home|browser|terminal|files|admin|settings|shell)\.js$/;
const hasSession = (req) => /(?:^|;\s*)gnito_sid=[^;]/.test(req.headers.cookie || '');

const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  // the workspace app calls its API relative to /workspace/
  if (/^\/workspace\/(api|m)\//.test(url.pathname)) { req.url = req.url.slice('/workspace'.length); p = p.slice('/workspace'.length); }
  if (p.startsWith('/api/') || p.startsWith('/m/')) return proxyHttp(req, res);
  if (p === '/.well-known/indognito.json') { res.writeHead(200, { ...baseHeaders(req), 'content-type': 'application/json' }); return res.end(wellKnown); }
  if (p === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /\n'); }
  if (PROTECTED_MODULE.test(p) && !hasSession(req)) {
    res.writeHead(404, { ...baseHeaders(req), 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (p === '/workspace') { res.writeHead(301, { location: 'workspace/' }); return res.end(); }
    if (serveStatic(req, res, p)) return;
    // SPA fallback for app routes (never for asset-looking paths)
    if (!path.extname(p) && serveStatic(req, res, p.startsWith('/workspace/') ? '/workspace/' : '/')) return;
  }
  res.writeHead(404, { ...baseHeaders(req), 'content-type': 'text/plain' });
  res.end('Not found');
};

const server = tlsOn
  ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key), minVersion: 'TLSv1.2' }, handler)
  : http.createServer(handler);
server.on('upgrade', (req, socket, head) => {
  let p = new URL(req.url, 'http://x').pathname;
  if (/^\/workspace\/(wisp|ws)\//.test(p)) { req.url = req.url.slice('/workspace'.length); p = p.slice('/workspace'.length); }
  if (p.startsWith('/wisp/') || p.startsWith('/ws/')) return proxyUpgrade(req, socket, head);
  socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
});
// Bind "::" as dual-stack (ipv6Only:false) so BOTH IPv4 and IPv6 work — important on Windows,
// where `localhost` resolves to ::1 first, so an IPv4-only bind (127.0.0.1) refuses the connection.
// If IPv6 is disabled in the kernel (common on minimal/VM Linux images), binding "::" fails; we then
// fall back to IPv4 "0.0.0.0" instead of crash-looping and never answering.
const fHost = cfg.bind.frontend;
const port = cfg.ports.frontend;
const wantsDual = fHost === '::' || fHost === '0.0.0.0';
let triedIPv4Fallback = false;
const logListening = (host) => console.log(`[gnito] frontend v${VERSION} on ${tlsOn ? 'https' : 'http'}://${host === '::' ? 'localhost' : host}:${port} → backend 127.0.0.1:${cfg.ports.backend}`);
function listen(host) {
  server.listen(host === '::' ? { port, host: '::', ipv6Only: false } : { port, host }, () => logListening(host));
}
server.on('error', (e) => {
  if (wantsDual && !triedIPv4Fallback && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'EPROTONOSUPPORT'].includes(e.code)) {
    triedIPv4Fallback = true;
    console.error(`[gnito] frontend: could not bind IPv6 dual-stack :: (${e.code}); falling back to 0.0.0.0`);
    try { server.close(); } catch { /* not listening */ }
    return listen('0.0.0.0');
  }
  console.error('[gnito] frontend error:', e.message);
  process.exit(1);
});
listen(wantsDual ? '::' : fHost);
// Shut down cleanly on a real stop signal (the supervisor sends SIGTERM); ignore stray console
// control events (SIGINT/SIGHUP/SIGBREAK) so a Windows background service isn't killed spuriously.
process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); });
for (const sig of ['SIGINT', 'SIGHUP', 'SIGBREAK']) { try { process.on(sig, () => {}); } catch { /* not supported */ } }
