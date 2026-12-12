// Antiplex realtime over one WebSocket per tab: database change feeds (checked against RLS for
// each subscriber), broadcast messages and presence — the three things supabase-js realtime does.
import crypto from 'node:crypto';

const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';

export class Realtime {
  constructor(pg) {
    this.pg = pg;
    this.conns = new Set();
    this.topics = new Map(); // topic -> Set(sub)
    this.presence = new Map(); // topic -> Map(key -> Map(ref -> meta))
    this.hooks = []; // server-side listeners: fn(evt)
    this.queue = Promise.resolve();
    pg.listen('antiplex_rt', (payload) => {
      let evt;
      try { evt = JSON.parse(payload); } catch { return; }
      // keep events in order; never let one failure stop the feed
      this.queue = this.queue.then(() => this.#dispatch(evt)).catch((e) => console.error('[antiplex] realtime', e.message));
    }).catch((e) => console.error('[antiplex] realtime listen failed', e));
    setInterval(() => { for (const c of this.conns) { if (c.dead) { c.ws.terminate(); continue; } c.dead = true; try { c.ws.ping(); } catch { /* closed */ } } }, 30000).unref();
  }

  onChange(fn) { this.hooks.push(fn); }

  // Server-side listeners for one user (apx terminal sessions): fn(evt) for rows they may see.
  subscribeServer(uid, table, fn) {
    this.serverSubs ??= new Set();
    const s = { uid, table, fn };
    this.serverSubs.add(s);
    return () => this.serverSubs.delete(s);
  }

  attach(ws, uid) {
    const conn = { ws, uid, subs: new Map(), dead: false };
    this.conns.add(conn);
    ws.on('pong', () => { conn.dead = false; });
    ws.on('message', (raw) => {
      conn.dead = false;
      let m; try { m = JSON.parse(raw); } catch { return; }
      try { this.#onMessage(conn, m); } catch (e) { this.#send(conn, { op: 'error', topic: m.topic, chan: m.chan, ref: m.ref, message: e.message }); }
    });
    ws.on('close', () => {
      for (const chan of [...conn.subs.keys()]) this.#leave(conn, chan);
      this.conns.delete(conn);
    });
    this.#send(conn, { op: 'hello', uid });
  }

  #send(conn, m) { try { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(m)); } catch { /* closed */ } }

  #onMessage(conn, m) {
    const topic = String(m.topic || '').slice(0, 200);
    const chan = String(m.chan ?? topic).slice(0, 220); // one socket can hold several channels on one topic
    switch (m.op) {
      case 'ping': return this.#send(conn, { op: 'pong', ref: m.ref });
      case 'join': {
        if (!topic) throw new Error('topic required');
        if (conn.subs.has(chan)) this.#leave(conn, chan);
        if (conn.subs.size > 200) throw new Error('Too many channels');
        const cfg = m.config || {};
        const sub = {
          conn, topic, chan,
          changes: (Array.isArray(cfg.postgres_changes) ? cfg.postgres_changes : []).slice(0, 50).map((c) => ({
            id: c.id, event: String(c.event || '*').toUpperCase(), table: String(c.table || ''), filter: parseFilter(c.filter),
          })),
          self: !!cfg.broadcast?.self,
          presenceKey: cfg.presence?.key ? String(cfg.presence.key) : null,
          ref: crypto.randomUUID(),
        };
        conn.subs.set(chan, sub);
        if (!this.topics.has(topic)) this.topics.set(topic, new Set());
        this.topics.get(topic).add(sub);
        this.#send(conn, { op: 'joined', topic, chan, ref: m.ref });
        const p = this.presence.get(topic);
        this.#send(conn, { op: 'presence_state', topic, chan, state: p ? presenceObj(p) : {} });
        return;
      }
      case 'leave': return this.#leave(conn, chan);
      case 'broadcast': {
        const sub = conn.subs.get(chan); if (!sub) return;
        const msg = { op: 'broadcast', topic, event: String(m.event || ''), payload: m.payload ?? {} };
        if (JSON.stringify(msg).length > 256 * 1024) return;
        for (const s of this.topics.get(topic) || []) if (s !== sub || sub.self) this.#send(s.conn, { ...msg, chan: s.chan });
        if (m.ref) this.#send(conn, { op: 'ack', ref: m.ref });
        return;
      }
      case 'track': {
        const sub = conn.subs.get(chan); if (!sub) return;
        const key = sub.presenceKey || conn.uid || sub.ref;
        if (!this.presence.has(topic)) this.presence.set(topic, new Map());
        const p = this.presence.get(topic);
        if (!p.has(key)) p.set(key, new Map());
        const meta = { ...(m.payload || {}), presence_ref: sub.ref };
        const had = p.get(key).get(sub.ref);
        p.get(key).set(sub.ref, meta);
        const diff = { joins: { [key]: { metas: [meta] } }, leaves: had ? { [key]: { metas: [had] } } : {} };
        for (const s of this.topics.get(topic) || []) this.#send(s.conn, { op: 'presence_diff', topic, chan: s.chan, ...diff });
        if (m.ref) this.#send(conn, { op: 'ack', ref: m.ref });
        return;
      }
      case 'untrack': return this.#untrack(conn.subs.get(chan));
      default: return;
    }
  }

  #untrack(sub) {
    if (!sub) return;
    const p = this.presence.get(sub.topic);
    if (!p) return;
    for (const [key, refs] of p) {
      const meta = refs.get(sub.ref);
      if (!meta) continue;
      refs.delete(sub.ref);
      if (!refs.size) p.delete(key);
      for (const s of this.topics.get(sub.topic) || []) this.#send(s.conn, { op: 'presence_diff', topic: sub.topic, chan: s.chan, joins: {}, leaves: { [key]: { metas: [meta] } } });
    }
    if (!p.size) this.presence.delete(sub.topic);
  }

  #leave(conn, chan) {
    const sub = conn.subs.get(chan);
    if (!sub) return;
    this.#untrack(sub);
    conn.subs.delete(chan);
    const set = this.topics.get(sub.topic);
    if (set) { set.delete(sub); if (!set.size) this.topics.delete(sub.topic); }
  }

  // Disconnects one user's sockets (sign-out, account deleted, banned).
  kick(uid) { for (const c of this.conns) if (c.uid === uid) { try { c.ws.close(4001, 'signed out'); } catch { /* ignore */ } } }

  async #dispatch(evt) {
    const table = evt.t;
    const meta = this.pg.meta?.tables.get(table);
    if (!meta) return;
    // big rows: fetch the full row (server side; visibility is still checked per user below)
    if (evt.big && evt.new && meta.pk.length) {
      const where = meta.pk.map((k, i) => `${q(k)} = $${i + 1}`).join(' and ');
      const r = await this.pg.admin(`select * from public.${q(table)} where ${where}`, meta.pk.map((k) => evt.new[k]));
      if (r.rows[0]) evt.new = JSON.parse(JSON.stringify(r.rows[0], big));
    }
    for (const h of this.hooks) { try { await h(evt); } catch (e) { console.error('[antiplex] hook', e.message); } }
    for (const s of this.serverSubs || []) {
      if (s.table !== table) continue;
      if (evt.e !== 'DELETE' && !(await this.#canSee(s.uid, meta, evt.new))) continue;
      try { s.fn(evt.e === 'DELETE' ? { ...evt, old: pick(evt.old, await this.#keyCols(table)) } : evt); } catch (e) { console.error('[antiplex] apx live', e.message); }
    }
    // who might want it
    const targets = [];
    for (const conn of this.conns) {
      if (!conn.uid) continue;
      for (const sub of conn.subs.values()) {
        const ids = sub.changes.filter((c) => c.table === table && (c.event === '*' || c.event === evt.e) && matches(c.filter, evt)).map((c) => c.id);
        if (ids.length) targets.push({ conn, sub, ids });
      }
    }
    if (!targets.length) return;
    const keys = await this.#keyCols(table);
    const visible = new Map(); // uid -> boolean
    for (const t of targets) {
      let ok = true;
      if (evt.e !== 'DELETE') {
        if (!visible.has(t.conn.uid)) visible.set(t.conn.uid, await this.#canSee(t.conn.uid, meta, evt.new));
        ok = visible.get(t.conn.uid);
      }
      if (!ok) continue;
      const old = evt.old ? (evt.e === 'DELETE' ? pick(evt.old, keys) : (visible.get(t.conn.uid) ? evt.old : pick(evt.old, keys))) : {};
      this.#send(t.conn, {
        op: 'change', topic: t.sub.topic, chan: t.sub.chan, ids: t.ids,
        payload: { schema: 'public', table, commit_timestamp: evt.at, eventType: evt.e, new: evt.new || {}, old, errors: null },
      });
    }
  }

  async #keyCols(table) {
    this.keyCache ??= new Map();
    if (!this.keyCache.has(table)) {
      const r = await this.pg.admin('select antiplex.rt_keys($1) as k', [table]);
      this.keyCache.set(table, r.rows[0]?.k || []);
    }
    return this.keyCache.get(table);
  }

  async #canSee(uid, meta, row) {
    if (!row || !meta.pk.length) return false;
    try {
      const where = meta.pk.map((k, i) => `${q(k)} = $${i + 1}`).join(' and ');
      return await this.pg.as(uid, async (tx) => (await tx.query(`select 1 from public.${q(meta.name)} where ${where} limit 1`, meta.pk.map((k) => row[k]))).rows.length > 0);
    } catch { return false; }
  }
}

function big(k, x) { return typeof x === 'bigint' ? Number(x) : x; }
function pick(o, keys) { const out = {}; for (const k of keys) if (o && k in o) out[k] = o[k]; return out; }

// "col=eq.value" | "col=in.(a,b)" | "col=neq.x" | gt/gte/lt/lte
function parseFilter(f) {
  if (!f) return null;
  const m = /^([a-zA-Z0-9_]+)=(eq|neq|lt|lte|gt|gte|in)\.(.*)$/.exec(String(f));
  if (!m) return null;
  const val = m[2] === 'in' ? m[3].replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')) : m[3];
  return { col: m[1], op: m[2], val };
}
function matches(f, evt) {
  if (!f) return true;
  const row = evt.e === 'DELETE' ? evt.old : evt.new;
  if (!row || !(f.col in row)) return evt.e === 'DELETE'; // deletes without that column: let the client decide
  const v = row[f.col] == null ? null : String(row[f.col]);
  switch (f.op) {
    case 'eq': return v === f.val;
    case 'neq': return v !== f.val;
    case 'in': return f.val.includes(v);
    case 'lt': return Number(v) < Number(f.val) || v < f.val;
    case 'lte': return Number(v) <= Number(f.val) || v <= f.val;
    case 'gt': return Number(v) > Number(f.val) || v > f.val;
    case 'gte': return Number(v) >= Number(f.val) || v >= f.val;
    default: return true;
  }
}
function presenceObj(p) {
  const out = {};
  for (const [key, refs] of p) out[key] = { metas: [...refs.values()] };
  return out;
}
