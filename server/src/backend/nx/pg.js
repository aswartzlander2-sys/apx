// Antiplex social/chat database: an embedded PostgreSQL (PGlite, WebAssembly — nothing to install)
// that runs the NexChat schema unchanged: tables, row-level security, triggers and RPCs. Every
// request runs inside its own transaction as the Postgres role `authenticated` (or `anon`) with the
// caller's id in request.jwt.claims, so auth.uid() and every RLS policy behave like on Supabase.
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { APP_ROOT } from '../../lib/config.js';

const SQL_DIR = path.join(APP_ROOT, 'server', 'sql');

export class Pg {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'pg');
    this.ready = this.#open();
    this.meta = null; // catalog: tables, columns, foreign keys, functions
  }

  async #open() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const t0 = Date.now();
    this.db = await PGlite.create({ dataDir: this.dir, extensions: { pgcrypto } });
    await this.#migrate();
    await this.loadMeta();
    console.log(`[antiplex] database ready in ${Date.now() - t0} ms`);
    return this;
  }

  // Each SQL file runs once, in name order; a file's checksum is remembered so an edited file
  // re-runs (all files are written to be safely re-runnable).
  async #migrate() {
    await this.db.exec(`create schema if not exists antiplex;
      create table if not exists antiplex.migrations (name text primary key, sum text not null, at timestamptz not null default now())`);
    const done = new Map((await this.db.query('select name, sum from antiplex.migrations')).rows.map((r) => [r.name, r.sum]));
    const files = fs.readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql')).sort();
    const { createHash } = await import('node:crypto');
    for (const f of files) {
      const sql = fs.readFileSync(path.join(SQL_DIR, f), 'utf8');
      const sum = createHash('sha256').update(sql).digest('hex').slice(0, 16);
      if (done.get(f) === sum) continue;
      try {
        await this.db.exec(sql);
      } catch (e) {
        throw new Error(`Database setup failed in ${f}: ${e.message}${e.where ? ' (' + e.where.split('\n')[0] + ')' : ''}`);
      }
      await this.db.query('insert into antiplex.migrations (name, sum) values ($1, $2) on conflict (name) do update set sum = excluded.sum, at = now()', [f, sum]);
      console.log(`[antiplex] applied ${f}`);
    }
  }

  // Reads the catalog once: which tables/columns exist, their types, primary keys, foreign keys
  // (for PostgREST-style embedding) and the RPC argument types.
  async loadMeta() {
    const cols = await this.db.query(`
      select c.relname as t, a.attname as col, format_type(a.atttypid, a.atttypmod) as type, a.attnum as n
      from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace s on s.oid = c.relnamespace
      where s.nspname = 'public' and c.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped
      order by c.relname, a.attnum`);
    const tables = new Map();
    for (const r of cols.rows) {
      if (!tables.has(r.t)) tables.set(r.t, { name: r.t, cols: new Map(), pk: [] });
      tables.get(r.t).cols.set(r.col, r.type);
    }
    const pks = await this.db.query(`
      select c.relname as t, array_agg(a.attname order by k.ord) as cols
      from pg_constraint x join pg_class c on c.oid = x.conrelid join pg_namespace s on s.oid = c.relnamespace
      cross join lateral unnest(x.conkey) with ordinality k(attnum, ord)
      join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
      where s.nspname = 'public' and x.contype = 'p' group by c.relname, x.conname`);
    for (const r of pks.rows) if (tables.has(r.t)) tables.get(r.t).pk = r.cols;
    const fks = await this.db.query(`
      select x.conname as name, c.relname as t, f.relname as ft,
             array(select a.attname from unnest(x.conkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = x.conrelid and a.attnum = k.n order by k.o) as cols,
             array(select a.attname from unnest(x.confkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = x.confrelid and a.attnum = k.n order by k.o) as fcols
      from pg_constraint x join pg_class c on c.oid = x.conrelid join pg_class f on f.oid = x.confrelid
      join pg_namespace s on s.oid = c.relnamespace join pg_namespace fs on fs.oid = f.relnamespace
      where x.contype = 'f' and s.nspname = 'public' and fs.nspname = 'public'`);
    const fns = await this.db.query(`
      select p.proname as name, p.proretset as setof, format_type(p.prorettype, null) as ret,
             coalesce(p.proargnames, '{}') as argnames,
             array(select format_type(t, null) from unnest(p.proargtypes) t) as argtypes,
             p.pronargs as nargs, p.pronargdefaults as ndefaults
      from pg_proc p join pg_namespace s on s.oid = p.pronamespace
      where s.nspname = 'public' and p.prokind = 'f'`);
    const functions = new Map();
    for (const f of fns.rows) {
      const args = new Map();
      f.argtypes.forEach((t, i) => args.set(f.argnames[i], t));
      const list = functions.get(f.name) || [];
      list.push({ ...f, args });
      functions.set(f.name, list);
    }
    this.meta = { tables, fks: fks.rows, functions };
  }

  // Runs fn(tx) in a transaction as the given user (null = anon). Raw superuser access is only
  // used by the server itself through .admin().
  async as(uid, fn) {
    await this.ready;
    return this.db.transaction(async (tx) => {
      const role = uid ? 'authenticated' : 'anon';
      await tx.query(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)`,
        [role, JSON.stringify(uid ? { sub: uid, role } : { role })]);
      return fn(tx);
    });
  }

  async admin(sql, params) { await this.ready; return this.db.query(sql, params); }
  async adminTx(fn) { await this.ready; return this.db.transaction(fn); }
  async listen(channel, cb) { await this.ready; return this.db.listen(channel, cb); }
  async close() { try { await this.db?.close(); } catch { /* ignore */ } }
}

// JSON-safe copy of a result row (bigint -> number/string, Date -> ISO).
export function jsonSafe(v) {
  return JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? (Number.isSafeInteger(Number(x)) ? Number(x) : x.toString()) : x)));
}

// PostgreSQL error -> PostgREST-style error body.
export function pgError(e) {
  return { message: e.message || 'Database error', code: e.code || 'PGRST000', details: e.detail || null, hint: e.hint || null };
}
