-- NexChat: local shim for plain (non-Supabase) PostgreSQL 17.
-- Creates the minimum of what a Supabase project provides out of the box, so
-- schema.sql and announcements.sql can be applied to a local database for
-- testing. Safe to re-run. Do NOT run this on a real Supabase project.
--
--   psql -v ON_ERROR_STOP=1 -d nexchat_local -f local-shim.sql
--   psql -v ON_ERROR_STOP=1 -d nexchat_local -f schema.sql
--   psql -v ON_ERROR_STOP=1 -d nexchat_local -f announcements.sql
--
-- To act as a signed-in user in psql:
--   select set_config('request.jwt.claim.sub', '<user uuid>', false);
--   set role authenticated;

-- 1. API roles (cluster-wide; created once).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

-- 2. Extensions live in their own schema, as on Supabase.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
grant usage on schema extensions to anon, authenticated, service_role;

-- 3. auth schema: users table and auth.uid().
create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id                  uuid primary key default gen_random_uuid(),
  email               text,
  encrypted_password  text,
  created_at          timestamptz not null default now(),
  raw_user_meta_data  jsonb not null default '{}'::jsonb
);

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  -- PostgREST 10+ only sets request.jwt.claims (JSON); psql sessions can
  -- still use the older request.jwt.claim.sub setting.
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
  )::uuid;
$$;

grant execute on function auth.uid() to anon, authenticated, service_role;

-- 4. Realtime publication (Supabase creates it empty).
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

-- 5. Same default grants Supabase gives the API roles on public.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated, service_role;
alter default privileges in schema public grant usage, select on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

-- Verification: every column should read true.
select
  exists (select 1 from pg_roles where rolname = 'authenticated') as roles_ok,
  to_regclass('auth.users') is not null as auth_users_ok,
  to_regprocedure('auth.uid()') is not null as auth_uid_ok,
  exists (select 1 from pg_publication where pubname = 'supabase_realtime') as publication_ok,
  exists (select 1 from pg_extension where extname = 'pgcrypto') as pgcrypto_ok;

-- 6. Local sign-in service used by `nexen start-local` (Supabase Auth stand-in).
--    These columns/tables mirror what Supabase Auth keeps.
alter table auth.users add column if not exists last_sign_in_at timestamptz;
alter table auth.users add column if not exists updated_at timestamptz not null default now();
create unique index if not exists auth_users_email_idx on auth.users (lower(email));

create table if not exists auth.refresh_tokens (
  token       text primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  revoked     boolean not null default false
);
create index if not exists auth_refresh_tokens_user_idx on auth.refresh_tokens (user_id);

create or replace function auth.role()
returns text language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
  );
$$;
create or replace function auth.jwt()
returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;
grant execute on function auth.role(), auth.jwt() to anon, authenticated, service_role;

-- PostgREST logs in as `authenticator` and switches to anon/authenticated/
-- service_role per request. setup-local.sh sets its password.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    create role authenticator login noinherit;
  end if;
end $$;
grant anon, authenticated, service_role to authenticator;

-- Sign-in helpers. Only service_role (Nexen itself) may call them; the
-- browser can never reach this schema.
create schema if not exists nexen_auth;
revoke all on schema nexen_auth from public;
grant usage on schema nexen_auth to service_role;

create or replace function nexen_auth.user_json(u auth.users)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', u.id, 'aud', 'authenticated', 'role', 'authenticated', 'email', u.email,
    'email_confirmed_at', u.created_at, 'confirmed_at', u.created_at,
    'created_at', u.created_at, 'updated_at', u.updated_at, 'last_sign_in_at', u.last_sign_in_at,
    'user_metadata', u.raw_user_meta_data,
    'app_metadata', jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
    'identities', '[]'::jsonb);
$$;

create or replace function nexen_auth.sign_up(p_email text, p_password text, p_meta jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u auth.users;
begin
  if p_email is null or p_email !~ '^[^@\s]+@[^@\s]+$' then raise exception 'invalid_email'; end if;
  if p_password is null or length(p_password) < 8 or length(p_password) > 1024 then raise exception 'weak_password'; end if;
  if exists (select 1 from auth.users where lower(email) = lower(p_email)) then raise exception 'user_already_exists'; end if;
  insert into auth.users (email, encrypted_password, raw_user_meta_data, last_sign_in_at)
  values (lower(p_email), extensions.crypt(p_password, extensions.gen_salt('bf', 10)), coalesce(p_meta, '{}'), now())
  returning * into u;
  return nexen_auth.user_json(u);
end $$;

create or replace function nexen_auth.sign_in(p_email text, p_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u auth.users;
begin
  select * into u from auth.users where lower(email) = lower(p_email);
  -- Compare against a dummy hash when the account is missing, so timing
  -- doesn't reveal which usernames exist.
  if u.id is null then
    perform extensions.crypt(coalesce(p_password, ''), '$2a$10$abcdefghijklmnopqrstuu');
    return null;
  end if;
  if u.encrypted_password is null or extensions.crypt(coalesce(p_password, ''), u.encrypted_password) <> u.encrypted_password then
    return null;
  end if;
  update auth.users set last_sign_in_at = now() where id = u.id returning * into u;
  return nexen_auth.user_json(u);
end $$;

create or replace function nexen_auth.get_user(p_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select nexen_auth.user_json(u) from auth.users u where u.id = p_id;
$$;

create or replace function nexen_auth.set_password(p_id uuid, p_password text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u auth.users;
begin
  if p_password is null or length(p_password) < 8 or length(p_password) > 1024 then raise exception 'weak_password'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf', 10)), updated_at = now()
  where id = p_id returning * into u;
  if u.id is null then raise exception 'user_not_found'; end if;
  -- A password change signs out every other session.
  update auth.refresh_tokens set revoked = true where user_id = p_id;
  return nexen_auth.user_json(u);
end $$;

create or replace function nexen_auth.issue_refresh(p_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare t text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  insert into auth.refresh_tokens (token, user_id) values (t, p_id);
  return t;
end $$;

-- Rotating refresh: the old token is revoked and a new one returned.
create or replace function nexen_auth.use_refresh(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r auth.refresh_tokens; u auth.users;
begin
  update auth.refresh_tokens set revoked = true
  where token = p_token and not revoked and created_at > now() - interval '30 days'
  returning * into r;
  if r.token is null then return null; end if;
  select * into u from auth.users where id = r.user_id;
  if u.id is null then return null; end if;
  return jsonb_build_object('user', nexen_auth.user_json(u), 'refresh_token', nexen_auth.issue_refresh(u.id));
end $$;

create or replace function nexen_auth.sign_out(p_id uuid)
returns void language sql security definer set search_path = '' as $$
  update auth.refresh_tokens set revoked = true where user_id = p_id;
$$;

-- Promote an account to platform Owner (used by `nexen start-local` setup).
-- (plpgsql so this file can run before schema.sql creates public.profiles.)
create or replace function nexen_auth.make_owner(p_username text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  update public.profiles set platform_role = 'owner', is_platform_admin = true
  where lower(username) = lower(p_username) returning id into v;
  return v;
end $$;

create or replace function nexen_auth.owner_name()
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  return (select username from public.profiles where platform_role = 'owner' order by created_at limit 1);
end $$;

revoke all on all functions in schema nexen_auth from public, anon, authenticated;
grant execute on all functions in schema nexen_auth to service_role;

