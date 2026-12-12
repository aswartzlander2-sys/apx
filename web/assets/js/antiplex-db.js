/* Antiplex data client: a drop-in for the parts of supabase-js the app uses (query builder, RPCs,
   auth, realtime channels), talking to this Antiplex server instead of a hosted backend.
   The session is the Antiplex sign-in cookie, so there are no tokens in the page. */
(function () {
  const BASE = new URL('./', location.href.split('#')[0]).pathname;
  const HDR = { 'content-type': 'application/json', 'x-gnito': '1' };
  const post = async (path, body) => {
    const r = await fetch(BASE + path, { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch {}
    if (!r.ok && !(j && 'error' in j && typeof j.error === 'object')) {
      return { data: null, error: { message: (j && (j.error?.message || j.error)) || `Request failed (${r.status})`, code: String(r.status), status: r.status } };
    }
    return j;
  };

  /* ---------------- query builder ---------------- */
  class Query {
    constructor(table) { this.q = { table, method: 'GET', select: '*', filters: [], or: [], order: [] }; }
    select(cols = '*', opts = {}) {
      if (this.q.method === 'GET') this.q.select = cols;
      else { this.q.returning = true; this.q.select = cols; }
      if (opts.count) this.q.count = opts.count;
      if (opts.head) this.q.head = true;
      return this;
    }
    insert(body, opts = {}) { this.q.method = 'POST'; this.q.body = body; if (opts.count) this.q.count = opts.count; return this; }
    upsert(body, opts = {}) { this.q.method = 'POST'; this.q.body = body; this.q.upsert = true; this.q.onConflict = opts.onConflict; this.q.ignoreDuplicates = !!opts.ignoreDuplicates; return this; }
    update(body) { this.q.method = 'PATCH'; this.q.body = body; return this; }
    delete() { this.q.method = 'DELETE'; return this; }
    _f(col, op, val, not) { this.q.filters.push({ col, op, val, not: !!not }); return this; }
    eq(c, v) { return this._f(c, 'eq', v); }
    neq(c, v) { return this._f(c, 'neq', v); }
    gt(c, v) { return this._f(c, 'gt', v); }
    gte(c, v) { return this._f(c, 'gte', v); }
    lt(c, v) { return this._f(c, 'lt', v); }
    lte(c, v) { return this._f(c, 'lte', v); }
    like(c, v) { return this._f(c, 'like', v); }
    ilike(c, v) { return this._f(c, 'ilike', v); }
    is(c, v) { return this._f(c, 'is', v === null ? 'null' : String(v)); }
    in(c, v) { return this._f(c, 'in', Array.isArray(v) ? v : [v]); }
    contains(c, v) { return this._f(c, 'cs', v); }
    containedBy(c, v) { return this._f(c, 'cd', v); }
    overlaps(c, v) { return this._f(c, 'ov', v); }
    textSearch(c, v) { return this._f(c, 'fts', v); }
    match(obj) { for (const [k, v] of Object.entries(obj || {})) this.eq(k, v); return this; }
    not(c, op, v) {
      if (op === 'is') return this._f(c, 'is', v === null ? 'null' : String(v), true);
      if (op === 'in') return this._f(c, 'in', typeof v === 'string' ? v.replace(/^\(|\)$/g, '').split(',').map((x) => x.trim().replace(/^"|"$/g, '')) : v, true);
      return this._f(c, op, v, true);
    }
    filter(c, op, v) {
      if (op === 'in' && typeof v === 'string') return this._f(c, 'in', v.replace(/^\(|\)$/g, '').split(',').map((x) => x.trim().replace(/^"|"$/g, '')));
      if (op === 'is') return this.is(c, v === 'null' ? null : v);
      return this._f(c, op, v);
    }
    or(expr) { this.q.or.push(expr); return this; }
    order(column, opts = {}) { this.q.order.push({ column, ascending: opts.ascending !== false, nullsFirst: opts.nullsFirst, foreignTable: opts.foreignTable || opts.referencedTable }); return this; }
    limit(n) { this.q.limit = n; return this; }
    range(a, b) { this.q.offset = a; this.q.limit = b - a + 1; return this; }
    single() { this.q.single = 'one'; return this; }
    maybeSingle() { this.q.single = 'maybe'; return this; }
    abortSignal() { return this; }
    returns() { return this; }
    throwOnError() { this._throw = true; return this; }
    async exec() {
      const out = await post('api/nx/rest', this.q);
      const res = { data: out?.data ?? null, error: out?.error || null, count: out?.count ?? null, status: out?.status || 200 };
      if (res.error && this._throw) throw Object.assign(new Error(res.error.message), res.error);
      return res;
    }
    then(ok, bad) { return this.exec().then(ok, bad); }
    catch(bad) { return this.exec().catch(bad); }
    finally(f) { return this.exec().finally(f); }
  }

  class Rpc {
    constructor(fn, args, opts) { this.fn = fn; this.body = { args: args || {}, ...(opts?.count ? { count: opts.count } : {}) }; }
    single() { this.body.single = 'one'; return this; }
    maybeSingle() { this.body.single = 'maybe'; return this; }
    select() { return this; }
    abortSignal() { return this; }
    throwOnError() { this._throw = true; return this; }
    async exec() {
      const out = await post('api/nx/rpc/' + encodeURIComponent(this.fn), this.body);
      const res = { data: out?.data ?? null, error: out?.error || null, status: out?.status || 200 };
      if (res.error && this._throw) throw Object.assign(new Error(res.error.message), res.error);
      return res;
    }
    then(ok, bad) { return this.exec().then(ok, bad); }
    catch(bad) { return this.exec().catch(bad); }
    finally(f) { return this.exec().finally(f); }
  }

  /* ---------------- auth ---------------- */
  const listeners = new Set();
  let current = null, loaded = null;
  const emit = (ev, s) => listeners.forEach((fn) => { try { fn(ev, s); } catch (e) { console.error(e); } });
  async function loadSession(force) {
    if (loaded && !force) return loaded;
    loaded = fetch(BASE + 'api/nx/session', { credentials: 'same-origin', cache: 'no-store' })
      .then((r) => r.json()).then((j) => { window.ANTIPLEX_SERVER = j; current = j.session || null; return current; })
      .catch(() => current);
    return loaded;
  }
  const username = (email) => String(email || '').split('@')[0];
  const fail = (message, code, status) => ({ data: { user: null, session: null }, error: { message, code, status, name: 'AuthApiError' } });

  const auth = {
    async getSession() { return { data: { session: await loadSession() }, error: null }; },
    async getUser() { const s = await loadSession(); return { data: { user: s?.user || null }, error: s ? null : { message: 'Not signed in' } }; },
    onAuthStateChange(fn) { listeners.add(fn); setTimeout(() => fn('INITIAL_SESSION', current), 0); return { data: { subscription: { unsubscribe: () => listeners.delete(fn) } } }; },
    // { email: "<username>@…" or username, password } — may answer { mfa: 'totp', challenge } (two-step sign-in)
    async signInWithPassword({ email, password, username: un }) {
      const r = await fetch(BASE + 'api/auth/login', { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify({ username: un || username(email), password }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return fail(j.error || 'Sign-in failed', r.status === 401 ? 'invalid_credentials' : 'signin_failed', r.status);
      if (j.mfa) return { data: { user: null, session: null, mfa: j.mfa, challenge: j.challenge }, error: { message: 'Enter the code from your authenticator app.', code: 'mfa_required', mfa: j.mfa, challenge: j.challenge } };
      const s = await loadSession(true);
      emit('SIGNED_IN', s);
      return { data: { user: s?.user, session: s }, error: null };
    },
    async verifyTotp(challenge, code) {
      const r = await fetch(BASE + 'api/auth/totp', { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify({ challenge, code }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return fail(j.error || 'That code is not right.', 'mfa_failed', r.status);
      const s = await loadSession(true);
      emit('SIGNED_IN', s);
      return { data: { user: s?.user, session: s }, error: null };
    },
    async signUp({ email, password, options }) {
      const meta = options?.data || {};
      const r = await fetch(BASE + 'api/nx/signup', { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify({ username: meta.username || username(email), password, display_name: meta.display_name }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return fail(j.error || 'Could not create the account', r.status === 409 ? 'user_already_exists' : 'signup_failed', r.status);
      const s = await loadSession(true);
      emit('SIGNED_IN', s);
      return { data: { user: s?.user, session: s }, error: null };
    },
    async signOut(opts) {
      // ends this device's session (scope 'local' in supabase-js terms = this device only)
      await fetch(BASE + 'api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: HDR, body: '{}' }).catch(() => {});
      current = null; loaded = Promise.resolve(null);
      emit('SIGNED_OUT', null);
      return { error: null };
    },
    // Password changes go through the account's Security page (passwords, 2FA, passkeys live there)
    async updateUser(attrs) {
      if (attrs?.password) {
        if (!attrs.current) return { data: null, error: { message: 'Enter your current password too.' } };
        const r = await fetch(BASE + 'api/auth/password', { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify({ current: attrs.current, password: attrs.password }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return { data: null, error: { message: j.error || 'Could not change the password' } };
        emit('USER_UPDATED', current);
        return { data: { user: current?.user }, error: null };
      }
      return { data: { user: current?.user }, error: null };
    },
    async refreshSession() { const s = await loadSession(true); return { data: { session: s }, error: null }; },
  };

  /* ---------------- realtime ---------------- */
  const rt = {
    ws: null, open: false, channels: [], queue: [], seq: 0, retry: 0, pending: new Map(),
    connect() {
      if (this.ws && this.ws.readyState <= 1) return;
      const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BASE}ws/nx`;
      const ws = this.ws = new WebSocket(url);
      ws.onopen = () => {
        this.open = true; this.retry = 0;
        const q = this.queue.splice(0); q.forEach((m) => ws.send(JSON.stringify(m)));
        this.channels.forEach((c) => c._joined && c._sendJoin());
        clearInterval(this.hb); this.hb = setInterval(() => this.send({ op: 'ping' }), 25000);
      };
      ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } this.onMessage(m); };
      ws.onclose = (e) => {
        this.open = false; clearInterval(this.hb);
        this.channels.forEach((c) => { if (c.state === 'joined') { c.state = 'errored'; c._status('CHANNEL_ERROR'); } });
        if (e.code === 4001) return; // signed out
        if (!this.channels.length) return;
        const wait = Math.min(15000, 500 * 2 ** this.retry++);
        setTimeout(() => this.connect(), wait);
      };
    },
    send(m) {
      if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m));
      else { if (m.op !== 'ping') this.queue.push(m); this.connect(); }
    },
    onMessage(m) {
      if (m.op === 'ack') { const p = this.pending.get(m.ref); if (p) { this.pending.delete(m.ref); p('ok'); } return; }
      for (const c of this.channels) if (c.chan === m.chan) c._on(m);
    },
    isConnected() { return !!this.open; },
    setAuth() { /* the cookie authenticates the socket */ },
  };

  let chanSeq = 0;
  class Channel {
    constructor(topic, opts) {
      this.topic = topic; this.opts = opts?.config || {}; this.state = 'closed';
      this.chan = topic + '#' + (++chanSeq);
      this.binds = []; this.pres = {}; this._joined = false; this._ids = 0;
    }
    on(type, filter, cb) {
      if (typeof filter === 'function') { cb = filter; filter = {}; }
      const b = { type, filter: filter || {}, cb, id: ++this._ids };
      this.binds.push(b);
      return this;
    }
    subscribe(cb) {
      this._statusCb = cb;
      this._joined = true;
      if (!rt.channels.includes(this)) rt.channels.push(this);
      this.state = 'joining';
      this._sendJoin();
      return this;
    }
    _sendJoin() {
      const changes = this.binds.filter((b) => b.type === 'postgres_changes').map((b) => ({ id: b.id, event: b.filter.event || '*', schema: b.filter.schema || 'public', table: b.filter.table, filter: b.filter.filter }));
      rt.send({ op: 'join', topic: this.topic, chan: this.chan, ref: String(++rt.seq), config: { postgres_changes: changes, broadcast: this.opts.broadcast || {}, presence: this.opts.presence || {} } });
    }
    _status(s, err) { try { this._statusCb?.(s, err); } catch (e) { console.error(e); } }
    _on(m) {
      if (m.op === 'joined') { this.state = 'joined'; this._status('SUBSCRIBED'); if (this._tracked) rt.send({ op: 'track', topic: this.topic, chan: this.chan, payload: this._tracked }); return; }
      if (m.op === 'error') { this._status('CHANNEL_ERROR', new Error(m.message)); return; }
      if (m.op === 'change') {
        const p = m.payload;
        for (const b of this.binds) if (b.type === 'postgres_changes' && m.ids.includes(b.id)) { try { b.cb(p); } catch (e) { console.error(e); } }
        return;
      }
      if (m.op === 'broadcast') {
        for (const b of this.binds) if (b.type === 'broadcast' && (!b.filter.event || b.filter.event === m.event || b.filter.event === '*')) { try { b.cb({ type: 'broadcast', event: m.event, payload: m.payload }); } catch (e) { console.error(e); } }
        return;
      }
      if (m.op === 'presence_state') {
        const joins = {}, leaves = {};
        const next = {};
        for (const [k, v] of Object.entries(m.state || {})) next[k] = v.metas;
        for (const k of Object.keys(this.pres)) if (!next[k]) leaves[k] = this.pres[k];
        for (const k of Object.keys(next)) if (!this.pres[k]) joins[k] = next[k];
        this.pres = next;
        this._presence('sync', {});
        for (const [k, v] of Object.entries(joins)) this._presence('join', { key: k, newPresences: v, currentPresences: [] });
        for (const [k, v] of Object.entries(leaves)) this._presence('leave', { key: k, leftPresences: v, currentPresences: [] });
        return;
      }
      if (m.op === 'presence_diff') {
        for (const [k, v] of Object.entries(m.leaves || {})) {
          const refs = new Set(v.metas.map((x) => x.presence_ref));
          this.pres[k] = (this.pres[k] || []).filter((x) => !refs.has(x.presence_ref));
          if (!this.pres[k].length) delete this.pres[k];
          this._presence('leave', { key: k, leftPresences: v.metas, currentPresences: this.pres[k] || [] });
        }
        for (const [k, v] of Object.entries(m.joins || {})) {
          const refs = new Set(v.metas.map((x) => x.presence_ref));
          this.pres[k] = [...(this.pres[k] || []).filter((x) => !refs.has(x.presence_ref)), ...v.metas];
          this._presence('join', { key: k, newPresences: v.metas, currentPresences: this.pres[k] });
        }
        this._presence('sync', {});
      }
    }
    _presence(ev, payload) {
      for (const b of this.binds) if (b.type === 'presence' && (!b.filter.event || b.filter.event === ev)) { try { b.cb({ event: ev, ...payload }); } catch (e) { console.error(e); } }
    }
    presenceState() { return Object.fromEntries(Object.entries(this.pres).map(([k, v]) => [k, v.map((x) => ({ ...x }))])); }
    async track(payload) { this._tracked = payload || {}; if (this.state === 'joined') rt.send({ op: 'track', topic: this.topic, chan: this.chan, payload: this._tracked }); return 'ok'; }
    async untrack() { this._tracked = null; rt.send({ op: 'untrack', topic: this.topic, chan: this.chan }); return 'ok'; }
    send(msg) {
      return new Promise((res) => {
        if (msg?.type !== 'broadcast') return res('ok');
        const ref = String(++rt.seq);
        const t = setTimeout(() => { rt.pending.delete(ref); res('timed out'); }, 5000);
        rt.pending.set(ref, (r) => { clearTimeout(t); res(r); });
        rt.send({ op: 'broadcast', topic: this.topic, chan: this.chan, event: msg.event, payload: msg.payload, ref });
      });
    }
    async unsubscribe() {
      this._joined = false; this.state = 'closed';
      rt.send({ op: 'leave', topic: this.topic, chan: this.chan });
      rt.channels = rt.channels.filter((c) => c !== this);
      this._status('CLOSED');
      return 'ok';
    }
  }

  function createClient() {
    return {
      from: (t) => new Query(t),
      rpc: (fn, args, opts) => new Rpc(fn, args, opts),
      auth,
      channel: (topic, opts) => new Channel(topic, opts),
      removeChannel: async (c) => { if (c) await c.unsubscribe(); return 'ok'; },
      removeAllChannels: async () => { for (const c of [...rt.channels]) await c.unsubscribe(); return []; },
      getChannels: () => rt.channels.slice(),
      realtime: { setAuth: () => {}, isConnected: () => rt.isConnected(), get channels() { return rt.channels; } },
      functions: {
        async invoke(name, opts = {}) {
          const r = await fetch(BASE + 'api/nx/functions/' + encodeURIComponent(name), { method: 'POST', credentials: 'same-origin', headers: HDR, body: JSON.stringify(opts.body || {}) });
          const j = await r.json().catch(() => null);
          return r.ok ? { data: j, error: null } : { data: null, error: { message: j?.error || `Failed (${r.status})` } };
        },
      },
      storage: { from: () => ({ getPublicUrl: (p) => ({ data: { publicUrl: '/m/' + p } }) }) },
    };
  }

  window.supabase = { createClient };
  window.AntiplexAuth = auth;
})();
