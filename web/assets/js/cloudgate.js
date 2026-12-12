/* Antiplex storage client. Keeps the CloudGate interface the chat app and Drive were written
   against, but every file goes to this Antiplex server (which keeps it on its own disk, or in
   the NextDimension storage the Owner linked). Files are served back at /m/<key>, and the server
   checks on every request who may see them. */
window.CloudGate = (function () {
  const BASE = new URL('./', location.href.split('#')[0]).pathname;
  const clean = (p) => String(p || '').split('/').filter(Boolean).join('/');
  const join = (...parts) => parts.map(clean).filter(Boolean).join('/');
  const enc = (k) => clean(k).split('/').map(encodeURIComponent).join('/');
  const urlOf = (key) => BASE + 'm/' + enc(key);
  const HDR = { 'x-gnito': '1' };

  function keyOf(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const u = new URL(url, location.href);
      if (u.origin !== location.origin) return null;
      const i = u.pathname.indexOf('/m/');
      if (i < 0) return null;
      return u.pathname.slice(i + 3).split('/').map(decodeURIComponent).join('/');
    } catch { return null; }
  }
  const isOurs = (url) => !!keyOf(url);

  async function json(r) {
    let j = null; try { j = await r.json(); } catch {}
    if (!r.ok) { const e = new Error(j?.error || `Storage error (${r.status})`); e.status = r.status; throw e; }
    return j;
  }

  function xhrPut(key, blob, onProgress, signal) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', BASE + 'api/nx/files?key=' + encodeURIComponent(key));
      x.setRequestHeader('x-gnito', '1');
      x.setRequestHeader('content-type', 'application/octet-stream');
      if (blob.type) x.setRequestHeader('x-file-type', blob.type);
      x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
      x.onload = () => {
        let j = null; try { j = JSON.parse(x.responseText); } catch {}
        if (x.status >= 200 && x.status < 300) resolve(j);
        else { const e = new Error(j?.error || `Upload failed (${x.status})`); e.status = x.status; reject(e); }
      };
      x.onerror = () => reject(new Error('Upload failed: the server could not be reached.'));
      x.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
      if (signal) { if (signal.aborted) { reject(new DOMException('Upload cancelled', 'AbortError')); return; } signal.addEventListener('abort', () => x.abort(), { once: true }); }
      x.send(blob);
    });
  }

  // Upload a Blob to <path>/<filename>. Returns { key, url, size, type }.
  async function upload(path, filename, blob, { onProgress, signal } = {}) {
    const key = join(path, filename);
    const out = await xhrPut(key, blob, onProgress, signal);
    onProgress?.(1);
    return { key: out.key, url: out.url, size: out.size, type: out.type || blob.type };
  }

  async function fetchBytes(keyOrUrl) {
    const url = /^(https?:)?\//.test(keyOrUrl) ? keyOrUrl : urlOf(keyOrUrl);
    const r = await fetch(url, { credentials: 'same-origin' });
    if (!r.ok) throw new Error('Could not read that file.');
    return r.arrayBuffer();
  }

  // { folders: [name], files: [{ key, filename, size, last_modified, url }] }
  async function browse(path) {
    const j = await json(await fetch(BASE + 'api/nx/files/list?prefix=' + encodeURIComponent(clean(path)), { credentials: 'same-origin' }));
    return {
      folders: j.folders.map((f) => f.name).sort(),
      files: j.files.map((f) => ({ key: f.key, filename: f.name, size: f.size, last_modified: f.modified, url: f.url, type: f.type })),
    };
  }
  const postJson = async (p, body) => json(await fetch(BASE + p, { method: 'POST', credentials: 'same-origin', headers: { ...HDR, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const createFolder = (path, name) => postJson('api/nx/files/folder', { prefix: join(path, name) });
  const renameFolder = (path, oldName, newName) => postJson('api/nx/files/move', { from: join(path, oldName), to: join(path, newName) });
  async function deleteFolder(path, name) {
    const prefix = join(path, name);
    const walk = async (p) => {
      const l = await browse(p);
      for (const f of l.files) await deleteFile(f.key);
      for (const d of l.folders) await walk(join(p, d));
      await postJson('api/nx/files/delete', { key: join(p, '.keep') }).catch(() => {});
    };
    await walk(prefix);
    return { deleted: true };
  }
  async function renameFile(key, newName) {
    const to = key.slice(0, key.lastIndexOf('/') + 1) + newName;
    await postJson('api/nx/files/move', { from: key, to });
    return { key: to };
  }
  async function deleteFile(key) { await postJson('api/nx/files/delete', { key: keyOf(key) || key }); return { deleted: true }; }
  async function exists(key) { return (await json(await fetch(BASE + 'api/nx/files/exists?key=' + encodeURIComponent(key), { credentials: 'same-origin' }))).exists; }

  return {
    enabled: () => true, endpoints: () => [], groups: () => [], category: () => '', join, keyOf, isOurs, publicUrl: urlOf,
    upload, fetchBytes, browse, createFolder, renameFolder, deleteFolder, renameFile, deleteFile, exists,
    refresh: async () => {}, ready: async () => {}, warm: async () => {}, probe: async () => ({ ok: true }), measure: async () => 0, asEndpoint: (e) => e,
  };
})();
