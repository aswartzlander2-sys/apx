-- NexChat: full backend schema (tables, RLS, RPCs, realtime).
-- Paste into Supabase -> SQL editor -> Run. Safe to re-run.
--
-- Reconstructed from how the web app (assets/js, assets/app) uses the
-- database; see SCHEMA-NOTES.md for what is confirmed vs inferred.
-- Run this first, then announcements.sql (it needs profiles.is_platform_admin).
--
-- Server permission bits (assets/app/nx-server.js):
--   1 VIEW  2 SEND  4 MANAGE_MESSAGES  8 MANAGE_CHANNELS  16 MANAGE_ROLES
--   32 KICK  64 BAN  128 MANAGE_SERVER  256 INVITE  512 CONNECT  1024 SPEAK
--   2048 VIDEO  16384 NICK  65536 ADMIN
-- Platform ranks: owner 3 > sudo 2 > admin 1 > user 0.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- =====================================================================
-- 1. Tables
-- =====================================================================

-- Random invite code (no table access, so it can be a column default).
create or replace function public.nx_random_code(p_len int default 8)
returns text
language sql
volatile
set search_path = public
as $$
  select string_agg(substr('abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 55)::int, 1), '')
  from generate_series(1, greatest(p_len, 4));
$$;

create table if not exists public.profiles (
  id                 uuid primary key references auth.users(id) on delete cascade,
  username           text not null check (username ~ '^[A-Za-z0-9_.]{2,32}$'),
  display_name       text check (char_length(display_name) <= 64),
  bio                text check (char_length(bio) <= 1000),
  custom_status      text check (char_length(custom_status) <= 128),
  status             text not null default 'online' check (status in ('online', 'idle', 'dnd', 'invisible')),
  avatar_url         text,
  banner_url         text,
  banner_gif_url     text,
  accent_color       text,
  theme              jsonb not null default '{}'::jsonb,
  is_nitro           boolean not null default false,
  nitro_since        timestamptz,
  platform_role      text check (platform_role in ('owner', 'sudo', 'admin')),
  is_platform_admin  boolean not null default false,
  is_banned          boolean not null default false,
  ban_reason         text,
  timeout_until      timestamptz,
  drive_quota_gb     int not null default 5 check (drive_quota_gb between 1 and 2048),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create unique index if not exists profiles_username_lower_idx on public.profiles (lower(username));
create index if not exists profiles_created_idx on public.profiles (created_at desc);

create table if not exists public.servers (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (char_length(btrim(name)) between 1 and 100),
  description  text check (char_length(description) <= 1000),
  icon_url     text,
  banner_url   text,
  theme        jsonb not null default '{}'::jsonb,
  owner_id     uuid not null references public.profiles(id) on delete cascade,
  created_at   timestamptz not null default now()
);
create index if not exists servers_owner_idx on public.servers (owner_id);

create table if not exists public.server_members (
  server_id  uuid not null references public.servers(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  nickname   text check (char_length(nickname) <= 32),
  joined_at  timestamptz not null default now(),
  primary key (server_id, user_id)
);
create index if not exists server_members_user_idx on public.server_members (user_id);

create table if not exists public.roles (
  id           uuid primary key default gen_random_uuid(),
  server_id    uuid not null references public.servers(id) on delete cascade,
  name         text not null check (char_length(btrim(name)) between 1 and 100),
  color        text default '#99AAB5',
  icon_url     text,
  permissions  bigint not null default 1795,
  position     int not null default 0,
  is_default   boolean not null default false,
  created_at   timestamptz not null default now(),
  unique (id, server_id)
);
create index if not exists roles_server_idx on public.roles (server_id);
create unique index if not exists roles_one_default_idx on public.roles (server_id) where is_default;

create table if not exists public.member_roles (
  server_id   uuid not null,
  user_id     uuid not null,
  role_id     uuid not null,
  created_at  timestamptz not null default now(),
  primary key (role_id, user_id),
  foreign key (server_id, user_id) references public.server_members(server_id, user_id) on delete cascade,
  foreign key (role_id, server_id) references public.roles(id, server_id) on delete cascade
);
-- Plain FKs as well, so PostgREST can embed roles(...) / profiles(...).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'member_roles_role_id_fkey') then
    alter table public.member_roles add constraint member_roles_role_id_fkey foreign key (role_id) references public.roles(id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'member_roles_user_id_fkey') then
    alter table public.member_roles add constraint member_roles_user_id_fkey foreign key (user_id) references public.profiles(id) on delete cascade;
  end if;
end $$;
create index if not exists member_roles_server_user_idx on public.member_roles (server_id, user_id);

create table if not exists public.channels (
  id          uuid primary key default gen_random_uuid(),
  server_id   uuid not null references public.servers(id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 100),
  type        text not null default 'text' check (type in ('text', 'voice', 'announcement', 'stage', 'category')),
  topic       text check (char_length(topic) <= 1024),
  parent_id   uuid references public.channels(id) on delete set null,
  position    int not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists channels_server_idx on public.channels (server_id, position);

create table if not exists public.messages (
  id           uuid primary key default gen_random_uuid(),
  channel_id   uuid not null references public.channels(id) on delete cascade,
  author_id    uuid references public.profiles(id) on delete set null default auth.uid(),
  content      text check (char_length(content) <= 4000),
  reply_to_id  uuid references public.messages(id) on delete set null,
  is_pinned    boolean not null default false,
  edited_at    timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists messages_channel_created_idx on public.messages (channel_id, created_at desc);
create index if not exists messages_pinned_idx on public.messages (channel_id) where is_pinned;

create table if not exists public.message_attachments (
  id          uuid primary key default gen_random_uuid(),
  message_id  uuid not null references public.messages(id) on delete cascade,
  url         text not null,
  file_name   text,
  file_size   bigint,
  mime_type   text,
  width       int,
  height      int,
  position    int not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists message_attachments_msg_idx on public.message_attachments (message_id, position);

create table if not exists public.message_reactions (
  message_id  uuid not null references public.messages(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  emoji       text not null check (char_length(emoji) between 1 and 64),
  created_at  timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

create table if not exists public.invites (
  id          uuid primary key default gen_random_uuid(),
  code        text not null default public.nx_random_code(8),
  server_id   uuid not null references public.servers(id) on delete cascade,
  created_by  uuid references public.profiles(id) on delete set null default auth.uid(),
  uses        int not null default 0,
  max_uses    int check (max_uses is null or max_uses > 0),
  expires_at  timestamptz,
  custom      boolean not null default false,
  created_at  timestamptz not null default now(),
  check (code ~ '^[A-Za-z0-9-]{3,32}$')
);
create unique index if not exists invites_code_lower_idx on public.invites (lower(code));
create index if not exists invites_server_idx on public.invites (server_id, created_at desc);

create table if not exists public.server_bans (
  server_id   uuid not null references public.servers(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  reason      text check (char_length(reason) <= 500),
  banned_by   uuid references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (server_id, user_id)
);

create table if not exists public.voice_sessions (
  channel_id         uuid not null references public.channels(id) on delete cascade,
  user_id            uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  server_id          uuid not null references public.servers(id) on delete cascade,
  is_muted           boolean not null default false,
  is_deafened        boolean not null default false,
  is_camera_on       boolean not null default false,
  is_screen_sharing  boolean not null default false,
  joined_at          timestamptz not null default now(),
  primary key (channel_id, user_id)
);
create index if not exists voice_sessions_server_idx on public.voice_sessions (server_id);

-- Per-user read state for channels (nx_mark_channel_read / nx_channel_unreads).
create table if not exists public.channel_reads (
  user_id       uuid not null references public.profiles(id) on delete cascade,
  channel_id    uuid not null references public.channels(id) on delete cascade,
  last_read_at  timestamptz not null default now(),
  primary key (user_id, channel_id)
);

-- Direct messages ------------------------------------------------------
create table if not exists public.dm_conversations (
  id               uuid primary key default gen_random_uuid(),
  is_group         boolean not null default false,
  name             text check (char_length(name) <= 60),
  created_by       uuid references public.profiles(id) on delete set null,
  created_at       timestamptz not null default now(),
  last_message_at  timestamptz
);

create table if not exists public.dm_participants (
  conversation_id  uuid not null references public.dm_conversations(id) on delete cascade,
  user_id          uuid not null references public.profiles(id) on delete cascade,
  joined_at        timestamptz not null default now(),
  last_read_at     timestamptz,
  primary key (conversation_id, user_id)
);
create index if not exists dm_participants_user_idx on public.dm_participants (user_id);

create table if not exists public.dm_messages (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid not null references public.dm_conversations(id) on delete cascade,
  author_id        uuid references public.profiles(id) on delete set null default auth.uid(),
  content          text check (char_length(content) <= 4000),
  reply_to_id      uuid references public.dm_messages(id) on delete set null,
  is_pinned        boolean not null default false,
  edited_at        timestamptz,
  created_at       timestamptz not null default now()
);
create index if not exists dm_messages_conv_created_idx on public.dm_messages (conversation_id, created_at desc);

create table if not exists public.dm_message_attachments (
  id          uuid primary key default gen_random_uuid(),
  message_id  uuid not null references public.dm_messages(id) on delete cascade,
  url         text not null,
  file_name   text,
  file_size   bigint,
  mime_type   text,
  width       int,
  height      int,
  position    int not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists dm_message_attachments_msg_idx on public.dm_message_attachments (message_id, position);

create table if not exists public.dm_message_reactions (
  message_id  uuid not null references public.dm_messages(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  emoji       text not null check (char_length(emoji) between 1 and 64),
  created_at  timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

-- Social ---------------------------------------------------------------
create table if not exists public.friendships (
  user_id     uuid not null references public.profiles(id) on delete cascade,
  friend_id   uuid not null references public.profiles(id) on delete cascade,
  status      text not null default 'pending' check (status in ('pending', 'accepted')),
  created_at  timestamptz not null default now(),
  primary key (user_id, friend_id),
  check (user_id <> friend_id)
);
create index if not exists friendships_friend_idx on public.friendships (friend_id);

create table if not exists public.blocked_users (
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  blocked_id  uuid not null references public.profiles(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, blocked_id),
  check (user_id <> blocked_id)
);

-- Platform staff -------------------------------------------------------
create table if not exists public.platform_role_perms (
  role     text not null check (role in ('owner', 'sudo', 'admin')),
  perm     text not null,
  allowed  boolean not null,
  primary key (role, perm)
);

create table if not exists public.admin_audit (
  id          uuid primary key default gen_random_uuid(),
  actor_id    uuid references public.profiles(id) on delete set null,
  action      text not null,
  target_id   uuid,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists admin_audit_created_idx on public.admin_audit (created_at desc);
create index if not exists admin_audit_action_idx on public.admin_audit (action, created_at desc);

create table if not exists public.nitro_requests (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  message      text check (char_length(message) <= 1000),
  status       text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  review_note  text,
  reviewed_by  uuid references public.profiles(id) on delete set null,
  reviewed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_nitro_requests_one_pending on public.nitro_requests (user_id) where status = 'pending';

create table if not exists public.ban_appeals (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  message      text not null check (char_length(message) between 10 and 2000),
  status       text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  review_note  text,
  reviewed_by  uuid references public.profiles(id) on delete set null,
  reviewed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_ban_appeals_one_pending on public.ban_appeals (user_id) where status = 'pending';

create table if not exists public.rank_requests (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  role         text not null check (role in ('admin', 'sudo')),
  reason       text check (char_length(reason) <= 1000),
  status       text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'cancelled')),
  review_note  text,
  reviewed_by  uuid references public.profiles(id) on delete set null,
  reviewed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_rank_requests_one_pending on public.rank_requests (user_id) where status = 'pending';

create table if not exists public.storage_requests (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  requested_gb  int not null check (requested_gb between 1 and 2048),
  reason        text check (char_length(reason) <= 1000),
  status        text not null default 'pending' check (status in ('pending', 'approved', 'denied')),
  review_note   text,
  reviewed_by   uuid references public.profiles(id) on delete set null,
  reviewed_at   timestamptz,
  created_at    timestamptz not null default now()
);
create unique index if not exists idx_storage_requests_one_pending on public.storage_requests (user_id) where status = 'pending';

-- Drive (vault) keys: one AES key per user, readable only by that user.
create table if not exists public.user_vault_keys (
  user_id     uuid primary key references public.profiles(id) on delete cascade default auth.uid(),
  key         text not null,
  created_at  timestamptz not null default now()
);

-- Storage groups / endpoints / object index (cloudgate.js) -------------
create table if not exists public.storage_settings (
  id        boolean primary key default true check (id),
  category  text not null default 'nexchats-us1' check (category ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  cdn       text
);

create table if not exists public.storage_groups (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  capacity_bytes  bigint not null default 0,
  position        int not null default 0,
  created_at      timestamptz not null default now()
);

create table if not exists public.storage_endpoints (
  id              uuid primary key default gen_random_uuid(),
  group_id        uuid not null references public.storage_groups(id) on delete cascade,
  name            text not null,
  base_url        text not null,
  username        text,
  password        text,
  baseline_bytes  bigint not null default 0,
  position        int not null default 0,
  created_at      timestamptz not null default now()
);
alter table public.storage_endpoints add column if not exists measured_at timestamptz;

create table if not exists public.storage_objects (
  key          text primary key,
  group_id     uuid references public.storage_groups(id) on delete set null,
  endpoint_id  uuid references public.storage_endpoints(id) on delete set null,
  size         bigint not null default 0,
  owner_id     uuid references public.profiles(id) on delete set null default auth.uid(),
  created_at   timestamptz not null default now()
);
create index if not exists storage_objects_group_idx on public.storage_objects (group_id);

-- =====================================================================
-- 2. Helper functions (security definer: used inside RLS policies)
-- =====================================================================

create or replace function public.nx_uid()
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '28000';
  end if;
  return auth.uid();
end $$;

create or replace function public.nx_rank(p_user uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select case p.platform_role when 'owner' then 3 when 'sudo' then 2 when 'admin' then 1
                else case when p.is_platform_admin then 1 else 0 end end
    from public.profiles p where p.id = p_user), 0);
$$;

-- Does platform staff member p_user have power p_perm (platform_role_perms)?
create or replace function public.nx_staff_can(p_user uuid, p_perm text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.nx_rank(p_user) = 0 then false
    when public.nx_rank(p_user) = 3 then true  -- the Owner always has every permission
    else coalesce(
      (select allowed from public.platform_role_perms
        where role = (case public.nx_rank(p_user) when 2 then 'sudo' else 'admin' end) and perm = p_perm),
      public.nx_rank(p_user) = 2
        or p_perm in ('ban_users', 'post_announcements', 'review_appeals', 'manage_storage'))
  end;
$$;

create or replace function public.nx_can(p_perm text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.nx_staff_can(auth.uid(), p_perm);
$$;

-- Active = signed in, not banned. Timed-out users may read but not post.
create or replace function public.nx_active(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles where id = p_user and not is_banned);
$$;

create or replace function public.nx_can_post(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.profiles where id = p_user and not is_banned
                 and (timeout_until is null or timeout_until <= now()));
$$;

create or replace function public.nx_is_member(p_server uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.server_members where server_id = p_server and user_id = p_user);
$$;

create or replace function public.member_permissions(p_server_id uuid, p_user_id uuid)
returns bigint
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  v_bits  bigint;
begin
  select owner_id into v_owner from public.servers where id = p_server_id;
  if v_owner is null then return 0; end if;
  if v_owner = p_user_id then return 2147483647; end if;
  if not exists (select 1 from public.server_members where server_id = p_server_id and user_id = p_user_id) then
    return 0;
  end if;
  select coalesce(bit_or(r.permissions), 0) into v_bits
  from public.roles r
  where r.server_id = p_server_id
    and (r.is_default or exists (select 1 from public.member_roles mr where mr.role_id = r.id and mr.user_id = p_user_id));
  if v_bits & 65536 <> 0 then return 2147483647; end if;
  return v_bits;
end $$;

create or replace function public.has_permission(p_server_id uuid, p_user_id uuid, p_bit bigint)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (public.member_permissions(p_server_id, p_user_id) & p_bit) <> 0;
$$;

-- Current user shorthands for policies.
create or replace function public.nx_has(p_server uuid, p_bit bigint)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.nx_active(auth.uid()) and public.has_permission(p_server, auth.uid(), p_bit);
$$;

create or replace function public.nx_can_view_server(p_server uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.nx_is_member(p_server, auth.uid())
      or public.nx_staff_can(auth.uid(), 'view_all_servers');
$$;

create or replace function public.nx_channel_server(p_channel uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select server_id from public.channels where id = p_channel;
$$;

create or replace function public.nx_can_send_channel(p_channel uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.channels c
    where c.id = p_channel and c.type in ('text', 'announcement', 'voice', 'stage')
      and public.nx_can_post(auth.uid())
      and (
        (public.has_permission(c.server_id, auth.uid(), 1 | 2)
          and (public.member_permissions(c.server_id, auth.uid()) & 3) = 3
          and (c.type <> 'announcement' or public.has_permission(c.server_id, auth.uid(), 4)))
        or public.nx_staff_can(auth.uid(), 'post_anywhere')
      )
  );
$$;

create or replace function public.nx_message_channel(p_message uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select channel_id from public.messages where id = p_message;
$$;

create or replace function public.nx_in_dm(p_conv uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.dm_participants where conversation_id = p_conv and user_id = p_user);
$$;

create or replace function public.nx_dm_message_conv(p_message uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select conversation_id from public.dm_messages where id = p_message;
$$;

-- Either side has blocked the other.
create or replace function public.nx_blocked_between(p_a uuid, p_b uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.blocked_users
                 where (user_id = p_a and blocked_id = p_b) or (user_id = p_b and blocked_id = p_a));
$$;

-- May the current user write into DM conversation p_conv?
create or replace function public.nx_can_send_dm(p_conv uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.nx_can_post(auth.uid())
     and public.nx_in_dm(p_conv, auth.uid())
     and (
       (select is_group from public.dm_conversations where id = p_conv)
       or not exists (
         select 1 from public.dm_participants o
         where o.conversation_id = p_conv and o.user_id <> auth.uid()
           and public.nx_blocked_between(auth.uid(), o.user_id))
     );
$$;

create or replace function public.nx_audit(p_action text, p_target uuid, p_detail jsonb default '{}'::jsonb)
returns void
language sql
volatile
security definer
set search_path = public
as $$
  insert into public.admin_audit (actor_id, action, target_id, detail)
  values (auth.uid(), p_action, p_target, coalesce(p_detail, '{}'::jsonb));
$$;

-- Raises unless the caller has staff power p_perm and outranks p_target.
create or replace function public.nx_require_staff(p_perm text, p_target uuid default null)
returns uuid
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if not public.nx_active(v_me) or not public.nx_staff_can(v_me, p_perm) then
    raise exception 'You do not have permission to do that.' using errcode = '42501';
  end if;
  if p_target is not null then
    if not exists (select 1 from public.profiles where id = p_target) then
      raise exception 'That account does not exist.' using errcode = 'P0002';
    end if;
    if p_target <> v_me and public.nx_rank(p_target) >= public.nx_rank(v_me) then
      raise exception 'You can only act on people ranked below you.' using errcode = '42501';
    end if;
  end if;
  return v_me;
end $$;

-- =====================================================================
-- 3. Triggers
-- =====================================================================

-- New auth user -> profile row (username from signUp metadata).
create or replace function public.nx_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := coalesce(nullif(new.raw_user_meta_data ->> 'username', ''), split_part(coalesce(new.email, ''), '@', 1));
begin
  if v_name is null or v_name = '' or exists (select 1 from public.profiles where lower(username) = lower(v_name)) then
    v_name := 'user_' || substr(replace(new.id::text, '-', ''), 1, 10);
  end if;
  insert into public.profiles (id, username, display_name)
  values (new.id, v_name, coalesce(nullif(new.raw_user_meta_data ->> 'display_name', ''), v_name))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.nx_handle_new_user();

-- Users editing their own profile cannot touch staff-managed columns.
create or replace function public.nx_profiles_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if new.id is distinct from old.id
       or new.username is distinct from old.username
       or new.is_nitro is distinct from old.is_nitro
       or new.nitro_since is distinct from old.nitro_since
       or new.platform_role is distinct from old.platform_role
       or new.is_platform_admin is distinct from old.is_platform_admin
       or new.is_banned is distinct from old.is_banned
       or new.ban_reason is distinct from old.ban_reason
       or new.timeout_until is distinct from old.timeout_until
       or new.drive_quota_gb is distinct from old.drive_quota_gb
       or new.created_at is distinct from old.created_at then
      raise exception 'Those profile fields can only be changed by staff.' using errcode = '42501';
    end if;
  end if;
  if new.platform_role is distinct from old.platform_role then
    new.is_platform_admin := new.platform_role is not null;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists nx_profiles_guard on public.profiles;
create trigger nx_profiles_guard
  before update on public.profiles
  for each row execute function public.nx_profiles_guard();

-- New server: owner joins, @everyone role and a #general channel exist.
create or replace function public.nx_server_created()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.server_members (server_id, user_id) values (new.id, new.owner_id) on conflict do nothing;
  insert into public.roles (server_id, name, permissions, position, is_default)
  values (new.id, '@everyone', 1795, 0, true);
  insert into public.channels (server_id, name, type, position) values (new.id, 'general', 'text', 0);
  return new;
end $$;

drop trigger if exists nx_server_created on public.servers;
create trigger nx_server_created
  after insert on public.servers
  for each row execute function public.nx_server_created();

-- Only the owner may hand a server to someone else (and only to a member).
create or replace function public.nx_servers_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') and new.owner_id is distinct from old.owner_id then
    if old.owner_id <> auth.uid() then
      raise exception 'Only the owner can transfer this server.' using errcode = '42501';
    end if;
    if not public.nx_is_member(new.id, new.owner_id) then
      raise exception 'The new owner has to be a member.' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists nx_servers_guard on public.servers;
create trigger nx_servers_guard
  before update on public.servers
  for each row execute function public.nx_servers_guard();

-- Messages: authors may edit content only; server time is authoritative.
create or replace function public.nx_messages_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.created_at := now();
      new.is_pinned := false;
      new.edited_at := null;
    else
      if new.author_id is distinct from old.author_id
         or new.created_at is distinct from old.created_at
         or new.is_pinned is distinct from old.is_pinned
         or new.reply_to_id is distinct from old.reply_to_id
         or (tg_table_name = 'messages' and (to_jsonb(new) ->> 'channel_id') is distinct from (to_jsonb(old) ->> 'channel_id'))
         or (tg_table_name = 'dm_messages' and (to_jsonb(new) ->> 'conversation_id') is distinct from (to_jsonb(old) ->> 'conversation_id')) then
        raise exception 'Only the text of a message can be edited.' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists nx_messages_guard on public.messages;
create trigger nx_messages_guard
  before insert or update on public.messages
  for each row execute function public.nx_messages_guard();

drop trigger if exists nx_dm_messages_guard on public.dm_messages;
create trigger nx_dm_messages_guard
  before insert or update on public.dm_messages
  for each row execute function public.nx_messages_guard();

create or replace function public.nx_dm_message_touch()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.dm_conversations set last_message_at = new.created_at where id = new.conversation_id;
  return new;
end $$;

drop trigger if exists nx_dm_message_touch on public.dm_messages;
create trigger nx_dm_message_touch
  after insert on public.dm_messages
  for each row execute function public.nx_dm_message_touch();

-- Invites: users can't forge use counts; custom codes need Manage Server.
create or replace function public.nx_invites_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.uses := 0;
      new.created_by := auth.uid();
      if new.custom is not true then
        new.code := public.nx_random_code(8);
        new.custom := false;
      end if;
    else
      new.uses := old.uses;
      new.server_id := old.server_id;
      new.created_by := old.created_by;
      if new.code is distinct from old.code and new.custom is not true then
        new.code := old.code;
      end if;
    end if;
    if new.custom and (tg_op = 'INSERT' or new.code is distinct from old.code) then
      if not (public.nx_has(new.server_id, 128) or public.nx_staff_can(auth.uid(), 'view_all_servers')) then
        raise exception 'Only the owner or Manage Server can choose an invite code.' using errcode = '42501';
      end if;
      new.code := lower(new.code);
    end if;
  end if;
  return new;
end $$;

drop trigger if exists nx_invites_guard on public.invites;
create trigger nx_invites_guard
  before insert or update on public.invites
  for each row execute function public.nx_invites_guard();

-- Nitro review via a plain table update (admin.js): apply it to the profile.
create or replace function public.nx_nitro_reviewed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = old.status then return new; end if;
  if old.status <> 'pending' then
    raise exception 'That request was already reviewed.' using errcode = '23514';
  end if;
  new.reviewed_by := coalesce(new.reviewed_by, auth.uid());
  new.reviewed_at := coalesce(new.reviewed_at, now());
  if new.status = 'approved' then
    update public.profiles set is_nitro = true, nitro_since = coalesce(nitro_since, now()) where id = new.user_id;
    perform public.nx_audit('nitro_given', new.user_id, '{}'::jsonb);
  elsif new.status = 'denied' then
    perform public.nx_audit('nitro_request_denied', new.user_id, jsonb_build_object('note', new.review_note));
  end if;
  return new;
end $$;

drop trigger if exists nx_nitro_reviewed on public.nitro_requests;
create trigger nx_nitro_reviewed
  before update on public.nitro_requests
  for each row execute function public.nx_nitro_reviewed();

-- =====================================================================
-- 4. Row level security
-- =====================================================================

alter table public.profiles               enable row level security;
alter table public.servers                enable row level security;
alter table public.server_members         enable row level security;
alter table public.roles                  enable row level security;
alter table public.member_roles           enable row level security;
alter table public.channels               enable row level security;
alter table public.messages               enable row level security;
alter table public.message_attachments    enable row level security;
alter table public.message_reactions      enable row level security;
alter table public.invites                enable row level security;
alter table public.server_bans            enable row level security;
alter table public.voice_sessions         enable row level security;
alter table public.channel_reads          enable row level security;
alter table public.dm_conversations       enable row level security;
alter table public.dm_participants        enable row level security;
alter table public.dm_messages            enable row level security;
alter table public.dm_message_attachments enable row level security;
alter table public.dm_message_reactions   enable row level security;
alter table public.friendships            enable row level security;
alter table public.blocked_users          enable row level security;
alter table public.platform_role_perms    enable row level security;
alter table public.admin_audit            enable row level security;
alter table public.nitro_requests         enable row level security;
alter table public.ban_appeals            enable row level security;
alter table public.rank_requests          enable row level security;
alter table public.storage_requests       enable row level security;
alter table public.user_vault_keys        enable row level security;
alter table public.storage_settings       enable row level security;
alter table public.storage_groups         enable row level security;
alter table public.storage_endpoints      enable row level security;
alter table public.storage_objects        enable row level security;

-- profiles
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated using (true);
drop policy if exists profiles_update_self on public.profiles;
create policy profiles_update_self on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- servers
drop policy if exists servers_select on public.servers;
create policy servers_select on public.servers
  for select to authenticated using (owner_id = auth.uid() or public.nx_can_view_server(id));
drop policy if exists servers_insert on public.servers;
create policy servers_insert on public.servers
  for insert to authenticated with check (owner_id = auth.uid() and public.nx_active(auth.uid()));
drop policy if exists servers_update on public.servers;
create policy servers_update on public.servers
  for update to authenticated using (public.nx_has(id, 128)) with check (public.nx_has(id, 128));
drop policy if exists servers_delete on public.servers;
create policy servers_delete on public.servers
  for delete to authenticated using (owner_id = auth.uid());

-- server_members
drop policy if exists server_members_select on public.server_members;
create policy server_members_select on public.server_members
  for select to authenticated using (user_id = auth.uid() or public.nx_can_view_server(server_id));
drop policy if exists server_members_insert_staff on public.server_members;
create policy server_members_insert_staff on public.server_members
  for insert to authenticated
  with check (user_id = auth.uid() and public.nx_active(auth.uid()) and public.nx_staff_can(auth.uid(), 'view_all_servers'));
drop policy if exists server_members_update on public.server_members;
create policy server_members_update on public.server_members
  for update to authenticated
  using ((user_id = auth.uid() and public.nx_has(server_id, 16384)) or public.nx_has(server_id, 128))
  with check ((user_id = auth.uid() and public.nx_has(server_id, 16384)) or public.nx_has(server_id, 128));
drop policy if exists server_members_leave on public.server_members;
create policy server_members_leave on public.server_members
  for delete to authenticated
  using (user_id = auth.uid() and not exists (select 1 from public.servers s where s.id = server_id and s.owner_id = auth.uid()));

-- roles
drop policy if exists roles_select on public.roles;
create policy roles_select on public.roles
  for select to authenticated using (public.nx_can_view_server(server_id));
drop policy if exists roles_insert on public.roles;
create policy roles_insert on public.roles
  for insert to authenticated with check (public.nx_has(server_id, 16) and not is_default);
drop policy if exists roles_update on public.roles;
create policy roles_update on public.roles
  for update to authenticated using (public.nx_has(server_id, 16)) with check (public.nx_has(server_id, 16));
drop policy if exists roles_delete on public.roles;
create policy roles_delete on public.roles
  for delete to authenticated using (public.nx_has(server_id, 16) and not is_default);

-- member_roles
drop policy if exists member_roles_select on public.member_roles;
create policy member_roles_select on public.member_roles
  for select to authenticated using (public.nx_can_view_server(server_id));
drop policy if exists member_roles_insert on public.member_roles;
create policy member_roles_insert on public.member_roles
  for insert to authenticated with check (public.nx_has(server_id, 16));
drop policy if exists member_roles_delete on public.member_roles;
create policy member_roles_delete on public.member_roles
  for delete to authenticated using (public.nx_has(server_id, 16));

-- channels
drop policy if exists channels_select on public.channels;
create policy channels_select on public.channels
  for select to authenticated using (public.nx_can_view_server(server_id));
drop policy if exists channels_insert on public.channels;
create policy channels_insert on public.channels
  for insert to authenticated with check (public.nx_has(server_id, 8));
drop policy if exists channels_update on public.channels;
create policy channels_update on public.channels
  for update to authenticated using (public.nx_has(server_id, 8)) with check (public.nx_has(server_id, 8));
drop policy if exists channels_delete on public.channels;
create policy channels_delete on public.channels
  for delete to authenticated using (public.nx_has(server_id, 8));

-- messages
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages
  for select to authenticated using (public.nx_can_view_server(public.nx_channel_server(channel_id)));
drop policy if exists messages_insert on public.messages;
create policy messages_insert on public.messages
  for insert to authenticated with check (author_id = auth.uid() and public.nx_can_send_channel(channel_id));
drop policy if exists messages_update_own on public.messages;
create policy messages_update_own on public.messages
  for update to authenticated
  using (author_id = auth.uid() and public.nx_can_post(auth.uid()))
  with check (author_id = auth.uid());
drop policy if exists messages_delete on public.messages;
create policy messages_delete on public.messages
  for delete to authenticated
  using (author_id = auth.uid()
         or public.nx_has(public.nx_channel_server(channel_id), 4)
         or public.nx_staff_can(auth.uid(), 'delete_messages'));

-- message_attachments
drop policy if exists message_attachments_select on public.message_attachments;
create policy message_attachments_select on public.message_attachments
  for select to authenticated
  using (public.nx_can_view_server(public.nx_channel_server(public.nx_message_channel(message_id))));
drop policy if exists message_attachments_insert on public.message_attachments;
create policy message_attachments_insert on public.message_attachments
  for insert to authenticated
  with check (exists (select 1 from public.messages m where m.id = message_id and m.author_id = auth.uid()));
drop policy if exists message_attachments_delete on public.message_attachments;
create policy message_attachments_delete on public.message_attachments
  for delete to authenticated
  using (exists (select 1 from public.messages m where m.id = message_id
                 and (m.author_id = auth.uid() or public.nx_has(public.nx_channel_server(m.channel_id), 4)
                      or public.nx_staff_can(auth.uid(), 'delete_messages'))));

-- message_reactions
drop policy if exists message_reactions_select on public.message_reactions;
create policy message_reactions_select on public.message_reactions
  for select to authenticated
  using (public.nx_can_view_server(public.nx_channel_server(public.nx_message_channel(message_id))));
drop policy if exists message_reactions_insert on public.message_reactions;
create policy message_reactions_insert on public.message_reactions
  for insert to authenticated
  with check (user_id = auth.uid() and public.nx_active(auth.uid())
              and public.nx_is_member(public.nx_channel_server(public.nx_message_channel(message_id)), auth.uid()));
drop policy if exists message_reactions_delete on public.message_reactions;
create policy message_reactions_delete on public.message_reactions
  for delete to authenticated using (user_id = auth.uid());

-- invites
drop policy if exists invites_select on public.invites;
create policy invites_select on public.invites
  for select to authenticated using (public.nx_can_view_server(server_id));
drop policy if exists invites_insert on public.invites;
create policy invites_insert on public.invites
  for insert to authenticated
  with check (public.nx_is_member(server_id, auth.uid()) and public.nx_has(server_id, 256));
drop policy if exists invites_update on public.invites;
create policy invites_update on public.invites
  for update to authenticated
  using ((created_by = auth.uid() and public.nx_is_member(server_id, auth.uid())) or public.nx_has(server_id, 128))
  with check ((created_by = auth.uid() and public.nx_is_member(server_id, auth.uid())) or public.nx_has(server_id, 128));
drop policy if exists invites_delete on public.invites;
create policy invites_delete on public.invites
  for delete to authenticated
  using (created_by = auth.uid() or public.nx_has(server_id, 128));

-- server_bans (written by ban_member)
drop policy if exists server_bans_select on public.server_bans;
create policy server_bans_select on public.server_bans
  for select to authenticated using (user_id = auth.uid() or public.nx_has(server_id, 64));
drop policy if exists server_bans_delete on public.server_bans;
create policy server_bans_delete on public.server_bans
  for delete to authenticated using (public.nx_has(server_id, 64));

-- voice_sessions
drop policy if exists voice_sessions_select on public.voice_sessions;
create policy voice_sessions_select on public.voice_sessions
  for select to authenticated using (public.nx_can_view_server(server_id));
drop policy if exists voice_sessions_insert on public.voice_sessions;
create policy voice_sessions_insert on public.voice_sessions
  for insert to authenticated
  with check (user_id = auth.uid() and public.nx_is_member(server_id, auth.uid())
              and public.nx_channel_server(channel_id) = server_id);
drop policy if exists voice_sessions_update on public.voice_sessions;
create policy voice_sessions_update on public.voice_sessions
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists voice_sessions_delete on public.voice_sessions;
create policy voice_sessions_delete on public.voice_sessions
  for delete to authenticated using (user_id = auth.uid());

-- channel_reads (own rows only)
drop policy if exists channel_reads_own on public.channel_reads;
create policy channel_reads_own on public.channel_reads
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- dm_conversations (created by open_dm / create_group_dm)
drop policy if exists dm_conversations_select on public.dm_conversations;
create policy dm_conversations_select on public.dm_conversations
  for select to authenticated using (public.nx_in_dm(id, auth.uid()));
drop policy if exists dm_conversations_update on public.dm_conversations;
create policy dm_conversations_update on public.dm_conversations
  for update to authenticated
  using (is_group and public.nx_in_dm(id, auth.uid()))
  with check (is_group and public.nx_in_dm(id, auth.uid()));

-- dm_participants
drop policy if exists dm_participants_select on public.dm_participants;
create policy dm_participants_select on public.dm_participants
  for select to authenticated using (public.nx_in_dm(conversation_id, auth.uid()));
drop policy if exists dm_participants_insert on public.dm_participants;
create policy dm_participants_insert on public.dm_participants
  for insert to authenticated
  with check (public.nx_in_dm(conversation_id, auth.uid())
              and exists (select 1 from public.dm_conversations c where c.id = conversation_id and c.is_group)
              and exists (select 1 from public.friendships f where f.status = 'accepted'
                          and ((f.user_id = auth.uid() and f.friend_id = dm_participants.user_id)
                            or (f.friend_id = auth.uid() and f.user_id = dm_participants.user_id))));
drop policy if exists dm_participants_update_self on public.dm_participants;
create policy dm_participants_update_self on public.dm_participants
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists dm_participants_leave_group on public.dm_participants;
create policy dm_participants_leave_group on public.dm_participants
  for delete to authenticated
  using (user_id = auth.uid() and exists (select 1 from public.dm_conversations c where c.id = conversation_id and c.is_group));

-- dm_messages
drop policy if exists dm_messages_select on public.dm_messages;
create policy dm_messages_select on public.dm_messages
  for select to authenticated using (public.nx_in_dm(conversation_id, auth.uid()));
drop policy if exists dm_messages_insert on public.dm_messages;
create policy dm_messages_insert on public.dm_messages
  for insert to authenticated with check (author_id = auth.uid() and public.nx_can_send_dm(conversation_id));
drop policy if exists dm_messages_update_own on public.dm_messages;
create policy dm_messages_update_own on public.dm_messages
  for update to authenticated
  using (author_id = auth.uid() and public.nx_in_dm(conversation_id, auth.uid()))
  with check (author_id = auth.uid());
drop policy if exists dm_messages_delete_own on public.dm_messages;
create policy dm_messages_delete_own on public.dm_messages
  for delete to authenticated using (author_id = auth.uid());

-- dm_message_attachments
drop policy if exists dm_message_attachments_select on public.dm_message_attachments;
create policy dm_message_attachments_select on public.dm_message_attachments
  for select to authenticated using (public.nx_in_dm(public.nx_dm_message_conv(message_id), auth.uid()));
drop policy if exists dm_message_attachments_insert on public.dm_message_attachments;
create policy dm_message_attachments_insert on public.dm_message_attachments
  for insert to authenticated
  with check (exists (select 1 from public.dm_messages m where m.id = message_id and m.author_id = auth.uid()));
drop policy if exists dm_message_attachments_delete on public.dm_message_attachments;
create policy dm_message_attachments_delete on public.dm_message_attachments
  for delete to authenticated
  using (exists (select 1 from public.dm_messages m where m.id = message_id and m.author_id = auth.uid()));

-- dm_message_reactions
drop policy if exists dm_message_reactions_select on public.dm_message_reactions;
create policy dm_message_reactions_select on public.dm_message_reactions
  for select to authenticated using (public.nx_in_dm(public.nx_dm_message_conv(message_id), auth.uid()));
drop policy if exists dm_message_reactions_insert on public.dm_message_reactions;
create policy dm_message_reactions_insert on public.dm_message_reactions
  for insert to authenticated
  with check (user_id = auth.uid() and public.nx_active(auth.uid())
              and public.nx_in_dm(public.nx_dm_message_conv(message_id), auth.uid()));
drop policy if exists dm_message_reactions_delete on public.dm_message_reactions;
create policy dm_message_reactions_delete on public.dm_message_reactions
  for delete to authenticated using (user_id = auth.uid());

-- friendships (written by the friend RPCs)
drop policy if exists friendships_select on public.friendships;
create policy friendships_select on public.friendships
  for select to authenticated using (user_id = auth.uid() or friend_id = auth.uid());

-- blocked_users
drop policy if exists blocked_users_select on public.blocked_users;
create policy blocked_users_select on public.blocked_users
  for select to authenticated using (user_id = auth.uid());
drop policy if exists blocked_users_insert on public.blocked_users;
create policy blocked_users_insert on public.blocked_users
  for insert to authenticated with check (user_id = auth.uid());
drop policy if exists blocked_users_delete on public.blocked_users;
create policy blocked_users_delete on public.blocked_users
  for delete to authenticated using (user_id = auth.uid());

-- platform_role_perms (written by set_role_perm)
drop policy if exists platform_role_perms_select on public.platform_role_perms;
create policy platform_role_perms_select on public.platform_role_perms
  for select to authenticated using (public.nx_rank(auth.uid()) >= 1);

-- admin_audit (written by the admin RPCs)
drop policy if exists admin_audit_select on public.admin_audit;
create policy admin_audit_select on public.admin_audit
  for select to authenticated using (public.nx_staff_can(auth.uid(), 'view_audit'));

-- nitro_requests
drop policy if exists nitro_requests_select on public.nitro_requests;
create policy nitro_requests_select on public.nitro_requests
  for select to authenticated using (user_id = auth.uid() or public.nx_rank(auth.uid()) >= 1);
drop policy if exists nitro_requests_insert on public.nitro_requests;
create policy nitro_requests_insert on public.nitro_requests
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and public.nx_active(auth.uid())
              and not exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_nitro));
drop policy if exists nitro_requests_review on public.nitro_requests;
create policy nitro_requests_review on public.nitro_requests
  for update to authenticated
  using (public.nx_rank(auth.uid()) >= 1 and public.nx_active(auth.uid()) and user_id <> auth.uid())
  with check (public.nx_rank(auth.uid()) >= 1);

-- ban_appeals (a banned user still has a session long enough to appeal)
drop policy if exists ban_appeals_select on public.ban_appeals;
create policy ban_appeals_select on public.ban_appeals
  for select to authenticated using (user_id = auth.uid() or public.nx_staff_can(auth.uid(), 'review_appeals'));
drop policy if exists ban_appeals_insert on public.ban_appeals;
create policy ban_appeals_insert on public.ban_appeals
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending'
              and exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_banned));

-- rank_requests
drop policy if exists rank_requests_select on public.rank_requests;
create policy rank_requests_select on public.rank_requests
  for select to authenticated using (user_id = auth.uid() or public.nx_rank(auth.uid()) >= 1);
drop policy if exists rank_requests_insert on public.rank_requests;
create policy rank_requests_insert on public.rank_requests
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and public.nx_active(auth.uid())
              and role = (case public.nx_rank(auth.uid()) when 0 then 'admin' when 1 then 'sudo' end));
drop policy if exists rank_requests_cancel on public.rank_requests;
create policy rank_requests_cancel on public.rank_requests
  for update to authenticated
  using (user_id = auth.uid() and status = 'pending')
  with check (user_id = auth.uid() and status = 'cancelled');

-- storage_requests
drop policy if exists storage_requests_select on public.storage_requests;
create policy storage_requests_select on public.storage_requests
  for select to authenticated using (user_id = auth.uid() or public.nx_staff_can(auth.uid(), 'manage_storage'));
drop policy if exists storage_requests_insert on public.storage_requests;
create policy storage_requests_insert on public.storage_requests
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and public.nx_active(auth.uid()));

-- user_vault_keys (own key only; never updated or deleted by clients)
drop policy if exists user_vault_keys_select on public.user_vault_keys;
create policy user_vault_keys_select on public.user_vault_keys
  for select to authenticated using (user_id = auth.uid());
drop policy if exists user_vault_keys_insert on public.user_vault_keys;
create policy user_vault_keys_insert on public.user_vault_keys
  for insert to authenticated with check (user_id = auth.uid());

-- storage_* config: staff with manage_storage_endpoints read it directly;
-- everyone else gets it through storage_client_config().
drop policy if exists storage_settings_staff on public.storage_settings;
create policy storage_settings_staff on public.storage_settings
  for all to authenticated
  using (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'))
  with check (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'));
drop policy if exists storage_groups_staff on public.storage_groups;
create policy storage_groups_staff on public.storage_groups
  for all to authenticated
  using (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'))
  with check (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'));
drop policy if exists storage_endpoints_staff on public.storage_endpoints;
create policy storage_endpoints_staff on public.storage_endpoints
  for all to authenticated
  using (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'))
  with check (public.nx_staff_can(auth.uid(), 'manage_storage_endpoints'));
drop policy if exists storage_objects_own on public.storage_objects;
create policy storage_objects_own on public.storage_objects
  for select to authenticated using (owner_id = auth.uid() or public.nx_staff_can(auth.uid(), 'manage_storage'));

-- =====================================================================
-- 5. RPCs: accounts
-- =====================================================================

create or replace function public.is_username_available(p_username text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (select 1 from public.profiles where lower(username) = lower(btrim(p_username)));
$$;

create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  delete from auth.users where id = v_me;
end $$;

-- =====================================================================
-- 6. RPCs: friends and DMs
-- =====================================================================

-- Returns the other user's id. A request to someone who already asked you
-- accepts theirs (the app then reports "now friends").
create or replace function public.send_friend_request(p_username text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    uuid := public.nx_uid();
  v_other uuid;
  v_row   public.friendships%rowtype;
begin
  if not public.nx_active(v_me) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  select id into v_other from public.profiles where lower(username) = lower(btrim(regexp_replace(p_username, '^@', '')));
  if v_other is null then raise exception 'No one has that username.' using errcode = 'P0002'; end if;
  if v_other = v_me then raise exception 'You can''t add yourself.' using errcode = '22023'; end if;
  if public.nx_blocked_between(v_me, v_other) then
    raise exception 'You can''t send a friend request to this person.' using errcode = '42501';
  end if;

  select * into v_row from public.friendships where user_id = v_other and friend_id = v_me;
  if found then
    if v_row.status = 'pending' then
      update public.friendships set status = 'accepted' where user_id = v_other and friend_id = v_me;
    end if;
    return v_other;
  end if;
  select * into v_row from public.friendships where user_id = v_me and friend_id = v_other;
  if found then
    if v_row.status = 'accepted' then raise exception 'You''re already friends.' using errcode = '23505'; end if;
    raise exception 'Friend request already sent.' using errcode = '23505';
  end if;
  insert into public.friendships (user_id, friend_id, status) values (v_me, v_other, 'pending');
  return v_other;
end $$;

create or replace function public.accept_friend_request(p_from uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  update public.friendships set status = 'accepted'
  where user_id = p_from and friend_id = v_me and status = 'pending';
  if not found then raise exception 'That friend request no longer exists.' using errcode = 'P0002'; end if;
end $$;

-- Unfriend, cancel an outgoing request, or ignore an incoming one.
create or replace function public.remove_friend(p_other uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  delete from public.friendships
  where (user_id = v_me and friend_id = p_other) or (user_id = p_other and friend_id = v_me);
end $$;

-- Find or create the 1:1 conversation with p_other; returns its id.
create or replace function public.open_dm(p_other uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me   uuid := public.nx_uid();
  v_conv uuid;
begin
  if p_other is null or p_other = v_me then raise exception 'Pick someone else to message.' using errcode = '22023'; end if;
  if not exists (select 1 from public.profiles where id = p_other) then
    raise exception 'That account does not exist.' using errcode = 'P0002';
  end if;
  select c.id into v_conv
  from public.dm_conversations c
  join public.dm_participants a on a.conversation_id = c.id and a.user_id = v_me
  join public.dm_participants b on b.conversation_id = c.id and b.user_id = p_other
  where not c.is_group
  order by c.created_at
  limit 1;
  if v_conv is not null then return v_conv; end if;

  if not public.nx_active(v_me) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  if public.nx_blocked_between(v_me, p_other) then
    raise exception 'You can''t message this person.' using errcode = '42501';
  end if;
  -- serialise concurrent opens of the same pair
  perform pg_advisory_xact_lock(hashtext(least(v_me, p_other)::text || greatest(v_me, p_other)::text));
  select c.id into v_conv
  from public.dm_conversations c
  join public.dm_participants a on a.conversation_id = c.id and a.user_id = v_me
  join public.dm_participants b on b.conversation_id = c.id and b.user_id = p_other
  where not c.is_group limit 1;
  if v_conv is not null then return v_conv; end if;

  insert into public.dm_conversations (is_group, created_by) values (false, v_me) returning id into v_conv;
  insert into public.dm_participants (conversation_id, user_id) values (v_conv, v_me), (v_conv, p_other);
  return v_conv;
end $$;

create or replace function public.create_group_dm(p_name text, p_members uuid[])
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me      uuid := public.nx_uid();
  v_conv    uuid;
  v_members uuid[];
begin
  if not public.nx_active(v_me) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  select coalesce(array_agg(distinct m), '{}') into v_members from unnest(p_members) m where m is not null and m <> v_me;
  if cardinality(v_members) < 1 then raise exception 'Pick at least one friend.' using errcode = '22023'; end if;
  if cardinality(v_members) > 24 then raise exception 'A group can have at most 25 people.' using errcode = '22023'; end if;
  if exists (
    select 1 from unnest(v_members) m
    where not exists (select 1 from public.friendships f where f.status = 'accepted'
                      and ((f.user_id = v_me and f.friend_id = m) or (f.user_id = m and f.friend_id = v_me)))
  ) then
    raise exception 'You can only add friends to a group.' using errcode = '42501';
  end if;
  insert into public.dm_conversations (is_group, name, created_by)
  values (true, nullif(btrim(coalesce(p_name, '')), ''), v_me) returning id into v_conv;
  insert into public.dm_participants (conversation_id, user_id)
  select v_conv, u from unnest(array_append(v_members, v_me)) u;
  return v_conv;
end $$;

create or replace function public.nx_mark_dm_read(p_conv uuid)
returns void
language sql
volatile
security definer
set search_path = public
as $$
  update public.dm_participants set last_read_at = now()
  where conversation_id = p_conv and user_id = auth.uid();
$$;

-- =====================================================================
-- 7. RPCs: servers
-- =====================================================================

create or replace function public.join_server_by_invite(p_code text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me  uuid := public.nx_uid();
  v_inv public.invites%rowtype;
begin
  if not public.nx_active(v_me) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  select * into v_inv from public.invites where lower(code) = lower(btrim(p_code)) for update;
  if not found then raise exception 'That invite code doesn''t exist.' using errcode = 'P0002'; end if;
  if exists (select 1 from public.server_members where server_id = v_inv.server_id and user_id = v_me) then
    return v_inv.server_id;
  end if;
  if v_inv.expires_at is not null and v_inv.expires_at <= now() then
    raise exception 'That invite has expired.' using errcode = '22023';
  end if;
  if v_inv.max_uses is not null and v_inv.uses >= v_inv.max_uses then
    raise exception 'That invite has been used up.' using errcode = '22023';
  end if;
  if exists (select 1 from public.server_bans where server_id = v_inv.server_id and user_id = v_me) then
    raise exception 'You are banned from that server.' using errcode = '42501';
  end if;
  insert into public.server_members (server_id, user_id) values (v_inv.server_id, v_me);
  update public.invites set uses = uses + 1 where id = v_inv.id;
  return v_inv.server_id;
end $$;

create or replace function public.nx_invite_code_free(p_code text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select btrim(p_code) ~ '^[A-Za-z0-9-]{3,32}$'
     and not exists (select 1 from public.invites where lower(code) = lower(btrim(p_code)));
$$;

create or replace function public.kick_member(p_server_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if not public.nx_has(p_server_id, 32) then
    raise exception 'You don''t have permission to kick members.' using errcode = '42501';
  end if;
  if exists (select 1 from public.servers where id = p_server_id and owner_id = p_user_id) then
    raise exception 'The owner can''t be kicked.' using errcode = '42501';
  end if;
  if p_user_id = v_me then raise exception 'Use Leave server instead.' using errcode = '22023'; end if;
  delete from public.server_members where server_id = p_server_id and user_id = p_user_id;
  delete from public.voice_sessions where server_id = p_server_id and user_id = p_user_id;
end $$;

create or replace function public.ban_member(p_server_id uuid, p_user_id uuid, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if not public.nx_has(p_server_id, 64) then
    raise exception 'You don''t have permission to ban members.' using errcode = '42501';
  end if;
  if exists (select 1 from public.servers where id = p_server_id and owner_id = p_user_id) then
    raise exception 'The owner can''t be banned.' using errcode = '42501';
  end if;
  if p_user_id = v_me then raise exception 'You can''t ban yourself.' using errcode = '22023'; end if;
  insert into public.server_bans (server_id, user_id, reason, banned_by)
  values (p_server_id, p_user_id, nullif(btrim(coalesce(p_reason, '')), ''), v_me)
  on conflict (server_id, user_id) do update set reason = excluded.reason, banned_by = excluded.banned_by, created_at = now();
  delete from public.server_members where server_id = p_server_id and user_id = p_user_id;
  delete from public.voice_sessions where server_id = p_server_id and user_id = p_user_id;
end $$;

-- Platform staff with view_all_servers may join any server without an invite.
create or replace function public.nx_staff_join(p_server uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('view_all_servers');
begin
  if not exists (select 1 from public.servers where id = p_server) then
    raise exception 'That server no longer exists.' using errcode = 'P0002';
  end if;
  insert into public.server_members (server_id, user_id) values (p_server, v_me) on conflict do nothing;
end $$;

create or replace function public.nx_set_pinned(p_message uuid, p_pinned boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me   uuid := public.nx_uid();
  v_chan uuid;
  v_conv uuid;
begin
  select channel_id into v_chan from public.messages where id = p_message;
  if v_chan is not null then
    if not public.nx_has(public.nx_channel_server(v_chan), 4) then
      raise exception 'You need Manage Messages to pin.' using errcode = '42501';
    end if;
    update public.messages set is_pinned = coalesce(p_pinned, false) where id = p_message;
    return;
  end if;
  select conversation_id into v_conv from public.dm_messages where id = p_message;
  if v_conv is null then raise exception 'That message no longer exists.' using errcode = 'P0002'; end if;
  if not public.nx_in_dm(v_conv, v_me) then raise exception 'Not your conversation.' using errcode = '42501'; end if;
  update public.dm_messages set is_pinned = coalesce(p_pinned, false) where id = p_message;
end $$;

create or replace function public.nx_mark_channel_read(p_channel uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if not public.nx_can_view_server(public.nx_channel_server(p_channel)) then return; end if;
  insert into public.channel_reads (user_id, channel_id, last_read_at) values (v_me, p_channel, now())
  on conflict (user_id, channel_id) do update set last_read_at = excluded.last_read_at;
end $$;

create or replace function public.nx_channel_unreads(p_server uuid)
returns table (channel_id uuid, unread int)
language sql
stable
security definer
set search_path = public
as $$
  select c.id,
         (select count(*)::int from public.messages m
           where m.channel_id = c.id and m.author_id is distinct from auth.uid()
             and m.created_at > coalesce(r.last_read_at, sm.joined_at))
  from public.channels c
  join public.server_members sm on sm.server_id = c.server_id and sm.user_id = auth.uid()
  left join public.channel_reads r on r.channel_id = c.id and r.user_id = auth.uid()
  where c.server_id = p_server and c.type <> 'category';
$$;

-- Everything the app shell needs in one round trip (nx-data.js).
create or replace function public.nx_inbox()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  return jsonb_build_object(
    'v', 3,
    'servers', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', s.id, 'name', s.name, 'icon_url', s.icon_url, 'owner_id', s.owner_id,
               'theme', s.theme, 'created_at', s.created_at, 'joined_at', sm.joined_at,
               'unread', exists (
                 select 1 from public.channels c
                 join public.messages m on m.channel_id = c.id
                 left join public.channel_reads r on r.channel_id = c.id and r.user_id = v_me
                 where c.server_id = s.id and m.author_id is distinct from v_me
                   and m.created_at > coalesce(r.last_read_at, sm.joined_at)))
             order by sm.joined_at)
      from public.server_members sm join public.servers s on s.id = sm.server_id
      where sm.user_id = v_me), '[]'::jsonb),
    'dms', coalesce((
      select jsonb_agg(d.obj order by d.sort_at desc)
      from (
        select coalesce(lm.created_at, c.created_at) as sort_at,
               to_jsonb(c) || jsonb_build_object(
                 'joined_at', me.joined_at,
                 'last_read_at', me.last_read_at,
                 'last', case when lm.id is null then null else jsonb_build_object(
                   'id', lm.id, 'author_id', lm.author_id, 'content', lm.content, 'created_at', lm.created_at,
                   'files', (select count(*) from public.dm_message_attachments a where a.message_id = lm.id)) end,
                 'unread', (select count(*) from public.dm_messages m
                            where m.conversation_id = c.id and m.author_id is distinct from v_me
                              and m.created_at > coalesce(me.last_read_at, me.joined_at)),
                 'people', coalesce((
                   select jsonb_agg(to_jsonb(p) - 'ban_reason' - 'timeout_until' - 'drive_quota_gb')
                   from public.dm_participants o join public.profiles p on p.id = o.user_id
                   where o.conversation_id = c.id and o.user_id <> v_me), '[]'::jsonb)
               ) as obj
        from public.dm_participants me
        join public.dm_conversations c on c.id = me.conversation_id
        left join lateral (
          select * from public.dm_messages m where m.conversation_id = c.id order by m.created_at desc limit 1
        ) lm on true
        where me.user_id = v_me
      ) d), '[]'::jsonb),
    'friendships', coalesce((
      select jsonb_agg(to_jsonb(f) || jsonb_build_object('other',
               (select to_jsonb(p) - 'ban_reason' - 'timeout_until' - 'drive_quota_gb'
                from public.profiles p where p.id = case when f.user_id = v_me then f.friend_id else f.user_id end)))
      from public.friendships f where f.user_id = v_me or f.friend_id = v_me), '[]'::jsonb)
  );
end $$;

-- =====================================================================
-- 8. RPCs: platform staff
-- =====================================================================

create or replace function public.set_user_role(p_user_id uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me   uuid := public.nx_require_staff('manage_roles', p_user_id);
  v_rank int := case p_role when 'user' then 0 when 'admin' then 1 when 'sudo' then 2 else -1 end;
begin
  if v_rank < 0 then raise exception 'Role must be user, admin or sudo.' using errcode = '22023'; end if;
  if p_user_id = v_me then raise exception 'You can''t change your own role.' using errcode = '42501'; end if;
  if v_rank >= public.nx_rank(v_me) then
    raise exception 'You can only give roles below your own.' using errcode = '42501';
  end if;
  update public.profiles
     set platform_role = case when p_role = 'user' then null else p_role end,
         is_platform_admin = (p_role <> 'user')
   where id = p_user_id;
  perform public.nx_audit('role', p_user_id, jsonb_build_object('role', p_role));
end $$;

-- Older admin page: a plain admin on/off switch.
create or replace function public.set_user_admin(p_user_id uuid, p_admin boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.set_user_role(p_user_id, case when p_admin then 'admin' else 'user' end);
end $$;

create or replace function public.set_user_ban(p_user_id uuid, p_banned boolean, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('ban_users', p_user_id);
begin
  if p_user_id = v_me then raise exception 'You can''t ban yourself.' using errcode = '42501'; end if;
  update public.profiles
     set is_banned = coalesce(p_banned, false),
         ban_reason = case when p_banned then nullif(btrim(coalesce(p_reason, '')), '') else null end
   where id = p_user_id;
  perform public.nx_audit(case when p_banned then 'ban' else 'unban' end, p_user_id,
                          case when p_banned then jsonb_build_object('reason', p_reason) else '{}'::jsonb end);
end $$;

-- Returns the new timeout_until (null when removed). p_minutes <= 0 removes it.
create or replace function public.admin_timeout(p_user_id uuid, p_minutes int, p_reason text default null)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me    uuid := public.nx_require_staff('ban_users', p_user_id);
  v_until timestamptz;
begin
  if p_user_id = v_me then raise exception 'You can''t time yourself out.' using errcode = '42501'; end if;
  if coalesce(p_minutes, 0) <= 0 then
    update public.profiles set timeout_until = null where id = p_user_id;
    perform public.nx_audit('timeout_removed', p_user_id, '{}'::jsonb);
    return null;
  end if;
  if p_minutes > 40320 then raise exception 'A timeout can be at most 28 days.' using errcode = '22023'; end if;
  v_until := now() + make_interval(mins => p_minutes);
  update public.profiles set timeout_until = v_until where id = p_user_id;
  perform public.nx_audit('timeout', p_user_id, jsonb_build_object('minutes', p_minutes, 'reason', p_reason));
  return v_until;
end $$;

create or replace function public.admin_set_password(p_user_id uuid, p_password text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('reset_passwords', p_user_id);
begin
  if p_user_id = v_me then raise exception 'Change your own password in Settings.' using errcode = '42501'; end if;
  if char_length(coalesce(p_password, '')) < 8 then
    raise exception 'The password needs at least 8 characters.' using errcode = '22023';
  end if;
  update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf'))
  where id = p_user_id;
  -- sign them out everywhere (these tables exist on Supabase only)
  if to_regclass('auth.sessions') is not null then
    execute 'delete from auth.sessions where user_id = $1' using p_user_id;
  end if;
  if to_regclass('auth.refresh_tokens') is not null then
    execute 'delete from auth.refresh_tokens where user_id = $1::text' using p_user_id;
  end if;
  perform public.nx_audit('reset_password', p_user_id, '{}'::jsonb);
end $$;

create or replace function public.admin_delete_user(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me   uuid := public.nx_require_staff('delete_users', p_user_id);
  v_name text;
begin
  if p_user_id = v_me then raise exception 'Use Delete my account instead.' using errcode = '42501'; end if;
  select username into v_name from public.profiles where id = p_user_id;
  perform public.nx_audit('delete_user', p_user_id, jsonb_build_object('username', v_name));
  delete from auth.users where id = p_user_id;
end $$;

create or replace function public.admin_set_drive_quota(p_user_id uuid, p_gb int)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('manage_storage');
begin
  if p_gb is null or p_gb < 1 or p_gb > 2048 then
    raise exception 'Storage must be between 1 and 2048 GB.' using errcode = '22023';
  end if;
  update public.profiles set drive_quota_gb = p_gb where id = p_user_id;
  if not found then raise exception 'That account does not exist.' using errcode = 'P0002'; end if;
  perform public.nx_audit('storage_quota', p_user_id, jsonb_build_object('to_gb', p_gb));
end $$;

create or replace function public.admin_set_nitro(p_user_id uuid, p_on boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if public.nx_rank(v_me) < 1 or not public.nx_active(v_me) then
    raise exception 'You do not have permission to do that.' using errcode = '42501';
  end if;
  update public.profiles
     set is_nitro = coalesce(p_on, false),
         nitro_since = case when p_on then coalesce(nitro_since, now()) else null end
   where id = p_user_id;
  if not found then raise exception 'That account does not exist.' using errcode = 'P0002'; end if;
  perform public.nx_audit(case when p_on then 'nitro_given' else 'nitro_removed' end, p_user_id, '{}'::jsonb);
end $$;

create or replace function public.admin_user_auth(p_user_id uuid)
returns table (last_sign_in_at timestamptz, sessions int)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me   uuid := public.nx_uid();
  v_last timestamptz;
  v_n    int := 0;
begin
  if not (public.nx_staff_can(v_me, 'view_all_servers') or public.nx_staff_can(v_me, 'reset_passwords')
          or public.nx_staff_can(v_me, 'delete_users')) then
    raise exception 'You do not have permission to do that.' using errcode = '42501';
  end if;
  select (to_jsonb(u) ->> 'last_sign_in_at')::timestamptz into v_last from auth.users u where u.id = p_user_id;
  if to_regclass('auth.sessions') is not null then
    execute 'select count(*)::int from auth.sessions where user_id = $1' into v_n using p_user_id;
  end if;
  return query select v_last, v_n;
end $$;

create or replace function public.set_role_perm(p_role text, p_perm text, p_allowed boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if public.nx_rank(v_me) < 3 then
    raise exception 'Only the owner can change staff permissions.' using errcode = '42501';
  end if;
  if p_role = 'owner' then raise exception 'The Owner always has every permission.' using errcode = '22023'; end if;
  if p_role not in ('sudo', 'admin') then raise exception 'Unknown role.' using errcode = '22023'; end if;
  if p_perm !~ '^[a-z_]{2,48}$' then raise exception 'Unknown permission.' using errcode = '22023'; end if;
  insert into public.platform_role_perms (role, perm, allowed) values (p_role, p_perm, coalesce(p_allowed, false))
  on conflict (role, perm) do update set allowed = excluded.allowed;
  perform public.nx_audit('permission', null, jsonb_build_object('role', p_role, 'perm', p_perm, 'allowed', p_allowed));
end $$;

create or replace function public.resolve_ban_appeal(p_appeal_id uuid, p_accept boolean, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('review_appeals');
  v_a  public.ban_appeals%rowtype;
begin
  select * into v_a from public.ban_appeals where id = p_appeal_id for update;
  if not found then raise exception 'That appeal no longer exists.' using errcode = 'P0002'; end if;
  if v_a.status <> 'pending' then raise exception 'That appeal was already reviewed.' using errcode = '23514'; end if;
  if v_a.user_id <> v_me and public.nx_rank(v_a.user_id) >= public.nx_rank(v_me) then
    raise exception 'You can only act on people ranked below you.' using errcode = '42501';
  end if;
  update public.ban_appeals
     set status = case when p_accept then 'accepted' else 'declined' end,
         review_note = p_note, reviewed_by = v_me, reviewed_at = now()
   where id = p_appeal_id;
  if p_accept then
    update public.profiles set is_banned = false, ban_reason = null where id = v_a.user_id;
  end if;
  perform public.nx_audit(case when p_accept then 'appeal_accept' else 'appeal_decline' end, v_a.user_id,
                          jsonb_build_object('note', p_note));
end $$;

create or replace function public.review_rank_request(p_id uuid, p_approve boolean, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('manage_roles');
  v_r  public.rank_requests%rowtype;
begin
  select * into v_r from public.rank_requests where id = p_id for update;
  if not found then raise exception 'That request no longer exists.' using errcode = 'P0002'; end if;
  if v_r.status <> 'pending' then raise exception 'That request was already reviewed.' using errcode = '23514'; end if;
  if v_r.user_id = v_me then raise exception 'You can''t review your own request.' using errcode = '42501'; end if;
  if (case v_r.role when 'sudo' then 2 else 1 end) >= public.nx_rank(v_me) then
    raise exception 'Only someone ranked above that role can review this.' using errcode = '42501';
  end if;
  update public.rank_requests
     set status = case when p_approve then 'approved' else 'declined' end,
         review_note = p_note, reviewed_by = v_me, reviewed_at = now()
   where id = p_id;
  if p_approve then
    update public.profiles set platform_role = v_r.role, is_platform_admin = true where id = v_r.user_id;
  end if;
  perform public.nx_audit(case when p_approve then 'rankup_approve' else 'rankup_decline' end, v_r.user_id,
                          jsonb_build_object('role', v_r.role, 'note', p_note));
end $$;

create or replace function public.review_storage_request(p_id uuid, p_approve boolean, p_note text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_require_staff('manage_storage');
  v_r  public.storage_requests%rowtype;
begin
  select * into v_r from public.storage_requests where id = p_id for update;
  if not found then raise exception 'That request no longer exists.' using errcode = 'P0002'; end if;
  if v_r.status <> 'pending' then raise exception 'That request was already reviewed.' using errcode = '23514'; end if;
  update public.storage_requests
     set status = case when p_approve then 'approved' else 'denied' end,
         review_note = p_note, reviewed_by = v_me, reviewed_at = now()
   where id = p_id;
  if p_approve then
    update public.profiles set drive_quota_gb = v_r.requested_gb where id = v_r.user_id;
    perform public.nx_audit('storage_quota', v_r.user_id, jsonb_build_object('to_gb', v_r.requested_gb, 'request', p_id));
  end if;
end $$;

-- =====================================================================
-- 9. RPCs: storage endpoints (cloudgate.js)
-- =====================================================================

-- Bytes used by one group, counting mirrors once.
create or replace function public.nx_storage_group_used(p_group uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  with m as (
    select baseline_bytes, measured_at from public.storage_endpoints
    where group_id = p_group and measured_at is not null
    order by measured_at desc limit 1
  )
  select coalesce((select baseline_bytes from m), 0)
       + coalesce((select sum(o.size) from public.storage_objects o
                   where o.group_id = p_group
                     and o.created_at > coalesce((select measured_at from m), '-infinity'::timestamptz)), 0)::bigint;
$$;

create or replace function public.storage_client_config()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  return jsonb_build_object(
    'category', coalesce((select category from public.storage_settings limit 1), 'nexchats-us1'),
    'cdn', (select cdn from public.storage_settings limit 1),
    'configured', exists (select 1 from public.storage_endpoints),
    'groups', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', g.id, 'name', g.name, 'capacity_bytes', g.capacity_bytes,
               -- Endpoints in a group are mirrors: count the storage once.
               'used_bytes', public.nx_storage_group_used(g.id),
               'endpoints', coalesce((
                 select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'base_url', e.base_url,
                                                     'username', e.username, 'password', e.password)
                                  order by e.position, e.created_at)
                 from public.storage_endpoints e where e.group_id = g.id), '[]'::jsonb))
             order by g.position, g.created_at)
      from public.storage_groups g), '[]'::jsonb)
  );
end $$;

create or replace function public.storage_lookup(p_key text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('key', o.key, 'group_id', o.group_id, 'endpoint_id', o.endpoint_id, 'size', o.size)
  from public.storage_objects o where o.key = p_key and auth.uid() is not null;
$$;

create or replace function public.storage_record(p_key text, p_group uuid, p_endpoint uuid, p_size bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  if p_key is null or char_length(p_key) > 1024 then raise exception 'Bad key.' using errcode = '22023'; end if;
  if not exists (select 1 from public.storage_endpoints where id = p_endpoint and group_id = p_group) then
    raise exception 'Unknown storage endpoint.' using errcode = '22023';
  end if;
  insert into public.storage_objects (key, group_id, endpoint_id, size, owner_id)
  values (p_key, p_group, p_endpoint, greatest(coalesce(p_size, 0), 0), v_me)
  on conflict (key) do update
    set group_id = excluded.group_id, endpoint_id = excluded.endpoint_id, size = excluded.size
    where public.storage_objects.owner_id is null or public.storage_objects.owner_id = v_me
       or public.nx_staff_can(v_me, 'manage_storage');
end $$;

create or replace function public.storage_forget(p_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := public.nx_uid();
begin
  delete from public.storage_objects
  where key = p_key and (owner_id is null or owner_id = v_me or public.nx_staff_can(v_me, 'manage_storage'));
end $$;

-- =====================================================================
-- 10. Grants (Supabase already has these; needed on plain Postgres)
-- =====================================================================

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on all functions in schema public to anon, authenticated;

-- =====================================================================
-- 11. Realtime
-- =====================================================================

do $$
declare
  t text;
begin
  foreach t in array array[
    'profiles', 'servers', 'server_members', 'roles', 'member_roles', 'channels',
    'messages', 'message_attachments', 'message_reactions', 'voice_sessions',
    'friendships', 'dm_participants', 'dm_messages', 'dm_message_attachments', 'dm_message_reactions'
  ] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- DELETE events carry the whole old row (the app reads old.id / old.message_id).
alter table public.messages               replica identity full;
alter table public.message_attachments    replica identity full;
alter table public.message_reactions      replica identity full;
alter table public.dm_messages            replica identity full;
alter table public.dm_message_attachments replica identity full;
alter table public.dm_message_reactions   replica identity full;
alter table public.friendships            replica identity full;
alter table public.voice_sessions         replica identity full;
alter table public.server_members         replica identity full;
alter table public.dm_participants        replica identity full;

-- Verification: every column should read true.
select
  to_regclass('public.profiles') is not null as profiles_table,
  to_regclass('public.ban_appeals') is not null as ban_appeals_table,
  to_regproc('public.resolve_ban_appeal') is not null as resolve_fn,
  to_regproc('public.nx_inbox') is not null as inbox_fn,
  (select count(*) from pg_tables where schemaname = 'public' and rowsecurity) >= 31 as rls_enabled,
  (select count(*) from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'
     and tablename in ('messages', 'dm_messages', 'friendships', 'profiles', 'voice_sessions')) = 5 as realtime_enabled;
