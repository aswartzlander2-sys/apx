-- NexChat: storage groups and endpoints (Admin -> Storage endpoints).
-- Paste into Supabase -> SQL editor -> Run, after schema.sql. Safe to re-run.
--
-- A group is one storage (e.g. one bucket) with a capacity. Its endpoints are
-- mirrors of that same storage, each with its own login, so a group's usage
-- is counted once: the latest measurement of any endpoint, plus files
-- uploaded after that measurement. When a group is full, uploads move on to
-- the next group in order.
--
-- Every function requires the "Manage storage endpoints" staff permission
-- (the Owner always has it). Endpoint passwords are returned to those staff
-- only, because the admin page tests and measures endpoints from the browser.

-- Requires schema.sql (tables, nx_staff_can, nx_storage_group_used).

create or replace function public.nx_storage_require_admin()
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.nx_staff_can(auth.uid(), 'manage_storage_endpoints') then
    raise exception 'You need the Manage storage endpoints permission.' using errcode = '42501';
  end if;
end $$;

create or replace function public.storage_admin_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.nx_storage_require_admin();
  return jsonb_build_object(
    'category', coalesce((select category from public.storage_settings limit 1), 'nexchats-us1'),
    'cdn', (select cdn from public.storage_settings limit 1),
    'configured', exists (select 1 from public.storage_settings),
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', g.id, 'name', g.name,
               'capacity_bytes', g.capacity_bytes,
               'capacity_gb', round(g.capacity_bytes / 1073741824.0, 2),
               'used_bytes', public.nx_storage_group_used(g.id),
               'measured_at', (select max(e.measured_at) from public.storage_endpoints e where e.group_id = g.id),
               'endpoints', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', e.id, 'name', e.name, 'base_url', e.base_url,
                          'username', e.username, 'password', e.password,
                          'baseline_bytes', e.baseline_bytes, 'measured_at', e.measured_at)
                        order by e.position, e.created_at)
                 from public.storage_endpoints e where e.group_id = g.id), '[]'::jsonb))
             order by g.position, g.created_at)
      from public.storage_groups g), '[]'::jsonb)
  );
end $$;

create or replace function public.storage_admin_save_group(p_id uuid, p_name text, p_capacity_gb numeric)
returns uuid
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_name text := btrim(coalesce(p_name, ''));
begin
  perform public.nx_storage_require_admin();
  if char_length(v_name) not between 1 and 60 then
    raise exception 'Group names are 1-60 characters.' using errcode = '22023';
  end if;
  if p_capacity_gb is null or p_capacity_gb <= 0 or p_capacity_gb > 1000000 then
    raise exception 'Capacity must be more than 0 GB.' using errcode = '22023';
  end if;
  if p_id is null then
    insert into public.storage_groups (name, capacity_bytes, position)
    values (v_name, (p_capacity_gb * 1073741824)::bigint,
            coalesce((select max(position) + 1 from public.storage_groups), 0))
    returning id into v_id;
  else
    update public.storage_groups set name = v_name, capacity_bytes = (p_capacity_gb * 1073741824)::bigint
    where id = p_id returning id into v_id;
    if v_id is null then raise exception 'That group no longer exists.' using errcode = 'P0002'; end if;
  end if;
  perform public.nx_audit('storage_group_saved', null, jsonb_build_object('group', v_id, 'name', v_name, 'capacity_gb', p_capacity_gb));
  return v_id;
end $$;

create or replace function public.storage_admin_save_endpoint(
  p_id uuid, p_group uuid, p_name text, p_base_url text, p_username text, p_password text)
returns uuid
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_url text := rtrim(btrim(coalesce(p_base_url, '')), '/');
begin
  perform public.nx_storage_require_admin();
  if not exists (select 1 from public.storage_groups where id = p_group) then
    raise exception 'That group no longer exists.' using errcode = 'P0002';
  end if;
  if char_length(v_name) not between 1 and 60 then
    raise exception 'Endpoint names are 1-60 characters.' using errcode = '22023';
  end if;
  if v_url !~ '^https?://[^\s/?#@]+(/[^\s?#]*)?$' or char_length(v_url) > 300 then
    raise exception 'Enter the endpoint address, for example https://s3.example.com.' using errcode = '22023';
  end if;
  if char_length(coalesce(p_username, '')) > 200 or char_length(coalesce(p_password, '')) > 500 then
    raise exception 'That login is too long.' using errcode = '22023';
  end if;
  if p_id is null then
    if coalesce(p_password, '') = '' then
      raise exception 'Enter the password for this endpoint.' using errcode = '22023';
    end if;
    insert into public.storage_endpoints (group_id, name, base_url, username, password, position)
    values (p_group, v_name, v_url, nullif(btrim(coalesce(p_username, '')), ''), p_password,
            coalesce((select max(position) + 1 from public.storage_endpoints where group_id = p_group), 0))
    returning id into v_id;
  else
    -- A blank password keeps the current one.
    update public.storage_endpoints
       set group_id = p_group, name = v_name, base_url = v_url,
           username = nullif(btrim(coalesce(p_username, '')), ''),
           password = coalesce(nullif(p_password, ''), password)
     where id = p_id returning id into v_id;
    if v_id is null then raise exception 'That endpoint no longer exists.' using errcode = 'P0002'; end if;
  end if;
  -- Never write the password into the audit log.
  perform public.nx_audit('storage_endpoint_saved', null, jsonb_build_object('endpoint', v_id, 'name', v_name, 'base_url', v_url));
  return v_id;
end $$;

create or replace function public.storage_admin_delete_group(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare v_name text;
begin
  perform public.nx_storage_require_admin();
  -- Stored files keep their keys; storage_objects.group_id is set to null.
  delete from public.storage_groups where id = p_id returning name into v_name;
  if v_name is null then raise exception 'That group no longer exists.' using errcode = 'P0002'; end if;
  perform public.nx_audit('storage_group_deleted', null, jsonb_build_object('group', p_id, 'name', v_name));
end $$;

create or replace function public.storage_admin_delete_endpoint(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare v_name text;
begin
  perform public.nx_storage_require_admin();
  delete from public.storage_endpoints where id = p_id returning name into v_name;
  if v_name is null then raise exception 'That endpoint no longer exists.' using errcode = 'P0002'; end if;
  perform public.nx_audit('storage_endpoint_deleted', null, jsonb_build_object('endpoint', p_id, 'name', v_name));
end $$;

-- p_ids is the full new order; ids not listed keep their relative order after them.
create or replace function public.storage_admin_reorder_groups(p_ids uuid[])
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform public.nx_storage_require_admin();
  update public.storage_groups g set position = o.n - 1
  from unnest(coalesce(p_ids, '{}')) with ordinality as o(id, n) where g.id = o.id;
end $$;

create or replace function public.storage_admin_reorder_endpoints(p_ids uuid[])
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform public.nx_storage_require_admin();
  update public.storage_endpoints e set position = o.n - 1
  from unnest(coalesce(p_ids, '{}')) with ordinality as o(id, n) where e.id = o.id;
end $$;

create or replace function public.storage_admin_set_category(p_category text, p_cdn text)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_cat text := lower(btrim(coalesce(p_category, '')));
  v_cdn text := nullif(lower(btrim(coalesce(p_cdn, ''))), '');
begin
  perform public.nx_storage_require_admin();
  if v_cat !~ '^[a-z0-9][a-z0-9_-]{0,62}$' then
    raise exception 'Categories are lowercase letters, numbers, dashes and underscores.' using errcode = '22023';
  end if;
  if v_cdn is not null and v_cdn !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' then
    raise exception 'The CDN must be a host name, like d1234.cloudfront.net.' using errcode = '22023';
  end if;
  insert into public.storage_settings (id, category, cdn) values (true, v_cat, v_cdn)
  on conflict (id) do update set category = excluded.category, cdn = excluded.cdn;
  perform public.nx_audit('storage_category_set', null, jsonb_build_object('category', v_cat, 'cdn', v_cdn));
end $$;

-- Record a measurement of how much the endpoint's storage already holds.
create or replace function public.storage_admin_set_baseline(p_endpoint uuid, p_measured bigint)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  perform public.nx_storage_require_admin();
  if p_measured is null or p_measured < 0 then
    raise exception 'Invalid measurement.' using errcode = '22023';
  end if;
  update public.storage_endpoints set baseline_bytes = p_measured, measured_at = now() where id = p_endpoint;
  if not found then raise exception 'That endpoint no longer exists.' using errcode = 'P0002'; end if;
end $$;

revoke all on function public.nx_storage_require_admin() from public, anon;
revoke all on function public.storage_admin_list(), public.storage_admin_save_group(uuid, text, numeric),
  public.storage_admin_save_endpoint(uuid, uuid, text, text, text, text), public.storage_admin_delete_group(uuid),
  public.storage_admin_delete_endpoint(uuid), public.storage_admin_reorder_groups(uuid[]),
  public.storage_admin_reorder_endpoints(uuid[]), public.storage_admin_set_category(text, text),
  public.storage_admin_set_baseline(uuid, bigint) from public, anon;
grant execute on function public.nx_storage_require_admin(),
  public.storage_admin_list(), public.storage_admin_save_group(uuid, text, numeric),
  public.storage_admin_save_endpoint(uuid, uuid, text, text, text, text), public.storage_admin_delete_group(uuid),
  public.storage_admin_delete_endpoint(uuid), public.storage_admin_reorder_groups(uuid[]),
  public.storage_admin_reorder_endpoints(uuid[]), public.storage_admin_set_category(text, text),
  public.storage_admin_set_baseline(uuid, bigint) to authenticated;

-- Verification: every column should read true.
select
  to_regprocedure('public.storage_admin_list()') is not null as list_fn,
  to_regprocedure('public.storage_admin_save_endpoint(uuid,uuid,text,text,text,text)') is not null as save_endpoint_fn,
  to_regprocedure('public.storage_admin_set_baseline(uuid,bigint)') is not null as baseline_fn,
  exists (select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'storage_endpoints' and column_name = 'measured_at') as measured_at_column;
