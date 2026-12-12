-- Antiplex realtime: every table in the supabase_realtime publication gets a row trigger that sends
-- the change to the server over NOTIFY (delivered at commit). The server then checks, per
-- subscriber, that the row is visible to them under RLS before forwarding it. Safe to re-run.

create or replace function antiplex.rt_notify()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) end;
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) end;
  v_msg text;
begin
  v_msg := jsonb_build_object('t', tg_table_name, 'e', tg_op, 'at', now(), 'new', v_new, 'old', v_old)::text;
  -- NOTIFY payloads are limited to 8000 bytes: big rows are re-read by the server.
  if octet_length(v_msg) > 7800 then
    v_msg := jsonb_build_object('t', tg_table_name, 'e', tg_op, 'at', now(), 'big', true,
      'new', case when v_new is not null then (select jsonb_object_agg(k, v_new -> k) from unnest(antiplex.rt_keys(tg_table_name)) k) end,
      'old', case when v_old is not null then (select jsonb_object_agg(k, v_old -> k) from unnest(antiplex.rt_keys(tg_table_name)) k) end)::text;
  end if;
  perform pg_notify('antiplex_rt', v_msg);
  return null;
end $$;

-- primary-key + foreign-key columns of a table (all a DELETE event is allowed to reveal)
create or replace function antiplex.rt_keys(p_table text)
returns text[]
language sql
stable
as $$
  select coalesce(array_agg(distinct a.attname::text), '{}')
  from pg_constraint x
  join pg_class c on c.oid = x.conrelid
  join pg_namespace s on s.oid = c.relnamespace
  cross join lateral unnest(x.conkey) k(n)
  join pg_attribute a on a.attrelid = c.oid and a.attnum = k.n
  where s.nspname = 'public' and c.relname = p_table and x.contype in ('p', 'f');
$$;

do $$
declare
  t text;
begin
  for t in select tablename from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' loop
    execute format('drop trigger if exists antiplex_rt on public.%I', t);
    execute format('create trigger antiplex_rt after insert or update or delete on public.%I for each row execute function antiplex.rt_notify()', t);
  end loop;
end $$;
