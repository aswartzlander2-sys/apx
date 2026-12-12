-- Antiplex core: file index (which backend holds each stored file) and server-only settings.
-- Safe to re-run.

create table if not exists antiplex.objects (
  key         text primary key,
  owner_id    uuid,
  size        bigint not null default 0,
  mime        text,
  backend     text not null default 'local' check (backend in ('local', 'nd')),
  created_at  timestamptz not null default now()
);
create index if not exists antiplex_objects_owner on antiplex.objects (owner_id);
revoke all on antiplex.objects from public, anon, authenticated;

-- Antiplex usernames are shared with the account system: 3-32 of A-Z a-z 0-9 _ . (first one a letter or digit)
-- (the profile check in schema.sql already allows 2-32 of [A-Za-z0-9_.])

-- Public/private accounts and a website link on profiles
alter table public.profiles add column if not exists is_private boolean not null default false;
alter table public.profiles add column if not exists website text check (website is null or char_length(website) <= 200);
alter table public.profiles add column if not exists pronouns text check (pronouns is null or char_length(pronouns) <= 40);
