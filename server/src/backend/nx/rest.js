// A PostgREST-compatible query engine (the subset the NexChat/Antiplex client uses), compiled to
// SQL and run as the signed-in user so row-level security decides what they see and change.
// Identifiers only ever come from the live catalog (never from the request text), and every value
// is a bound parameter.
import { HttpError } from '../../lib/http.js';

const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';
const SCALAR_OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike' };

export class RestError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details || null; }
}

/* ---------------- select-string parser ---------------- */
// "id,name, profiles!user_id(id,username), server_members(count), alias:col"
function splitTop(s, sep = ',') {
  const out = []; let depth = 0, cur = '', quote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' && s[i - 1] !== '\\') quote = !quote;
    if (!quote) {
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    }
    cur += c;
  }
  if (cur.trim() !== '' || out.length) out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x !== '');
}

export function parseSelect(s) {
  s = String(s ?? '*').replace(/\s+/g, ' ').trim() || '*';
  return splitTop(s).map((item) => {
    const open = item.indexOf('(');
    if (open > 0 && item.endsWith(')')) {
      let head = item.slice(0, open).trim();
      const inner = item.slice(open + 1, -1);
      let alias = null;
      const ci = head.indexOf(':');
      if (ci > 0) { alias = head.slice(0, ci).trim(); head = head.slice(ci + 1).trim(); }
      const [rel, ...hints] = head.split('!').map((x) => x.trim());
      const inner_ = hints.includes('inner');
      const hint = hints.find((h) => h !== 'inner' && h !== 'left') || null;
      return { embed: true, rel, hint, alias: alias || rel, inner: inner_, select: inner.trim() === 'count' ? 'count' : parseSelect(inner) };
    }
    if (item === '*') return { star: true };
    let alias = null, col = item, cast = null;
    const ci = item.indexOf(':');
    if (ci > 0 && item[ci + 1] !== ':') { alias = item.slice(0, ci).trim(); col = item.slice(ci + 1).trim(); }
    const cc = col.indexOf('::');
    if (cc > 0) { cast = col.slice(cc + 2).trim(); col = col.slice(0, cc).trim(); }
    if (col === 'count' && !alias) return { count: true };
    return { col, alias: alias || col, cast };
  });
}

/* ---------------- PostgREST "or" / filter-value parser ---------------- */
function parseLogic(s) {
  // returns [{col, op, val, not}] or {and|or: [...] , not}
  return splitTop(s).map((term) => {
    let not = false;
    if (term.startsWith('not.')) { not = true; term = term.slice(4); }
    const m = /^(and|or)\((.*)\)$/s.exec(term);
    if (m) return { group: m[1], items: parseLogic(m[2]), not };
    const i1 = term.indexOf('.');
    if (i1 < 0) throw new RestError(400, 'PGRST100', `Could not parse the filter "${term}"`);
    const col = term.slice(0, i1);
    let rest = term.slice(i1 + 1);
    if (rest.startsWith('not.')) { not = !not; rest = rest.slice(4); }
    const i2 = rest.indexOf('.');
    const op = i2 < 0 ? rest : rest.slice(0, i2);
    let val = i2 < 0 ? '' : rest.slice(i2 + 1);
    if (op === 'in') val = parseList(val);
    else if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\"/g, '"');
    return { col, op, val, not };
  });
}
function parseList(v) {
  const inner = String(v).replace(/^\(/, '').replace(/\)$/, '');
  return splitTop(inner).map((x) => (x.startsWith('"') && x.endsWith('"') ? x.slice(1, -1) : x));
}

/* ---------------- compiler ---------------- */
export class Compiler {
  constructor(meta) { this.meta = meta; this.params = []; this.n = 0; }

  table(name) {
    const t = this.meta.tables.get(String(name));
    if (!t) throw new RestError(404, '42P01', `relation "public.${name}" does not exist`);
    return t;
  }
  col(t, c) {
    if (!t.cols.has(c)) throw new RestError(400, '42703', `column ${t.name}.${c} does not exist`);
    return c;
  }
  alias() { return 't' + (this.n++); }

  // Binds a value as a typed parameter. Arrays / json are sent as JSON text and converted in SQL.
  bind(value, type) {
    const base = String(type || 'text');
    if (value === null || value === undefined) return 'NULL';
    if (base.endsWith('[]')) {
      const arr = Array.isArray(value) ? value : (typeof value === 'string' && value.startsWith('{') ? parseList(value.slice(1, -1)) : [value]);
      this.params.push(JSON.stringify(arr.map((x) => (x === null ? null : String(x)))));
      return `array(select jsonb_array_elements_text($${this.params.length}::jsonb))::${base}`;
    }
    if (base === 'jsonb' || base === 'json') {
      this.params.push(typeof value === 'string' ? (isJsonText(value) ? value : JSON.stringify(value)) : JSON.stringify(value));
      return `$${this.params.length}::${base}`;
    }
    if (typeof value === 'object' && !(value instanceof Date)) value = JSON.stringify(value);
    this.params.push(typeof value === 'boolean' ? value : String(value instanceof Date ? value.toISOString() : value));
    return `$${this.params.length}::${base}`;
  }

  // One filter -> SQL
  filter(t, a, f) {
    const col = this.col(t, f.col);
    const ref = `${a}.${q(col)}`;
    const type = t.cols.get(col);
    let sql;
    const op = f.op;
    if (SCALAR_OPS[op]) {
      if ((op === 'like' || op === 'ilike')) sql = `${ref}::text ${SCALAR_OPS[op]} ${this.bind(String(f.val).replace(/\*/g, '%'), 'text')}`;
      else sql = `${ref} ${SCALAR_OPS[op]} ${this.bind(f.val, type)}`;
    } else if (op === 'is') {
      const v = String(f.val).toLowerCase();
      if (!['null', 'true', 'false', 'unknown'].includes(v)) throw new RestError(400, 'PGRST100', `Bad "is" value ${f.val}`);
      sql = `${ref} is ${v}`;
    } else if (op === 'in') {
      const list = Array.isArray(f.val) ? f.val : parseList(f.val);
      this.params.push(JSON.stringify(list.map((x) => (x === null ? null : String(x)))));
      sql = `${ref} = any(array(select jsonb_array_elements_text($${this.params.length}::jsonb))::${type.replace(/\[\]$/, '')}[])`;
    } else if (op === 'cs' || op === 'cd' || op === 'ov') {
      const sym = op === 'cs' ? '@>' : op === 'cd' ? '<@' : '&&';
      sql = `${ref} ${sym} ${this.bind(f.val, type)}`;
    } else if (op === 'fts' || op === 'plfts' || op === 'wfts') {
      sql = `to_tsvector(${ref}::text) @@ plainto_tsquery(${this.bind(f.val, 'text')})`;
    } else throw new RestError(400, 'PGRST100', `Unsupported filter operator "${op}"`);
    return f.not ? `not (${sql})` : sql;
  }

  logic(t, a, items, joiner) {
    const parts = items.map((it) => (it.group ? `${it.not ? 'not ' : ''}(${this.logic(t, a, it.items, it.group === 'and' ? ' and ' : ' or ')})` : this.filter(t, a, it)));
    return parts.length ? parts.join(joiner) : 'true';
  }

  where(t, a, req) {
    const parts = [];
    for (const f of req.filters || []) parts.push(this.filter(t, a, f));
    for (const o of req.or || []) parts.push(`(${this.logic(t, a, parseLogic(o), ' or ')})`);
    return parts.length ? 'where ' + parts.join(' and ') : '';
  }

  // Finds the foreign key for an embed: many-to-one (object) or one-to-many (array).
  relation(parent, e) {
    const rel = e.rel;
    const fks = this.meta.fks;
    const hintOk = (fk) => !e.hint || fk.name === e.hint || fk.cols.includes(e.hint) || fk.fcols.includes(e.hint);
    let many1 = fks.filter((fk) => fk.t === parent.name && fk.ft === rel && hintOk(fk));
    let one2m = fks.filter((fk) => fk.ft === parent.name && fk.t === rel && hintOk(fk));
    // "author:author_id(...)" style: rel names a FK column on the parent
    if (!many1.length && !one2m.length) {
      many1 = fks.filter((fk) => fk.t === parent.name && fk.cols.length === 1 && fk.cols[0] === rel);
      if (many1.length) return { kind: 'one', fk: many1[0], target: this.table(many1[0].ft) };
    }
    if (many1.length === 1 && !one2m.length) return { kind: 'one', fk: many1[0], target: this.table(rel) };
    if (one2m.length === 1 && !many1.length) return { kind: 'many', fk: one2m[0], target: this.table(rel) };
    if (many1.length + one2m.length === 0) throw new RestError(400, 'PGRST200', `Could not find a relationship between '${parent.name}' and '${rel}'`);
    if (many1.length === 1) return { kind: 'one', fk: many1[0], target: this.table(rel) };
    throw new RestError(300, 'PGRST201', `Could not embed because more than one relationship was found for '${parent.name}' and '${rel}'`);
  }

  // jsonb expression for one row of table t (alias a) projected by items.
  rowJson(t, a, items) {
    const plain = [], embeds = [];
    let star = false;
    for (const it of items) {
      if (it.star) star = true;
      else if (it.embed) embeds.push(`${lit(it.alias)}, ${this.embed(t, a, it)}`);
      else if (it.col) plain.push(`${lit(it.alias)}, ${a}.${q(this.col(t, it.col))}${it.cast ? '::' + safeType(it.cast) : ''}`);
    }
    const chunks = [];
    if (star) chunks.push(`to_jsonb(${a})`);
    for (let i = 0; i < plain.length; i += 40) chunks.push(`jsonb_build_object(${plain.slice(i, i + 40).join(', ')})`);
    for (let i = 0; i < embeds.length; i += 40) chunks.push(`jsonb_build_object(${embeds.slice(i, i + 40).join(', ')})`);
    return chunks.length ? chunks.join(' || ') : `'{}'::jsonb`;
  }

  embed(parent, pa, e) {
    const r = this.relation(parent, e);
    const b = this.alias();
    const on = r.kind === 'one'
      ? r.fk.cols.map((c, i) => `${b}.${q(r.fk.fcols[i])} = ${pa}.${q(c)}`).join(' and ')
      : r.fk.cols.map((c, i) => `${b}.${q(c)} = ${pa}.${q(r.fk.fcols[i])}`).join(' and ');
    const from = `from public.${q(r.target.name)} ${b} where ${on}`;
    if (e.select === 'count') return `(select jsonb_build_array(jsonb_build_object('count', count(*))) ${from})`;
    const row = this.rowJson(r.target, b, e.select);
    if (r.kind === 'one') return `(select ${row} ${from} limit 1)`;
    return `(select coalesce(jsonb_agg(${row}), '[]'::jsonb) ${from})`;
  }

  // Top-level projection: real columns stay columns; embeds become jsonb columns.
  projection(t, a, items) {
    const out = [];
    for (const it of items) {
      if (it.star) out.push(`${a}.*`);
      else if (it.count) out.push(`count(*) over () as "count"`);
      else if (it.embed) out.push(`${this.embed(t, a, it)} as ${q(it.alias)}`);
      else out.push(`${a}.${q(this.col(t, it.col))}${it.cast ? '::' + safeType(it.cast) : ''} as ${q(it.alias)}`);
    }
    return out.length ? out.join(', ') : `${a}.*`;
  }

  // embedded rows marked !inner must exist
  innerFilters(t, a, items) {
    return items.filter((it) => it.embed && it.inner).map((it) => {
      const r = this.relation(t, it); const b = this.alias();
      const on = r.kind === 'one'
        ? r.fk.cols.map((c, i) => `${b}.${q(r.fk.fcols[i])} = ${a}.${q(c)}`).join(' and ')
        : r.fk.cols.map((c, i) => `${b}.${q(c)} = ${a}.${q(r.fk.fcols[i])}`).join(' and ');
      return `exists (select 1 from public.${q(r.target.name)} ${b} where ${on})`;
    });
  }

  orderBy(t, a, req) {
    const parts = (req.order || []).filter((o) => !o.foreignTable).map((o) => {
      const asc = o.ascending !== false;
      const nf = o.nullsFirst ?? !asc;
      return `${a}.${q(this.col(t, o.column))} ${asc ? 'asc' : 'desc'} nulls ${nf ? 'first' : 'last'}`;
    });
    return parts.length ? 'order by ' + parts.join(', ') : '';
  }

  limits(req) {
    let s = '';
    if (Number.isInteger(req.limit) && req.limit >= 0) s += ` limit ${Math.min(req.limit, 10000)}`;
    else s += ' limit 10000';
    if (Number.isInteger(req.offset) && req.offset > 0) s += ` offset ${req.offset}`;
    return s;
  }
}

function lit(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function safeType(t) { if (!/^[a-z_][a-z0-9_ ]*(\[\])?$/i.test(t)) throw new RestError(400, 'PGRST100', 'Bad cast'); return t; }
function isJsonText(s) { try { JSON.parse(s); return true; } catch { return false; } }

/* ---------------- execution ---------------- */
// req: { table, method, select, filters, or, order, limit, offset, single, count, head, body, onConflict, ignoreDuplicates, returning }
export async function runRest(pg, uid, req) {
  await pg.ready;
  const c = new Compiler(pg.meta);
  const t = c.table(req.table);
  const a = c.alias();
  const method = String(req.method || 'GET').toUpperCase();
  const items = parseSelect(req.select ?? '*');
  const wantRows = method === 'GET' || req.returning;

  let sql, countSql = null;
  if (method === 'GET') {
    const where = c.where(t, a, req);
    const inner = c.innerFilters(t, a, items);
    const w = [where.replace(/^where /, ''), ...inner].filter(Boolean);
    const whereSql = w.length ? 'where ' + w.join(' and ') : '';
    if (req.count) {
      const cc = new Compiler(pg.meta); const ca = cc.alias();
      const cw = cc.where(t, ca, req);
      countSql = { sql: `select count(*)::int as n from public.${q(t.name)} ${ca} ${cw}`, params: cc.params };
    }
    sql = req.head ? null : `select ${c.projection(t, a, items)} from public.${q(t.name)} ${a} ${whereSql} ${c.orderBy(t, a, req)} ${c.limits(req)}`;
  } else if (method === 'POST') {
    const rows = Array.isArray(req.body) ? req.body : [req.body || {}];
    if (!rows.length) return { data: [], status: 201 };
    const colSet = [];
    for (const r of rows) for (const k of Object.keys(r || {})) if (!colSet.includes(k)) colSet.push(c.col(t, k));
    let ins;
    if (!colSet.length) ins = `insert into public.${q(t.name)} as ${a} default values`;
    else {
      const values = rows.map((r) => '(' + colSet.map((k) => (Object.prototype.hasOwnProperty.call(r, k) ? c.bind(r[k], t.cols.get(k)) : 'DEFAULT')).join(', ') + ')');
      ins = `insert into public.${q(t.name)} as ${a} (${colSet.map(q).join(', ')}) values ${values.join(', ')}`;
    }
    if (req.upsert) {
      const target = (req.onConflict ? String(req.onConflict).split(',').map((x) => c.col(t, x.trim())) : t.pk);
      if (!target.length) throw new RestError(400, 'PGRST100', 'Upsert needs a conflict target');
      const upd = colSet.filter((k) => !target.includes(k));
      ins += ` on conflict (${target.map(q).join(', ')}) ` + (req.ignoreDuplicates || !upd.length ? 'do nothing' : `do update set ${upd.map((k) => `${q(k)} = excluded.${q(k)}`).join(', ')}`);
    }
    sql = wantRows ? `with w as (${ins} returning ${a}.*) select ${c.projection(t, 'w', items)} from w` : ins;
  } else if (method === 'PATCH') {
    const body = req.body || {};
    const keys = Object.keys(body);
    if (!keys.length) throw new RestError(400, 'PGRST100', 'Nothing to update');
    const set = keys.map((k) => `${q(c.col(t, k))} = ${c.bind(body[k], t.cols.get(k))}`).join(', ');
    const where = c.where(t, a, req);
    if (!where) throw new RestError(400, '21000', 'UPDATE requires a WHERE clause');
    const up = `update public.${q(t.name)} ${a} set ${set} ${where}`;
    sql = wantRows ? `with w as (${up} returning ${a}.*) select ${c.projection(t, 'w', items)} from w` : up;
  } else if (method === 'DELETE') {
    const where = c.where(t, a, req);
    if (!where) throw new RestError(400, '21000', 'DELETE requires a WHERE clause');
    const del = `delete from public.${q(t.name)} ${a} ${where}`;
    sql = wantRows ? `with w as (${del} returning ${a}.*) select ${c.projection(t, 'w', items)} from w` : del;
  } else throw new RestError(405, 'PGRST000', 'Method not allowed');

  return pg.as(uid, async (tx) => {
    let rows = null, count = null;
    if (sql) {
      const r = await tx.query(sql, c.params);
      rows = r.rows;
      if (!wantRows && method !== 'GET') rows = null;
    }
    if (countSql) count = (await tx.query(countSql.sql, countSql.params)).rows[0]?.n ?? 0;
    let data = rows;
    if (req.head) data = null;
    else if (req.single && rows) {
      if (rows.length === 1) data = rows[0];
      else if (rows.length === 0 && req.single === 'maybe') data = null;
      else throw new RestError(406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned', `The result contains ${rows.length} rows`);
    }
    return { data, count, status: method === 'POST' ? 201 : method === 'GET' ? 200 : (wantRows ? 200 : 204) };
  });
}

// RPC: picks the overload whose argument names match, binds each argument with its declared type.
export async function runRpc(pg, uid, fn, args = {}, opts = {}) {
  await pg.ready;
  const cands = pg.meta.functions.get(String(fn));
  if (!cands) throw new RestError(404, 'PGRST202', `Could not find the function public.${fn}`);
  const keys = Object.keys(args || {});
  const f = cands.find((x) => keys.every((k) => x.args.has(k)) && (x.nargs - x.ndefaults) <= keys.length) ||
    cands.find((x) => keys.every((k) => x.args.has(k)));
  if (!f) throw new RestError(404, 'PGRST202', `Could not find the function public.${fn}(${keys.join(', ')})`);
  const c = new Compiler(pg.meta);
  const argSql = keys.map((k) => `${q(k)} => ${c.bind(args[k], f.args.get(k))}`).join(', ');
  const call = `public.${q(fn)}(${argSql})`;
  const scalar = !['record'].includes(f.ret) && !pg.meta.tables.has(f.ret);
  const sql = f.setof
    ? (scalar ? `select ${call} as v` : `select * from ${call}`)
    : (scalar ? `select ${call} as v` : `select * from ${call}`);
  return pg.as(uid, async (tx) => {
    const r = await tx.query(sql, c.params);
    let data;
    if (f.ret === 'void') data = null;
    else if (f.setof) data = scalar ? r.rows.map((x) => x.v) : r.rows;
    else data = scalar ? (r.rows[0]?.v ?? null) : (r.rows[0] ?? null);
    if (opts.single && Array.isArray(data)) {
      if (data.length !== 1 && !(opts.single === 'maybe' && data.length === 0)) throw new RestError(406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned');
      data = data[0] ?? null;
    }
    return { data, status: 200 };
  });
}

export function restErrorBody(e) {
  if (e instanceof RestError) return { status: e.status, body: { message: e.message, code: e.code, details: e.details, hint: null } };
  if (e instanceof HttpError) return { status: e.status, body: { message: e.message, code: 'PGRST000', details: null, hint: null } };
  if (e && e.code && typeof e.code === 'string' && e.severity) {
    // PostgreSQL error: map the common classes to HTTP like PostgREST does
    const status = e.code === '42501' ? 403 : e.code === '23505' ? 409 : e.code === '23503' ? 409 : e.code === 'P0001' ? 400
      : e.code.startsWith('22') || e.code.startsWith('23') ? 400 : e.code === '28000' ? 401 : e.code === '42883' || e.code === '42P01' ? 404 : 400;
    return { status, body: { message: e.message, code: e.code, details: e.detail || null, hint: e.hint || null } };
  }
  console.error('[antiplex] rest error', e);
  return { status: 500, body: { message: 'Internal error', code: 'PGRST000', details: null, hint: null } };
}
