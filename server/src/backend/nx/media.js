// Antiplex file storage. Files are addressed by key ("attachments/dm/<id>/<name>", "social/<uid>/post/…")
// and live either on this server's disk or in a NextDimension storage service the Owner linked in
// Admin → Storage. Every read and write is checked by the database (ax_can_read / ax_can_write) as
// the signed-in user, so DM files stay with DM members, private posts with followers, snaps with
// their recipient, and so on.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const KEY = /^[A-Za-z0-9][A-Za-z0-9._\-/ ()=+~,@%]*$/;
export function cleanKey(k) {
  k = String(k || '').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  if (!k || k.length > 600 || !KEY.test(k) || k.split('/').some((s) => s === '..' || s === '.' || s === '')) return null;
  return k;
}

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
  heic: 'image/heic', bmp: 'image/bmp', ico: 'image/x-icon', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', opus: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', json: 'application/json', zip: 'application/zip',
  woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf',
};
export const mimeOf = (k) => MIME[(String(k).split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
// Types that are safe to show inline on our own origin; everything else downloads.
const INLINE = /^(image\/(jpeg|png|gif|webp|avif|bmp|x-icon|heic)|video\/|audio\/|application\/pdf|text\/plain|font\/)/;

/* ---------------- backends ---------------- */
class LocalStore {
  constructor(dir) { this.dir = dir; fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  file(key) { return path.join(this.dir, ...key.split('/')); }
  async put(key, stream) {
    const f = this.file(key); fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.part-' + process.pid + Date.now();
    await pipeline(stream, fs.createWriteStream(tmp, { mode: 0o600 }));
    fs.renameSync(tmp, f);
    return fs.statSync(f).size;
  }
  async get(key, range) {
    const f = this.file(key);
    let st; try { st = fs.statSync(f); } catch { return null; }
    if (!st.isFile()) return null;
    const r = range && rangeOf(range, st.size);
    return { size: st.size, range: r, stream: fs.createReadStream(f, r ? { start: r.start, end: r.end } : {}) };
  }
  async del(key) { try { fs.rmSync(this.file(key)); } catch { /* gone */ } }
}

// NextDimension: https://nextdimension.top/docs/api — Authorization: Bearer nd_<id>_<secret>
class NdStore {
  constructor(cfg) {
    this.base = String(cfg.base || 'https://nextdimension.top').replace(/\/+$/, '');
    this.key = cfg.key; this.service = cfg.service; this.folder = String(cfg.folder || 'antiplex').replace(/^\/+|\/+$/g, '');
  }
  url(p, query = {}) {
    const u = new URL(this.base + '/api/v1' + p);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return u;
  }
  headers(extra = {}) { return { authorization: 'Bearer ' + this.key, 'user-agent': 'Antiplex', ...extra }; }
  full(key) { return [this.folder, key].filter(Boolean).join('/'); }
  async call(p, { method = 'GET', query, body, headers, timeout = 30000 } = {}) {
    const r = await fetch(this.url(p, query), { method, headers: this.headers(headers), body, duplex: body ? 'half' : undefined, signal: AbortSignal.timeout(timeout) });
    if (!r.ok) {
      let msg = `NextDimension answered ${r.status}`;
      try { const j = await r.json(); if (j.error) msg = j.error; } catch { /* not json */ }
      const e = new Error(msg); e.status = r.status; throw e;
    }
    return r;
  }
  async services() { return (await this.call('/services')).json(); }
  async put(key, stream, size) {
    // the small-file route takes up to 90 MB in one request; bigger files use the chunked uploads API
    if (size != null && size <= 90 * 1024 * 1024) {
      await this.call(`/files/${encodeURIComponent(this.service)}/content`, { method: 'PUT', query: { path: this.full(key) }, body: Readable.toWeb(stream), headers: { 'content-length': String(size), 'content-type': 'application/octet-stream' }, timeout: 15 * 60000 });
      return size;
    }
    const buf = [];
    for await (const c of stream) buf.push(c);
    const all = Buffer.concat(buf);
    const start = await (await this.call('/uploads', { method: 'POST', body: JSON.stringify({ service: this.service, path: this.full(key), size: all.length }), headers: { 'content-type': 'application/json' } })).json();
    const id = start.id || start.upload || start.uploadId;
    const step = 16 * 1024 * 1024;
    for (let off = 0; off < all.length; off += step) {
      await this.call(`/uploads/${encodeURIComponent(id)}`, { method: 'PUT', query: { offset: String(off) }, body: all.subarray(off, off + step), headers: { 'content-type': 'application/octet-stream' }, timeout: 10 * 60000 });
    }
    await this.call(`/uploads/${encodeURIComponent(id)}/complete`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    return all.length;
  }
  async get(key, range) {
    const headers = this.headers(range ? { range } : {});
    const r = await fetch(this.url(`/files/${encodeURIComponent(this.service)}/download`, { path: this.full(key), inline: '1' }), { headers, signal: AbortSignal.timeout(60000) });
    if (r.status === 404) return null;
    if (!r.ok && r.status !== 206) { const e = new Error(`NextDimension answered ${r.status}`); e.status = r.status; throw e; }
    const total = Number((r.headers.get('content-range') || '').split('/')[1]) || Number(r.headers.get('content-length')) || 0;
    const cr = /bytes (\d+)-(\d+)\/(\d+)/.exec(r.headers.get('content-range') || '');
    return { size: total, range: cr ? { start: +cr[1], end: +cr[2] } : null, stream: Readable.fromWeb(r.body) };
  }
  async del(key) { try { await this.call(`/files/${encodeURIComponent(this.service)}`, { method: 'DELETE', query: { path: this.full(key), forever: '1' } }); } catch (e) { if (e.status !== 404) throw e; } }
  async test() {
    const list = await this.services();
    const svc = (Array.isArray(list) ? list : list.services || []).find((s) => s.id === this.service);
    if (!svc) throw new Error('That storage service was not found for this API key.');
    const probe = `.antiplex-check-${Date.now()}.txt`;
    const body = Buffer.from('antiplex storage check');
    await this.put(probe, Readable.from([body]), body.length);
    const got = await this.get(probe);
    let n = 0; if (got) for await (const c of got.stream) n += c.length;
    await this.del(probe);
    if (n !== body.length) throw new Error('A test file could not be read back.');
    return { service: svc.name || svc.id };
  }
}

function rangeOf(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(h || ''));
  if (!m || size === 0) return null;
  let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
  let end = m[1] === '' || m[2] === '' ? size - 1 : Number(m[2]);
  if (!(start >= 0) || start >= size) return null;
  end = Math.min(end, size - 1);
  return start <= end ? { start, end } : null;
}

/* ---------------- the service ---------------- */
export class Media {
  constructor({ cfg, pg, settings }) {
    this.pg = pg; this.settings = settings;
    this.local = new LocalStore(path.join(cfg.dataDir, 'media'));
  }

  ndConfig() { return this.settings.get('storage.nd', null); }
  nd() { const c = this.ndConfig(); return c && c.enabled && c.key && c.service ? new NdStore(c) : null; }
  testNd(c) { return new NdStore(c).test(); }
  ndServices(c) { return new NdStore(c).services(); }
  backend(name) { return name === 'nd' ? (this.nd() || (this.ndConfig()?.key ? new NdStore(this.ndConfig()) : null)) : this.local; }

  async can(uid, op, key) {
    const r = await this.pg.as(uid, (tx) => tx.query(`select public.${op === 'write' ? 'ax_can_write' : op === 'delete' ? 'ax_can_delete' : 'ax_can_read'}($1) as ok`, [key]));
    return !!r.rows[0]?.ok;
  }

  async put(uid, key, req, { size, type } = {}) {
    if (!(await this.can(uid, 'write', key))) { const e = new Error('You can’t upload there.'); e.status = 403; throw e; }
    const limit = this.settings.get('storage.maxUploadMb', 500) * 1024 * 1024;
    if (size != null && size > limit) { const e = new Error(`Files are limited to ${Math.round(limit / 1048576)} MB.`); e.status = 413; throw e; }
    let seen = 0;
    const counted = Readable.from((async function* () { for await (const c of req) { seen += c.length; if (seen > limit) throw Object.assign(new Error('File too large'), { status: 413 }); yield c; } })());
    const nd = this.nd();
    const where = nd ? 'nd' : 'local';
    const bytes = await (nd ? nd.put(key, counted, size) : this.local.put(key, counted));
    await this.pg.admin(`insert into antiplex.objects (key, owner_id, size, mime, backend) values ($1, $2, $3, $4, $5)
      on conflict (key) do update set owner_id = excluded.owner_id, size = excluded.size, mime = excluded.mime, backend = excluded.backend, created_at = now()`,
    [key, uid, bytes, type || mimeOf(key), where]);
    return { key, url: '/m/' + key.split('/').map(encodeURIComponent).join('/'), size: bytes, type: type || mimeOf(key) };
  }

  async info(key) { return (await this.pg.admin('select * from antiplex.objects where key = $1', [key])).rows[0] || null; }

  async serve(uid, key, req, res, { download = false } = {}) {
    if (!(await this.can(uid, 'read', key))) { res.writeHead(uid ? 403 : 401, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); return res.end(uid ? 'Not allowed' : 'Sign in first'); }
    const o = await this.info(key);
    const store = this.backend(o?.backend || 'local');
    let got = store ? await store.get(key, req.headers.range).catch((e) => { console.error('[antiplex] media read', e.message); return null; }) : null;
    if (!got && o?.backend !== 'local') got = await this.local.get(key, req.headers.range);
    if (!got) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    const type = o?.mime || mimeOf(key);
    const inline = !download && INLINE.test(type);
    const name = key.split('/').pop().replace(/^[a-z0-9]+-[a-z0-9]{4}-/, '');
    const h = {
      'content-type': inline ? type : (type.startsWith('text/') ? 'text/plain; charset=utf-8' : type),
      'cache-control': 'private, max-age=600',
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    };
    if (got.range) {
      h['content-range'] = `bytes ${got.range.start}-${got.range.end}/${got.size}`;
      h['content-length'] = got.range.end - got.range.start + 1;
      res.writeHead(206, h);
    } else { h['content-length'] = got.size; res.writeHead(200, h); }
    if (req.method === 'HEAD') { got.stream.destroy?.(); return res.end(); }
    await pipeline(got.stream, res).catch(() => {});
  }

  async remove(uid, key) {
    if (!(await this.can(uid, 'delete', key))) { const e = new Error('You can’t delete that file.'); e.status = 403; throw e; }
    await this.removeQuiet(key);
  }
  async removeQuiet(key) {
    const o = await this.info(key);
    const store = this.backend(o?.backend || 'local');
    await store?.del(key).catch(() => {});
    if (o?.backend !== 'local') await this.local.del(key);
    await this.pg.admin('delete from antiplex.objects where key = $1', [key]);
  }

  // Folder-style listing of what a user may read under a prefix (used by the encrypted Drive).
  async list(uid, prefix) {
    prefix = prefix.replace(/\/+$/, '') + '/';
    if (!(await this.can(uid, 'read', prefix + '.list'))) { const e = new Error('Not allowed'); e.status = 403; throw e; }
    const rows = (await this.pg.admin("select key, size, mime, created_at from antiplex.objects where key like $1 || '%' escape '\\' order by key", [prefix.replace(/[\\%_]/g, (c) => '\\' + c)])).rows;
    const folders = new Map(), files = [];
    for (const r of rows) {
      const rest = r.key.slice(prefix.length);
      const i = rest.indexOf('/');
      if (i >= 0) { const name = rest.slice(0, i); if (name !== '.keep' && !folders.has(name)) folders.set(name, { name, path: prefix + name }); }
      else if (rest !== '.keep') files.push({ name: rest, key: r.key, size: Number(r.size), type: r.mime, modified: r.created_at, url: '/m/' + r.key.split('/').map(encodeURIComponent).join('/') });
    }
    return { folders: [...folders.values()], files };
  }

  async mkdir(uid, prefix) {
    const key = prefix.replace(/\/+$/, '') + '/.keep';
    if (!(await this.can(uid, 'write', key))) { const e = new Error('Not allowed'); e.status = 403; throw e; }
    await this.local.put(key, Readable.from([Buffer.alloc(0)]));
    await this.pg.admin("insert into antiplex.objects (key, owner_id, size, mime, backend) values ($1, $2, 0, 'text/plain', 'local') on conflict (key) do nothing", [key, uid]);
  }

  // Renames a file or a whole folder (copy + delete on the backend).
  async move(uid, from, to) {
    for (const k of [from, to]) if (!(await this.can(uid, 'write', k))) { const e = new Error('Not allowed'); e.status = 403; throw e; }
    const rows = (await this.pg.admin("select * from antiplex.objects where key = $1 or key like $2 escape '\\'", [from, from.replace(/[\\%_]/g, (c) => '\\' + c) + '/%'])).rows;
    for (const o of rows) {
      const nk = to + o.key.slice(from.length);
      const src = this.backend(o.backend) || this.local;
      const got = await src.get(o.key);
      if (got) {
        const dst = o.backend === 'nd' && this.nd() ? this.nd() : this.local;
        await dst.put(nk, got.stream, Number(o.size));
        await src.del(o.key);
      }
      await this.pg.admin('update antiplex.objects set key = $2, backend = $3 where key = $1', [o.key, nk, o.backend === 'nd' && this.nd() ? 'nd' : 'local']);
    }
    return rows.length;
  }

  async usage() {
    const r = await this.pg.admin("select backend, count(*)::int as files, coalesce(sum(size), 0)::bigint as bytes from antiplex.objects group by backend");
    return r.rows.map((x) => ({ backend: x.backend, files: x.files, bytes: Number(x.bytes) }));
  }

  // Copies every file still on this server's disk into NextDimension (Admin → Storage → Move files).
  async migrateToNd(onProgress) {
    const nd = this.nd();
    if (!nd) throw new Error('Link NextDimension first.');
    const rows = (await this.pg.admin("select key, size from antiplex.objects where backend = 'local' and key not like '%/.keep'")).rows;
    let done = 0, failed = 0;
    for (const o of rows) {
      try {
        const got = await this.local.get(o.key);
        if (got) { await nd.put(o.key, got.stream, Number(o.size)); await this.pg.admin("update antiplex.objects set backend = 'nd' where key = $1", [o.key]); await this.local.del(o.key); }
        done++;
      } catch (e) { failed++; console.error('[antiplex] move to NextDimension', o.key, e.message); }
      onProgress?.({ done, failed, total: rows.length });
    }
    return { done, failed, total: rows.length };
  }
}
