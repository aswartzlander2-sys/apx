-- Antiplex social: follows (one-way, with requests for private accounts — separate from two-way
-- friendships), posts (photos/videos/text, likes, comments, saves, shares), 24-hour stories,
-- disappearing snaps and notifications. Everything is protected by row-level security.
-- Safe to re-run.

/* ======================= follows ======================= */
create table if not exists public.follows (
  follower_id  uuid not null references public.profiles(id) on delete cascade,
  followee_id  uuid not null references public.profiles(id) on delete cascade,
  status       text not null default 'accepted' check (status in ('pending', 'accepted')),
  created_at   timestamptz not null default now(),
  primary key (follower_id, followee_id),
  check (follower_id <> followee_id)
);
create index if not exists follows_followee on public.follows (followee_id, status);

-- Has p_a an accepted follow of p_b?
create or replace function public.ax_follows(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.follows where follower_id = p_a and followee_id = p_b and status = 'accepted');
$$;

-- Accepted friends (the two-way friend system from chat)
create or replace function public.ax_friends(p_a uuid, p_b uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.friendships where status = 'accepted'
                 and ((user_id = p_a and friend_id = p_b) or (user_id = p_b and friend_id = p_a)));
$$;

-- May the current user see p_owner's posts, stories, followers and following lists?
-- Public accounts: anyone signed in (unless blocked). Private: only approved followers.
create or replace function public.ax_can_view_user(p_owner uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when auth.uid() is null then false
    when p_owner = auth.uid() then true
    when public.nx_blocked_between(auth.uid(), p_owner) then false
    when not coalesce((select is_private from public.profiles where id = p_owner), false) then true
    else public.ax_follows(auth.uid(), p_owner)
  end;
$$;

alter table public.follows enable row level security;
drop policy if exists follows_select on public.follows;
create policy follows_select on public.follows for select to authenticated using (
  follower_id = auth.uid() or followee_id = auth.uid()
  or (status = 'accepted' and public.ax_can_view_user(followee_id) and public.ax_can_view_user(follower_id))
);
-- writes go through the RPCs below
drop policy if exists follows_delete on public.follows;
create policy follows_delete on public.follows for delete to authenticated using (follower_id = auth.uid() or followee_id = auth.uid());

-- Follow someone. Public account: following right away. Private: a request they approve.
-- Returns 'accepted' or 'pending'.
create or replace function public.follow_user(p_user uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := public.nx_uid();
  v_private boolean;
  v_status text;
begin
  if not public.nx_active(v_me) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  if p_user = v_me then raise exception 'You can''t follow yourself.' using errcode = '22023'; end if;
  select is_private into v_private from public.profiles where id = p_user;
  if not found then raise exception 'That account doesn''t exist.' using errcode = 'P0002'; end if;
  if public.nx_blocked_between(v_me, p_user) then raise exception 'You can''t follow this account.' using errcode = '42501'; end if;
  select status into v_status from public.follows where follower_id = v_me and followee_id = p_user;
  if found then return v_status; end if;
  v_status := case when v_private then 'pending' else 'accepted' end;
  insert into public.follows (follower_id, followee_id, status) values (v_me, p_user, v_status);
  return v_status;
end $$;

-- Unfollow, or cancel a pending request.
create or replace function public.unfollow_user(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.follows where follower_id = public.nx_uid() and followee_id = p_user;
end $$;

create or replace function public.accept_follow(p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.follows set status = 'accepted', created_at = now()
  where follower_id = p_from and followee_id = public.nx_uid() and status = 'pending';
  if not found then raise exception 'That follow request no longer exists.' using errcode = 'P0002'; end if;
end $$;

-- Decline a request, or remove someone who follows you.
create or replace function public.remove_follower(p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.follows where follower_id = p_from and followee_id = public.nx_uid();
end $$;

-- Switch between public and private. Going public approves every pending request.
create or replace function public.set_account_private(p_private boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_me uuid := public.nx_uid();
begin
  update public.profiles set is_private = coalesce(p_private, false) where id = v_me;
  if not coalesce(p_private, false) then
    update public.follows set status = 'accepted' where followee_id = v_me and status = 'pending';
  end if;
  return coalesce(p_private, false);
end $$;

-- Blocking someone also ends follows both ways.
create or replace function public.ax_block_unfollow()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  delete from public.follows where (follower_id = new.user_id and followee_id = new.blocked_id)
                                or (follower_id = new.blocked_id and followee_id = new.user_id);
  return new;
end $$;
drop trigger if exists ax_block_unfollow on public.blocked_users;
create trigger ax_block_unfollow after insert on public.blocked_users for each row execute function public.ax_block_unfollow();

/* ======================= posts ======================= */
create table if not exists public.posts (
  id              uuid primary key default gen_random_uuid(),
  author_id       uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  caption         text check (char_length(caption) <= 2200),
  visibility      text not null default 'public' check (visibility in ('public', 'followers', 'friends', 'only_me')),
  location        text check (char_length(location) <= 100),
  shared_post_id  uuid references public.posts(id) on delete set null,
  comments_off    boolean not null default false,
  hide_likes      boolean not null default false,
  edited_at       timestamptz,
  created_at      timestamptz not null default now()
);
create index if not exists posts_author on public.posts (author_id, created_at desc);
create index if not exists posts_created on public.posts (created_at desc);

create table if not exists public.post_media (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references public.posts(id) on delete cascade,
  url         text not null,
  key         text,
  mime_type   text,
  width       int,
  height      int,
  position    int not null default 0
);
create index if not exists post_media_post on public.post_media (post_id, position);
create index if not exists post_media_key on public.post_media (key);

create table if not exists public.post_likes (
  post_id     uuid not null references public.posts(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  created_at  timestamptz not null default now(),
  primary key (post_id, user_id)
);
create index if not exists post_likes_user on public.post_likes (user_id);

create table if not exists public.post_comments (
  id           uuid primary key default gen_random_uuid(),
  post_id      uuid not null references public.posts(id) on delete cascade,
  author_id    uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  content      text not null check (char_length(btrim(content)) between 1 and 2200),
  reply_to_id  uuid references public.post_comments(id) on delete cascade,
  created_at   timestamptz not null default now()
);
create index if not exists post_comments_post on public.post_comments (post_id, created_at);

create table if not exists public.comment_likes (
  comment_id  uuid not null references public.post_comments(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  created_at  timestamptz not null default now(),
  primary key (comment_id, user_id)
);

create table if not exists public.saved_posts (
  user_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  post_id     uuid not null references public.posts(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, post_id)
);

-- May the current user see a post by this author with this visibility? (works on a row that is
-- still being written, so it's what the posts policy uses)
create or replace function public.ax_post_visible(p_author uuid, p_visibility text)
returns boolean language sql stable security definer set search_path = public as $$
  select p_author = auth.uid()
      or (public.ax_can_view_user(p_author) and case p_visibility
            when 'public' then true
            when 'followers' then public.ax_follows(auth.uid(), p_author) or public.ax_friends(auth.uid(), p_author)
            when 'friends' then public.ax_friends(auth.uid(), p_author)
            else false end)
      or public.nx_staff_can(auth.uid(), 'view_all_servers');
$$;

-- May the current user see this post?
create or replace function public.ax_can_view_post(p_post uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.posts p where p.id = p_post and (
      p.author_id = auth.uid()
      or (public.ax_can_view_user(p.author_id) and case p.visibility
            when 'public' then true
            when 'followers' then public.ax_follows(auth.uid(), p.author_id) or public.ax_friends(auth.uid(), p.author_id)
            when 'friends' then public.ax_friends(auth.uid(), p.author_id)
            else false end)
      or public.nx_staff_can(auth.uid(), 'view_all_servers')
    ));
$$;

alter table public.posts enable row level security;
drop policy if exists posts_select on public.posts;
create policy posts_select on public.posts for select to authenticated using (public.ax_post_visible(author_id, visibility));
drop policy if exists posts_insert on public.posts;
create policy posts_insert on public.posts for insert to authenticated with check (author_id = auth.uid() and public.nx_can_post(auth.uid()));
drop policy if exists posts_update on public.posts;
create policy posts_update on public.posts for update to authenticated using (author_id = auth.uid()) with check (author_id = auth.uid());
drop policy if exists posts_delete on public.posts;
create policy posts_delete on public.posts for delete to authenticated using (author_id = auth.uid() or public.nx_staff_can(auth.uid(), 'delete_messages'));

alter table public.post_media enable row level security;
drop policy if exists post_media_select on public.post_media;
create policy post_media_select on public.post_media for select to authenticated using (public.ax_can_view_post(post_id));
drop policy if exists post_media_write on public.post_media;
create policy post_media_write on public.post_media for all to authenticated
  using (exists (select 1 from public.posts p where p.id = post_id and p.author_id = auth.uid()))
  with check (exists (select 1 from public.posts p where p.id = post_id and p.author_id = auth.uid()));

alter table public.post_likes enable row level security;
drop policy if exists post_likes_select on public.post_likes;
create policy post_likes_select on public.post_likes for select to authenticated using (public.ax_can_view_post(post_id) and not public.nx_blocked_between(auth.uid(), user_id));
drop policy if exists post_likes_insert on public.post_likes;
create policy post_likes_insert on public.post_likes for insert to authenticated with check (user_id = auth.uid() and public.ax_can_view_post(post_id) and public.nx_active(auth.uid()));
drop policy if exists post_likes_delete on public.post_likes;
create policy post_likes_delete on public.post_likes for delete to authenticated using (user_id = auth.uid());

alter table public.post_comments enable row level security;
drop policy if exists post_comments_select on public.post_comments;
create policy post_comments_select on public.post_comments for select to authenticated using (public.ax_can_view_post(post_id) and not public.nx_blocked_between(auth.uid(), author_id));
drop policy if exists post_comments_insert on public.post_comments;
create policy post_comments_insert on public.post_comments for insert to authenticated with check (
  author_id = auth.uid() and public.nx_can_post(auth.uid()) and public.ax_can_view_post(post_id)
  and not exists (select 1 from public.posts p where p.id = post_id and p.comments_off and p.author_id <> auth.uid())
  and not public.nx_blocked_between(auth.uid(), (select author_id from public.posts where id = post_id)));
drop policy if exists post_comments_delete on public.post_comments;
create policy post_comments_delete on public.post_comments for delete to authenticated using (
  author_id = auth.uid() or exists (select 1 from public.posts p where p.id = post_id and p.author_id = auth.uid())
  or public.nx_staff_can(auth.uid(), 'delete_messages'));

alter table public.comment_likes enable row level security;
drop policy if exists comment_likes_select on public.comment_likes;
create policy comment_likes_select on public.comment_likes for select to authenticated using (exists (select 1 from public.post_comments c where c.id = comment_id));
drop policy if exists comment_likes_insert on public.comment_likes;
create policy comment_likes_insert on public.comment_likes for insert to authenticated with check (user_id = auth.uid() and exists (select 1 from public.post_comments c where c.id = comment_id));
drop policy if exists comment_likes_delete on public.comment_likes;
create policy comment_likes_delete on public.comment_likes for delete to authenticated using (user_id = auth.uid());

alter table public.saved_posts enable row level security;
drop policy if exists saved_posts_own on public.saved_posts;
create policy saved_posts_own on public.saved_posts for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and public.ax_can_view_post(post_id));

-- Creates a post with its media in one go. p_media: [{url, key, mime_type, width, height}]
create or replace function public.create_post(p_caption text, p_visibility text default 'public', p_media jsonb default '[]',
                                              p_location text default null, p_shared uuid default null,
                                              p_comments_off boolean default false, p_hide_likes boolean default false)
returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_id uuid;
  v_m jsonb;
  v_i int := 0;
begin
  if coalesce(btrim(p_caption), '') = '' and jsonb_array_length(coalesce(p_media, '[]')) = 0 and p_shared is null then
    raise exception 'Add a photo, a video or some text.' using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_media, '[]')) > 10 then raise exception 'A post can have up to 10 photos or videos.' using errcode = '22023'; end if;
  if p_shared is not null and not public.ax_can_view_post(p_shared) then raise exception 'That post isn''t available.' using errcode = '42501'; end if;
  insert into public.posts (author_id, caption, visibility, location, shared_post_id, comments_off, hide_likes)
  values (auth.uid(), nullif(btrim(p_caption), ''), coalesce(p_visibility, 'public'), nullif(btrim(p_location), ''), p_shared, coalesce(p_comments_off, false), coalesce(p_hide_likes, false))
  returning id into v_id;
  for v_m in select * from jsonb_array_elements(coalesce(p_media, '[]')) loop
    if coalesce(v_m ->> 'key', '') !~ ('^social/' || auth.uid()::text || '/') then
      raise exception 'Upload the file first.' using errcode = '22023';
    end if;
    insert into public.post_media (post_id, url, key, mime_type, width, height, position)
    values (v_id, v_m ->> 'url', v_m ->> 'key', v_m ->> 'mime_type', (v_m ->> 'width')::int, (v_m ->> 'height')::int, v_i);
    v_i := v_i + 1;
  end loop;
  return v_id;
end $$;

-- Like / unlike; returns the new state.
create or replace function public.toggle_like(p_post uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  delete from public.post_likes where post_id = p_post and user_id = auth.uid();
  if found then return false; end if;
  insert into public.post_likes (post_id, user_id) values (p_post, auth.uid());
  return true;
end $$;

create or replace function public.toggle_save(p_post uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  delete from public.saved_posts where post_id = p_post and user_id = auth.uid();
  if found then return false; end if;
  insert into public.saved_posts (post_id, user_id) values (p_post, auth.uid());
  return true;
end $$;

create or replace function public.toggle_comment_like(p_comment uuid)
returns boolean language plpgsql security invoker set search_path = public as $$
begin
  delete from public.comment_likes where comment_id = p_comment and user_id = auth.uid();
  if found then return false; end if;
  insert into public.comment_likes (comment_id, user_id) values (p_comment, auth.uid());
  return true;
end $$;

-- Small public profile card (never private columns)
create or replace function public.ax_card(p_user uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', p.id, 'username', p.username, 'display_name', p.display_name, 'avatar_url', p.avatar_url,
    'accent_color', p.accent_color, 'is_private', p.is_private, 'is_nitro', p.is_nitro, 'platform_role', p.platform_role)
  from public.profiles p where p.id = p_user;
$$;

-- One post as the app shows it (runs as the caller, so RLS applies to everything inside).
create or replace function public.ax_post_json(p public.posts)
returns jsonb language sql stable security invoker set search_path = public as $$
  select jsonb_build_object(
    'id', p.id, 'author_id', p.author_id, 'caption', p.caption, 'visibility', p.visibility, 'location', p.location,
    'comments_off', p.comments_off, 'hide_likes', p.hide_likes, 'edited_at', p.edited_at, 'created_at', p.created_at,
    'author', public.ax_card(p.author_id),
    'media', coalesce((select jsonb_agg(jsonb_build_object('url', m.url, 'key', m.key, 'mime_type', m.mime_type, 'width', m.width, 'height', m.height) order by m.position)
                       from public.post_media m where m.post_id = p.id), '[]'::jsonb),
    'likes', case when p.hide_likes and p.author_id <> auth.uid() then null else (select count(*) from public.post_likes l where l.post_id = p.id) end,
    'liked', exists (select 1 from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
    'saved', exists (select 1 from public.saved_posts s where s.post_id = p.id and s.user_id = auth.uid()),
    'comments', (select count(*) from public.post_comments c where c.post_id = p.id),
    'liked_by', (select jsonb_agg(public.ax_card(l.user_id)) from (select user_id from public.post_likes l
                   where l.post_id = p.id and (public.ax_follows(auth.uid(), l.user_id) or public.ax_friends(auth.uid(), l.user_id))
                   order by l.created_at desc limit 2) l),
    'shared', case when p.shared_post_id is null then null else
      coalesce((select jsonb_build_object('id', s.id, 'caption', s.caption, 'created_at', s.created_at, 'author', public.ax_card(s.author_id),
                  'media', coalesce((select jsonb_agg(jsonb_build_object('url', m.url, 'mime_type', m.mime_type, 'width', m.width, 'height', m.height) order by m.position)
                                     from public.post_media m where m.post_id = s.id), '[]'::jsonb))
                from public.posts s where s.id = p.shared_post_id), jsonb_build_object('id', p.shared_post_id, 'unavailable', true)) end
  );
$$;

-- Home feed: you, people you follow and your friends — newest first, paged by time.
create or replace function public.feed(p_before timestamptz default null, p_limit int default 15)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(p) from public.posts p
  where (p.author_id = auth.uid()
         or public.ax_follows(auth.uid(), p.author_id)
         or public.ax_friends(auth.uid(), p.author_id))
    and (p_before is null or p.created_at < p_before)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 15), 1), 50);
$$;

-- Explore: public posts from public accounts you don't follow yet (and everyone's, if you follow no one)
create or replace function public.explore(p_before timestamptz default null, p_limit int default 24)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(p) from public.posts p
  join public.profiles a on a.id = p.author_id
  where p.visibility = 'public' and not a.is_private and p.author_id <> auth.uid()
    and (p_before is null or p.created_at < p_before)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 24), 1), 60);
$$;

create or replace function public.user_posts(p_user uuid, p_before timestamptz default null, p_limit int default 24)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(p) from public.posts p
  where p.author_id = p_user and (p_before is null or p.created_at < p_before)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 24), 1), 60);
$$;

create or replace function public.saved_feed(p_before timestamptz default null, p_limit int default 24)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(p) from public.saved_posts s join public.posts p on p.id = s.post_id
  where s.user_id = auth.uid() and (p_before is null or s.created_at < p_before)
  order by s.created_at desc
  limit least(greatest(coalesce(p_limit, 24), 1), 60);
$$;

create or replace function public.get_post(p_post uuid)
returns jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(p) from public.posts p where p.id = p_post;
$$;

create or replace function public.post_comments_list(p_post uuid)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select jsonb_build_object('id', c.id, 'post_id', c.post_id, 'content', c.content, 'reply_to_id', c.reply_to_id, 'created_at', c.created_at,
    'author', public.ax_card(c.author_id), 'author_id', c.author_id,
    'likes', (select count(*) from public.comment_likes l where l.comment_id = c.id),
    'liked', exists (select 1 from public.comment_likes l where l.comment_id = c.id and l.user_id = auth.uid()))
  from public.post_comments c where c.post_id = p_post order by c.created_at;
$$;

/* ======================= profile page ======================= */
-- Everything a profile page needs, in one call. Private accounts show their header to everyone
-- but posts / followers / following only to approved followers.
create or replace function public.profile_view(p_username text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_me uuid := public.nx_uid();
  p public.profiles;
  v_can boolean;
  v_rel jsonb;
begin
  select * into p from public.profiles where lower(username) = lower(btrim(regexp_replace(p_username, '^@', '')));
  if not found then return null; end if;
  v_can := public.ax_can_view_user(p.id);
  v_rel := jsonb_build_object(
    'me', p.id = v_me,
    'following', (select status from public.follows where follower_id = v_me and followee_id = p.id),
    'follows_me', (select status from public.follows where follower_id = p.id and followee_id = v_me),
    'friend', (select case when status = 'accepted' then 'friends' when user_id = v_me then 'sent' else 'received' end
               from public.friendships where (user_id = v_me and friend_id = p.id) or (user_id = p.id and friend_id = v_me) limit 1),
    'blocked', exists (select 1 from public.blocked_users where user_id = v_me and blocked_id = p.id),
    'blocked_me', exists (select 1 from public.blocked_users where user_id = p.id and blocked_id = v_me),
    'mutuals', (select count(*) from public.follows a join public.follows b on b.follower_id = a.followee_id
                where a.follower_id = v_me and a.status = 'accepted' and b.followee_id = p.id and b.status = 'accepted'));
  return jsonb_build_object(
    'id', p.id, 'username', p.username, 'display_name', p.display_name, 'bio', p.bio, 'avatar_url', p.avatar_url,
    'banner_url', p.banner_url, 'accent_color', p.accent_color, 'is_private', p.is_private, 'website', p.website,
    'pronouns', p.pronouns, 'is_nitro', p.is_nitro, 'platform_role', p.platform_role, 'created_at', p.created_at,
    'can_view', v_can,
    'posts', (select count(*) from public.posts where author_id = p.id and (v_can and public.ax_can_view_post(id))),
    'followers', (select count(*) from public.follows where followee_id = p.id and status = 'accepted'),
    'following', (select count(*) from public.follows where follower_id = p.id and status = 'accepted'),
    'friends', public.ax_friend_count(p.id),
    'relation', v_rel);
end $$;

-- Followers / following lists (respects private accounts)
create or replace function public.follow_list(p_user uuid, p_kind text default 'followers')
returns setof jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me uuid := public.nx_uid();
begin
  if not public.ax_can_view_user(p_user) then raise exception 'This account is private.' using errcode = '42501'; end if;
  if p_kind = 'following' then
    return query select public.ax_card(f.followee_id) || jsonb_build_object('you_follow', (select status from public.follows x where x.follower_id = v_me and x.followee_id = f.followee_id))
      from public.follows f where f.follower_id = p_user and f.status = 'accepted' and not public.nx_blocked_between(v_me, f.followee_id) order by f.created_at desc;
  else
    return query select public.ax_card(f.follower_id) || jsonb_build_object('you_follow', (select status from public.follows x where x.follower_id = v_me and x.followee_id = f.follower_id))
      from public.follows f where f.followee_id = p_user and f.status = 'accepted' and not public.nx_blocked_between(v_me, f.follower_id) order by f.created_at desc;
  end if;
end $$;

create or replace function public.follow_requests()
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(f.follower_id) || jsonb_build_object('requested_at', f.created_at)
  from public.follows f where f.followee_id = auth.uid() and f.status = 'pending' order by f.created_at desc;
$$;

-- People search + suggestions (friends of friends / people your follows follow)
create or replace function public.search_people(p_query text, p_limit int default 20)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(p.id) || jsonb_build_object('you_follow', (select status from public.follows x where x.follower_id = auth.uid() and x.followee_id = p.id),
                                                     'followers', (select count(*) from public.follows f where f.followee_id = p.id and f.status = 'accepted'))
  from public.profiles p
  where p.id <> auth.uid() and not p.is_banned and not public.nx_blocked_between(auth.uid(), p.id)
    and (p.username ilike '%' || btrim(p_query) || '%' or p.display_name ilike '%' || btrim(p_query) || '%')
  order by (lower(p.username) = lower(btrim(p_query))) desc, length(p.username)
  limit least(greatest(coalesce(p_limit, 20), 1), 50);
$$;

create or replace function public.suggested_people(p_limit int default 10)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(p.id) || jsonb_build_object('mutuals', s.n, 'followers', (select count(*) from public.follows f where f.followee_id = p.id and f.status = 'accepted'))
  from (
    select b.followee_id as id, count(*) as n from public.follows a
    join public.follows b on b.follower_id = a.followee_id and b.status = 'accepted'
    where a.follower_id = auth.uid() and a.status = 'accepted' and b.followee_id <> auth.uid()
    group by b.followee_id
    union all
    select p2.id, 0 from public.profiles p2 where p2.id <> auth.uid()
  ) s join public.profiles p on p.id = s.id
  where not p.is_banned and not public.nx_blocked_between(auth.uid(), p.id)
    and not exists (select 1 from public.follows f where f.follower_id = auth.uid() and f.followee_id = p.id)
  group by p.id, s.n
  order by max(s.n) desc, p.created_at desc
  limit least(greatest(coalesce(p_limit, 10), 1), 30);
$$;

/* ======================= stories (24 hours) ======================= */
create table if not exists public.stories (
  id          uuid primary key default gen_random_uuid(),
  author_id   uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  url         text not null,
  key         text,
  mime_type   text,
  caption     text check (char_length(caption) <= 300),
  audience    text not null default 'followers' check (audience in ('followers', 'friends')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '24 hours'
);
create index if not exists stories_author on public.stories (author_id, created_at);

create table if not exists public.story_views (
  story_id   uuid not null references public.stories(id) on delete cascade,
  viewer_id  uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  viewed_at  timestamptz not null default now(),
  primary key (story_id, viewer_id)
);

create or replace function public.ax_can_view_story(p_story uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.stories s where s.id = p_story and (
    s.author_id = auth.uid()
    or (s.expires_at > now() and public.ax_can_view_user(s.author_id) and case s.audience
          when 'friends' then public.ax_friends(auth.uid(), s.author_id)
          else public.ax_follows(auth.uid(), s.author_id) or public.ax_friends(auth.uid(), s.author_id)
               or not coalesce((select is_private from public.profiles where id = s.author_id), false) end)));
$$;

alter table public.stories enable row level security;
drop policy if exists stories_select on public.stories;
create policy stories_select on public.stories for select to authenticated using (author_id = auth.uid() or public.ax_can_view_story(id));
drop policy if exists stories_insert on public.stories;
create policy stories_insert on public.stories for insert to authenticated with check (author_id = auth.uid() and public.nx_can_post(auth.uid()) and coalesce(key, '') ~ ('^social/' || auth.uid()::text || '/'));
drop policy if exists stories_delete on public.stories;
create policy stories_delete on public.stories for delete to authenticated using (author_id = auth.uid() or public.nx_staff_can(auth.uid(), 'delete_messages'));

alter table public.story_views enable row level security;
drop policy if exists story_views_select on public.story_views;
create policy story_views_select on public.story_views for select to authenticated using (
  viewer_id = auth.uid() or exists (select 1 from public.stories s where s.id = story_id and s.author_id = auth.uid()));
drop policy if exists story_views_insert on public.story_views;
create policy story_views_insert on public.story_views for insert to authenticated with check (viewer_id = auth.uid() and public.ax_can_view_story(story_id));

-- The story tray: one entry per person with live stories (you first), unseen first.
create or replace function public.story_tray()
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_card(s.author_id) || jsonb_build_object(
    'stories', jsonb_agg(jsonb_build_object('id', s.id, 'url', s.url, 'mime_type', s.mime_type, 'caption', s.caption, 'created_at', s.created_at,
                                            'seen', exists (select 1 from public.story_views v where v.story_id = s.id and v.viewer_id = auth.uid()),
                                            'views', case when s.author_id = auth.uid() then (select count(*) from public.story_views v where v.story_id = s.id) end)
                         order by s.created_at),
    'unseen', bool_or(not exists (select 1 from public.story_views v where v.story_id = s.id and v.viewer_id = auth.uid())),
    'latest', max(s.created_at))
  from public.stories s
  where s.expires_at > now()
    and (s.author_id = auth.uid() or public.ax_follows(auth.uid(), s.author_id) or public.ax_friends(auth.uid(), s.author_id))
  group by s.author_id
  order by (s.author_id = auth.uid()) desc, bool_or(not exists (select 1 from public.story_views v where v.story_id = s.id and v.viewer_id = auth.uid())) desc, max(s.created_at) desc;
$$;

create or replace function public.story_viewers(p_story uuid)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(v.viewer_id) || jsonb_build_object('viewed_at', v.viewed_at)
  from public.story_views v join public.stories s on s.id = v.story_id
  where v.story_id = p_story and s.author_id = auth.uid() order by v.viewed_at desc;
$$;

/* ======================= snaps (disappearing) ======================= */
-- A snap is sent to one or more friends. The recipient can open it once; it stays viewable for its
-- timer (plus a short grace period), then the file can no longer be loaded. Unopened snaps expire
-- after 30 days.
create table if not exists public.snaps (
  id            uuid primary key default gen_random_uuid(),
  sender_id     uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  recipient_id  uuid not null references public.profiles(id) on delete cascade,
  url           text not null,
  key           text,
  mime_type     text,
  caption       text check (char_length(caption) <= 250),
  duration_s    int not null default 10 check (duration_s between 1 and 60),
  opened_at     timestamptz,
  screenshot_at timestamptz,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '30 days'
);
create index if not exists snaps_recipient on public.snaps (recipient_id, created_at desc);
create index if not exists snaps_sender on public.snaps (sender_id, created_at desc);

alter table public.snaps enable row level security;
drop policy if exists snaps_select on public.snaps;
-- metadata (who/when/opened) is visible to both people; the file itself is gated in ax_can_read
create policy snaps_select on public.snaps for select to authenticated using (sender_id = auth.uid() or recipient_id = auth.uid());
drop policy if exists snaps_delete on public.snaps;
create policy snaps_delete on public.snaps for delete to authenticated using (sender_id = auth.uid() and opened_at is null);

create or replace function public.send_snap(p_to uuid[], p_url text, p_key text, p_mime text default null, p_caption text default null, p_duration int default 10)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := public.nx_uid();
  v_to uuid;
  v_n int := 0;
begin
  if not public.nx_can_post(v_me) then raise exception 'You can''t send snaps right now.' using errcode = '42501'; end if;
  if coalesce(p_key, '') !~ ('^social/' || v_me::text || '/snap/') then raise exception 'Upload the snap first.' using errcode = '22023'; end if;
  if coalesce(array_length(p_to, 1), 0) = 0 then raise exception 'Pick who gets it.' using errcode = '22023'; end if;
  if array_length(p_to, 1) > 50 then raise exception 'Up to 50 people at a time.' using errcode = '22023'; end if;
  foreach v_to in array p_to loop
    if v_to = v_me then continue; end if;
    if not public.ax_friends(v_me, v_to) or public.nx_blocked_between(v_me, v_to) then
      raise exception 'Snaps go to friends only.' using errcode = '42501';
    end if;
    insert into public.snaps (sender_id, recipient_id, url, key, mime_type, caption, duration_s)
    values (v_me, v_to, p_url, p_key, p_mime, nullif(btrim(p_caption), ''), greatest(1, least(coalesce(p_duration, 10), 60)));
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- Opening a snap starts its timer. Returns what the viewer needs.
create or replace function public.open_snap(p_snap uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := public.nx_uid();
  s public.snaps;
begin
  select * into s from public.snaps where id = p_snap and recipient_id = v_me;
  if not found then raise exception 'That snap isn''t here anymore.' using errcode = 'P0002'; end if;
  if s.opened_at is not null and s.opened_at + make_interval(secs => s.duration_s + 30) < now() then
    raise exception 'That snap was already opened.' using errcode = '42501';
  end if;
  if s.expires_at < now() then raise exception 'That snap expired.' using errcode = '42501'; end if;
  if s.opened_at is null then update public.snaps set opened_at = now() where id = p_snap returning * into s; end if;
  return jsonb_build_object('id', s.id, 'url', s.url, 'mime_type', s.mime_type, 'caption', s.caption, 'duration_s', s.duration_s,
                            'opened_at', s.opened_at, 'sender', public.ax_card(s.sender_id));
end $$;

create or replace function public.snap_screenshot(p_snap uuid)
returns void language sql security definer set search_path = public as $$
  update public.snaps set screenshot_at = coalesce(screenshot_at, now()) where id = p_snap and recipient_id = auth.uid();
$$;

-- Days in a row two people have both sent each other a snap (a "streak")
create or replace function public.ax_streak(p_a uuid, p_b uuid)
returns int language plpgsql stable security definer set search_path = public as $$
declare
  v_day date := (now() at time zone 'utc')::date;
  v_n int := 0;
begin
  -- today counts if both sent today; otherwise the streak may still be alive from yesterday
  if not (exists (select 1 from public.snaps where sender_id = p_a and recipient_id = p_b and (created_at at time zone 'utc')::date = v_day)
          and exists (select 1 from public.snaps where sender_id = p_b and recipient_id = p_a and (created_at at time zone 'utc')::date = v_day)) then
    v_day := v_day - 1;
  end if;
  loop
    exit when not (exists (select 1 from public.snaps where sender_id = p_a and recipient_id = p_b and (created_at at time zone 'utc')::date = v_day)
                   and exists (select 1 from public.snaps where sender_id = p_b and recipient_id = p_a and (created_at at time zone 'utc')::date = v_day));
    v_n := v_n + 1;
    v_day := v_day - 1;
    exit when v_n > 3650;
  end loop;
  return v_n;
end $$;

-- Snap inbox: one row per friend with your latest snap activity, streak and unopened count.
create or replace function public.snap_inbox()
returns setof jsonb language sql stable security definer set search_path = public as $$
  with mine as (
    select case when s.sender_id = auth.uid() then s.recipient_id else s.sender_id end as other, s.*
    from public.snaps s where (s.sender_id = auth.uid() or s.recipient_id = auth.uid()) and s.created_at > now() - interval '30 days'
  ), last as (
    select distinct on (other) * from mine order by other, created_at desc
  )
  select public.ax_card(l.other) || jsonb_build_object(
    'last_at', l.created_at, 'last_dir', case when l.sender_id = auth.uid() then 'sent' else 'received' end,
    'last_opened', l.opened_at is not null, 'last_kind', case when l.mime_type like 'video/%' then 'video' else 'photo' end,
    'screenshot', l.screenshot_at is not null,
    'unopened', (select jsonb_agg(jsonb_build_object('id', m.id, 'mime_type', m.mime_type, 'created_at', m.created_at) order by m.created_at)
                 from mine m where m.other = l.other and m.recipient_id = auth.uid() and m.opened_at is null and m.expires_at > now()),
    'streak', public.ax_streak(auth.uid(), l.other))
  from last l order by l.created_at desc;
$$;

/* ======================= notifications ======================= */
create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  actor_id    uuid references public.profiles(id) on delete cascade,
  kind        text not null check (kind in ('follow', 'follow_request', 'follow_accepted', 'like', 'comment', 'comment_like', 'mention', 'snap', 'story_reply', 'share', 'friend_request', 'friend_accepted')),
  post_id     uuid references public.posts(id) on delete cascade,
  comment_id  uuid references public.post_comments(id) on delete cascade,
  text        text,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index if not exists notifications_user on public.notifications (user_id, created_at desc);

alter table public.notifications enable row level security;
drop policy if exists notifications_own on public.notifications;
create policy notifications_own on public.notifications for select to authenticated using (user_id = auth.uid());
drop policy if exists notifications_update on public.notifications;
create policy notifications_update on public.notifications for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists notifications_delete on public.notifications;
create policy notifications_delete on public.notifications for delete to authenticated using (user_id = auth.uid());

create or replace function public.ax_notify(p_user uuid, p_actor uuid, p_kind text, p_post uuid default null, p_comment uuid default null, p_text text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_user = p_actor or public.nx_blocked_between(p_user, p_actor) then return; end if;
  -- one "like" notification per person per post
  if p_kind in ('like', 'follow', 'follow_request') then
    delete from public.notifications where user_id = p_user and actor_id = p_actor and kind = p_kind and post_id is not distinct from p_post;
  end if;
  insert into public.notifications (user_id, actor_id, kind, post_id, comment_id, text) values (p_user, p_actor, p_kind, p_post, p_comment, left(p_text, 200));
end $$;

create or replace function public.ax_notify_follow()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.ax_notify(new.followee_id, new.follower_id, case when new.status = 'pending' then 'follow_request' else 'follow' end);
  elsif tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    delete from public.notifications where user_id = new.followee_id and actor_id = new.follower_id and kind = 'follow_request';
    perform public.ax_notify(new.follower_id, new.followee_id, 'follow_accepted');
    perform public.ax_notify(new.followee_id, new.follower_id, 'follow');
  elsif tg_op = 'DELETE' then
    delete from public.notifications where user_id = old.followee_id and actor_id = old.follower_id and kind in ('follow', 'follow_request');
  end if;
  return null;
end $$;
drop trigger if exists ax_notify_follow on public.follows;
create trigger ax_notify_follow after insert or update or delete on public.follows for each row execute function public.ax_notify_follow();

create or replace function public.ax_notify_like()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.ax_notify((select author_id from public.posts where id = new.post_id), new.user_id, 'like', new.post_id);
  else
    delete from public.notifications where actor_id = old.user_id and kind = 'like' and post_id = old.post_id;
  end if;
  return null;
end $$;
drop trigger if exists ax_notify_like on public.post_likes;
create trigger ax_notify_like after insert or delete on public.post_likes for each row execute function public.ax_notify_like();

create or replace function public.ax_notify_comment()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  perform public.ax_notify((select author_id from public.posts where id = new.post_id), new.author_id, 'comment', new.post_id, new.id, new.content);
  if new.reply_to_id is not null then
    perform public.ax_notify((select author_id from public.post_comments where id = new.reply_to_id), new.author_id, 'comment', new.post_id, new.id, new.content);
  end if;
  -- @mentions
  for v_name in select distinct (regexp_matches(new.content, '@([A-Za-z0-9_.]{2,32})', 'g'))[1] loop
    perform public.ax_notify((select id from public.profiles where lower(username) = lower(v_name)), new.author_id, 'mention', new.post_id, new.id, new.content);
  end loop;
  return null;
end $$;
drop trigger if exists ax_notify_comment on public.post_comments;
create trigger ax_notify_comment after insert on public.post_comments for each row execute function public.ax_notify_comment();

create or replace function public.ax_notify_post()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if new.shared_post_id is not null then
    perform public.ax_notify((select author_id from public.posts where id = new.shared_post_id), new.author_id, 'share', new.shared_post_id);
  end if;
  for v_name in select distinct (regexp_matches(coalesce(new.caption, ''), '@([A-Za-z0-9_.]{2,32})', 'g'))[1] loop
    perform public.ax_notify((select id from public.profiles where lower(username) = lower(v_name)), new.author_id, 'mention', new.id, null, new.caption);
  end loop;
  return null;
end $$;
drop trigger if exists ax_notify_post on public.posts;
create trigger ax_notify_post after insert on public.posts for each row execute function public.ax_notify_post();

create or replace function public.ax_notify_snap()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.ax_notify(new.recipient_id, new.sender_id, 'snap');
  return null;
end $$;
drop trigger if exists ax_notify_snap on public.snaps;
create trigger ax_notify_snap after insert on public.snaps for each row execute function public.ax_notify_snap();

create or replace function public.ax_notify_friend()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and new.status = 'pending' then
    perform public.ax_notify(new.friend_id, new.user_id, 'friend_request');
  elsif tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    delete from public.notifications where user_id = new.friend_id and actor_id = new.user_id and kind = 'friend_request';
    perform public.ax_notify(new.user_id, new.friend_id, 'friend_accepted');
  end if;
  return null;
end $$;
drop trigger if exists ax_notify_friend on public.friendships;
create trigger ax_notify_friend after insert or update on public.friendships for each row execute function public.ax_notify_friend();

create or replace function public.notifications_list(p_before timestamptz default null, p_limit int default 40)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select jsonb_build_object('id', n.id, 'kind', n.kind, 'text', n.text, 'created_at', n.created_at, 'read_at', n.read_at,
    'post_id', n.post_id, 'comment_id', n.comment_id, 'actor', public.ax_card(n.actor_id),
    'thumb', (select m.url from public.post_media m where m.post_id = n.post_id order by m.position limit 1),
    'you_follow', (select status from public.follows x where x.follower_id = auth.uid() and x.followee_id = n.actor_id))
  from public.notifications n where n.user_id = auth.uid() and (p_before is null or n.created_at < p_before)
  order by n.created_at desc limit least(greatest(coalesce(p_limit, 40), 1), 100);
$$;

create or replace function public.notifications_read()
returns void language sql security invoker set search_path = public as $$
  update public.notifications set read_at = now() where user_id = auth.uid() and read_at is null;
$$;

/* ======================= grants + realtime ======================= */
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on all functions in schema public to anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['follows', 'posts', 'post_likes', 'post_comments', 'stories', 'snaps', 'notifications', 'announcements'] loop
    if to_regclass('public.' || t) is not null and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

/* ======================= private accounts never post to everyone ======================= */
create or replace function public.ax_private_no_public()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.visibility = 'public' and coalesce((select is_private from public.profiles where id = new.author_id), false) then
    new.visibility := 'followers';
  end if;
  return new;
end $$;
drop trigger if exists ax_private_no_public on public.posts;
create trigger ax_private_no_public before insert or update of visibility on public.posts
  for each row execute function public.ax_private_no_public();

-- going private also turns your "Everyone" posts into followers-only posts
create or replace function public.ax_private_posts()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.is_private and not coalesce(old.is_private, false) then
    update public.posts set visibility = 'followers' where author_id = new.id and visibility = 'public';
  end if;
  return new;
end $$;
drop trigger if exists ax_private_posts on public.profiles;
create trigger ax_private_posts after update of is_private on public.profiles
  for each row execute function public.ax_private_posts();

/* ======================= memories (your saved snaps) ======================= */
create table if not exists public.memories (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  url         text not null,
  key         text not null,
  mime_type   text,
  caption     text check (char_length(caption) <= 250),
  created_at  timestamptz not null default now()
);
create index if not exists memories_owner on public.memories (owner_id, created_at desc);
alter table public.memories enable row level security;
drop policy if exists memories_own on public.memories;
create policy memories_own on public.memories for all to authenticated
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid() and key ~ ('^social/' || auth.uid()::text || '/'));
grant select, insert, update, delete on public.memories to authenticated;

-- your snap history with one friend (who sent what, when, opened or not — never the pictures)
create or replace function public.snap_history(p_other uuid, p_limit int default 60)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', s.id, 'dir', case when s.sender_id = auth.uid() then 'sent' else 'received' end,
    'kind', case when s.mime_type like 'video/%' then 'video' else 'photo' end, 'caption_hint', s.caption is not null,
    'created_at', s.created_at, 'opened_at', s.opened_at, 'screenshot', s.screenshot_at is not null,
    'can_open', s.recipient_id = auth.uid() and s.opened_at is null and s.expires_at > now())
  from public.snaps s
  where (s.sender_id = auth.uid() and s.recipient_id = p_other) or (s.sender_id = p_other and s.recipient_id = auth.uid())
  order by s.created_at desc limit least(greatest(coalesce(p_limit, 60), 1), 200);
$$;
grant execute on function public.snap_history(uuid, int) to authenticated;

/* ======================= one relationship: a follow is a friend request ======================= */
-- Following someone also asks them to be friends; accepting (or them following you back) makes you
-- friends. Friends always see each other's posts and stories, even on private accounts.
create or replace function public.ax_can_view_user(p_owner uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when auth.uid() is null then false
    when p_owner = auth.uid() then true
    when public.nx_blocked_between(auth.uid(), p_owner) then false
    when not coalesce((select is_private from public.profiles where id = p_owner), false) then true
    else public.ax_follows(auth.uid(), p_owner) or public.ax_friends(auth.uid(), p_owner)
  end;
$$;

-- internal: make me → other a request (or friends, if they already asked me)
create or replace function public.ax_request(p_me uuid, p_other uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_private boolean;
  v_status text;
begin
  if p_other = p_me then raise exception 'You can''t follow yourself.' using errcode = '22023'; end if;
  select is_private into v_private from public.profiles where id = p_other;
  if not found then raise exception 'That account doesn''t exist.' using errcode = 'P0002'; end if;
  if public.nx_blocked_between(p_me, p_other) then raise exception 'You can''t follow this account.' using errcode = '42501'; end if;
  -- they already asked me: accept, we're friends now (and both follow each other)
  if exists (select 1 from public.friendships where user_id = p_other and friend_id = p_me) then
    update public.friendships set status = 'accepted' where user_id = p_other and friend_id = p_me;
    insert into public.follows (follower_id, followee_id, status) values (p_other, p_me, 'accepted')
      on conflict (follower_id, followee_id) do update set status = 'accepted';
    insert into public.follows (follower_id, followee_id, status) values (p_me, p_other, 'accepted')
      on conflict (follower_id, followee_id) do update set status = 'accepted';
    return 'friends';
  end if;
  v_status := case when v_private then 'pending' else 'accepted' end;
  insert into public.follows (follower_id, followee_id, status) values (p_me, p_other, v_status)
    on conflict (follower_id, followee_id) do nothing;
  insert into public.friendships (user_id, friend_id, status) values (p_me, p_other, 'pending')
    on conflict (user_id, friend_id) do nothing;
  return (select status from public.follows where follower_id = p_me and followee_id = p_other);
end $$;

-- internal: accept other's request to me
create or replace function public.ax_accept(p_me uuid, p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.friendships where user_id = p_from and friend_id = p_me)
     and not exists (select 1 from public.follows where follower_id = p_from and followee_id = p_me) then
    raise exception 'That request no longer exists.' using errcode = 'P0002';
  end if;
  insert into public.friendships (user_id, friend_id, status) values (p_from, p_me, 'accepted')
    on conflict (user_id, friend_id) do update set status = 'accepted';
  delete from public.friendships where user_id = p_me and friend_id = p_from;  -- one row per pair
  insert into public.follows (follower_id, followee_id, status) values (p_from, p_me, 'accepted')
    on conflict (follower_id, followee_id) do update set status = 'accepted';
end $$;

-- internal: end everything between two people (unfollow = unfriend, decline, remove)
create or replace function public.ax_cut(p_a uuid, p_b uuid)
returns void language sql security definer set search_path = public as $$
  delete from public.follows where (follower_id = p_a and followee_id = p_b) or (follower_id = p_b and followee_id = p_a);
  delete from public.friendships where (user_id = p_a and friend_id = p_b) or (user_id = p_b and friend_id = p_a);
$$;
revoke execute on function public.ax_request(uuid, uuid), public.ax_accept(uuid, uuid), public.ax_cut(uuid, uuid) from anon, authenticated, public;

create or replace function public.follow_user(p_user uuid)
returns text language plpgsql security definer set search_path = public as $$
begin
  if not public.nx_active(public.nx_uid()) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  return public.ax_request(public.nx_uid(), p_user);
end $$;
create or replace function public.unfollow_user(p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
begin perform public.ax_cut(public.nx_uid(), p_user); end $$;
create or replace function public.accept_follow(p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin perform public.ax_accept(public.nx_uid(), p_from); end $$;
create or replace function public.remove_follower(p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin perform public.ax_cut(public.nx_uid(), p_from); end $$;

-- the chat app's friend buttons do the same thing
create or replace function public.send_friend_request(p_username text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_other uuid;
begin
  if not public.nx_active(public.nx_uid()) then raise exception 'Your account is suspended.' using errcode = '42501'; end if;
  select id into v_other from public.profiles where lower(username) = lower(btrim(regexp_replace(p_username, '^@', '')));
  if v_other is null then raise exception 'No one has that username.' using errcode = 'P0002'; end if;
  if exists (select 1 from public.friendships where status = 'accepted' and ((user_id = v_other and friend_id = public.nx_uid()) or (user_id = public.nx_uid() and friend_id = v_other))) then
    raise exception 'You''re already friends.' using errcode = '23505';
  end if;
  perform public.ax_request(public.nx_uid(), v_other);
  return v_other;
end $$;
create or replace function public.accept_friend_request(p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin perform public.ax_accept(public.nx_uid(), p_from); end $$;
create or replace function public.remove_friend(p_other uuid)
returns void language plpgsql security definer set search_path = public as $$
begin perform public.ax_cut(public.nx_uid(), p_other); end $$;

-- one request list: everyone who asked you (follow request or friend request), once each
create or replace function public.follow_requests()
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(x.uid) || jsonb_build_object('requested_at', max(x.at))
  from (
    select follower_id as uid, created_at as at from public.follows where followee_id = auth.uid() and status = 'pending'
    union all
    select user_id, created_at from public.friendships where friend_id = auth.uid() and status = 'pending'
  ) x
  where not public.nx_blocked_between(auth.uid(), x.uid)
  group by x.uid order by max(x.at) desc;
$$;

-- one notification per request (the follow one), not a second "friend request" one
create or replace function public.ax_notify_friend()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    delete from public.notifications where user_id = new.friend_id and actor_id = new.user_id and kind in ('friend_request', 'follow_request');
    perform public.ax_notify(new.user_id, new.friend_id, 'friend_accepted');
  elsif tg_op = 'INSERT' and new.status = 'accepted' then
    perform public.ax_notify(new.user_id, new.friend_id, 'friend_accepted');
  end if;
  return null;
end $$;

grant execute on function public.follow_user(uuid), public.unfollow_user(uuid), public.accept_follow(uuid), public.remove_follower(uuid),
  public.send_friend_request(text), public.accept_friend_request(uuid), public.remove_friend(uuid), public.follow_requests() to authenticated;

/* ======================= For you ======================= */
-- Your people's posts and popular public posts from the last 30 days, ranked by likes, comments,
-- whether they're from someone you know, and how new they are. Paged by offset.
create or replace function public.for_you(p_offset int default 0, p_limit int default 15)
returns setof jsonb language sql stable security invoker set search_path = public as $$
  select public.ax_post_json(x) from public.posts x
  join (
    select p.id, (
      (select count(*) from public.post_likes l where l.post_id = p.id) * 2
      + (select count(*) from public.post_comments c where c.post_id = p.id) * 3
      + case when p.author_id = auth.uid() then 6
             when public.ax_friends(auth.uid(), p.author_id) then 30
             when public.ax_follows(auth.uid(), p.author_id) then 20 else 0 end
      + 4) / power(extract(epoch from (now() - p.created_at)) / 3600 + 2, 1.3) as score
    from public.posts p
    where p.created_at > now() - interval '30 days'
  ) r on r.id = x.id
  order by r.score desc, x.created_at desc
  offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 15), 1), 50);
$$;
grant execute on function public.for_you(int, int) to authenticated;

/* ======================= friends only (no followers / following) ======================= */
-- "Add friend" sends a request; accepting makes you friends. (Friends also follow each other
-- underneath, so feeds keep working.) One notification per step.
create or replace function public.ax_request(p_me uuid, p_other uuid)
returns text language plpgsql security definer set search_path = public as $$
begin
  if p_other = p_me then raise exception 'You can''t add yourself.' using errcode = '22023'; end if;
  if not exists (select 1 from public.profiles where id = p_other) then raise exception 'That account doesn''t exist.' using errcode = 'P0002'; end if;
  if public.nx_blocked_between(p_me, p_other) then raise exception 'You can''t add this person.' using errcode = '42501'; end if;
  if exists (select 1 from public.friendships where status = 'accepted' and ((user_id = p_me and friend_id = p_other) or (user_id = p_other and friend_id = p_me))) then
    return 'friends';
  end if;
  -- they already asked me: that's a yes
  if exists (select 1 from public.friendships where user_id = p_other and friend_id = p_me) then
    perform public.ax_accept(p_me, p_other);
    return 'friends';
  end if;
  insert into public.friendships (user_id, friend_id, status) values (p_me, p_other, 'pending')
    on conflict (user_id, friend_id) do nothing;
  return 'pending';
end $$;

create or replace function public.ax_accept(p_me uuid, p_from uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.friendships where user_id = p_from and friend_id = p_me) then
    raise exception 'That friend request no longer exists.' using errcode = 'P0002';
  end if;
  update public.friendships set status = 'accepted' where user_id = p_from and friend_id = p_me;
  delete from public.friendships where user_id = p_me and friend_id = p_from;
  insert into public.follows (follower_id, followee_id, status) values (p_from, p_me, 'accepted'), (p_me, p_from, 'accepted')
    on conflict (follower_id, followee_id) do update set status = 'accepted';
end $$;

-- the request list: friend requests only
create or replace function public.follow_requests()
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(f.user_id) || jsonb_build_object('requested_at', f.created_at)
  from public.friendships f
  where f.friend_id = auth.uid() and f.status = 'pending' and not public.nx_blocked_between(auth.uid(), f.user_id)
  order by f.created_at desc;
$$;

-- follows make no notifications any more; friendships make exactly one per step
create or replace function public.ax_notify_follow()
returns trigger language plpgsql security definer set search_path = public as $$ begin return null; end $$;
create or replace function public.ax_notify_friend()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and new.status = 'pending' then
    perform public.ax_notify(new.friend_id, new.user_id, 'friend_request');
  elsif tg_op = 'UPDATE' and old.status = 'pending' and new.status = 'accepted' then
    delete from public.notifications where user_id = new.friend_id and actor_id = new.user_id and kind in ('friend_request', 'follow_request', 'follow');
    perform public.ax_notify(new.user_id, new.friend_id, 'friend_accepted');
  end if;
  return null;
end $$;
-- clear the old follow-type notifications
delete from public.notifications where kind in ('follow', 'follow_request', 'follow_accepted');

-- profile counts friends instead of followers / following
create or replace function public.ax_friend_count(p_user uuid)
returns bigint language sql stable security definer set search_path = public as $$
  select count(*) from public.friendships where status = 'accepted' and (user_id = p_user or friend_id = p_user);
$$;
create or replace function public.friend_list(p_user uuid)
returns setof jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me uuid := public.nx_uid();
begin
  if not public.ax_can_view_user(p_user) then raise exception 'This account is private.' using errcode = '42501'; end if;
  return query select public.ax_card(case when f.user_id = p_user then f.friend_id else f.user_id end)
      || jsonb_build_object('friend_of_you', public.ax_friends(v_me, case when f.user_id = p_user then f.friend_id else f.user_id end))
    from public.friendships f where f.status = 'accepted' and (f.user_id = p_user or f.friend_id = p_user)
      and not public.nx_blocked_between(v_me, case when f.user_id = p_user then f.friend_id else f.user_id end)
    order by f.created_at desc;
end $$;
grant execute on function public.ax_friend_count(uuid), public.friend_list(uuid) to authenticated;
-- one-way follows from before are gone: only friends follow each other now
delete from public.follows f where not public.ax_friends(f.follower_id, f.followee_id);

-- friend status for lists: 'friends' | 'sent' | 'received' | null
create or replace function public.ax_friend_state(p_me uuid, p_other uuid)
returns text language sql stable security definer set search_path = public as $$
  select case when status = 'accepted' then 'friends' when user_id = p_me then 'sent' else 'received' end
  from public.friendships where (user_id = p_me and friend_id = p_other) or (user_id = p_other and friend_id = p_me) limit 1;
$$;
create or replace function public.search_people(p_query text, p_limit int default 20)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(p.id) || jsonb_build_object('friend', public.ax_friend_state(auth.uid(), p.id), 'friends', public.ax_friend_count(p.id))
  from public.profiles p
  where p.id <> auth.uid() and not p.is_banned and not public.nx_blocked_between(auth.uid(), p.id)
    and (p.username ilike '%' || btrim(p_query) || '%' or p.display_name ilike '%' || btrim(p_query) || '%')
  order by (lower(p.username) = lower(btrim(p_query))) desc, length(p.username)
  limit least(greatest(coalesce(p_limit, 20), 1), 50);
$$;
-- people you may know: friends of your friends first, then everyone else
create or replace function public.suggested_people(p_limit int default 10)
returns setof jsonb language sql stable security definer set search_path = public as $$
  select public.ax_card(p.id) || jsonb_build_object('mutuals', s.n, 'friends', public.ax_friend_count(p.id), 'friend', public.ax_friend_state(auth.uid(), p.id))
  from (
    select p.id, (select count(*) from public.friendships a join public.friendships b
                    on (case when a.user_id = auth.uid() then a.friend_id else a.user_id end) in (b.user_id, b.friend_id)
                  where a.status = 'accepted' and b.status = 'accepted' and auth.uid() in (a.user_id, a.friend_id) and p.id in (b.user_id, b.friend_id)) as n
    from public.profiles p where p.id <> auth.uid()
  ) s join public.profiles p on p.id = s.id
  where not p.is_banned and not public.nx_blocked_between(auth.uid(), p.id)
    and not exists (select 1 from public.friendships f where (f.user_id = auth.uid() and f.friend_id = p.id) or (f.user_id = p.id and f.friend_id = auth.uid()))
  order by s.n desc, p.created_at desc
  limit least(greatest(coalesce(p_limit, 10), 1), 30);
$$;
grant execute on function public.ax_friend_state(uuid, uuid) to authenticated;
