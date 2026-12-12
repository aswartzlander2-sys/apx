-- Who may read, upload or delete a stored file, by its key. Called by the server as the signed-in
-- user for every file request. Safe to re-run.
--
--   attachments/dm/<conversation>/…        members of that DM / group chat
--   attachments/<server>/<channel>/…       people who can see that channel
--   attachments/users/<user>/…             anyone signed in; only <user> uploads (avatars, banners)
--   attachments/servers/<server>/…         anyone signed in; server members upload (icons, banners)
--   attachments/roles/<server>/…           anyone signed in; members with Manage Roles upload
--   attachments/shared/<user>/…            anyone signed in (shared Drive links); only <user> uploads
--   vault/<user>/…                         only <user> (the encrypted Drive)
--   social/<user>/avatar|misc/…            anyone signed in; only <user> uploads
--   social/<user>/post/…                   whoever can see a post that uses it
--   social/<user>/story/…                  whoever can see a story that uses it
--   social/<user>/snap/…                   the sender, and the recipient while the snap is unopened or its timer runs

create or replace function public.ax_can_read(p_key text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  p text[] := string_to_array(p_key, '/');
  v_owner uuid;
begin
  if v_me is null or not public.nx_active(v_me) then return false; end if;
  if p[1] = 'attachments' then
    if p[2] = 'dm' then return p[3] ~* '^[0-9a-f-]{36}$' and public.nx_in_dm(p[3]::uuid, v_me); end if;
    if p[2] in ('users', 'servers', 'roles', 'shared') then return true; end if;
    if p[2] ~* '^[0-9a-f-]{36}$' then
      return public.nx_is_member(p[2]::uuid, v_me) or public.nx_staff_can(v_me, 'view_all_servers');
    end if;
    return false;
  end if;
  if p[1] = 'vault' then return p[2] = v_me::text; end if;
  if p[1] = 'social' and p[2] ~* '^[0-9a-f-]{36}$' then
    v_owner := p[2]::uuid;
    if v_owner = v_me then return true; end if;
    if public.nx_blocked_between(v_me, v_owner) then return false; end if;
    if p[3] in ('avatar', 'misc') then return true; end if;
    if p[3] = 'post' then
      return exists (select 1 from public.post_media m where m.key = p_key and public.ax_can_view_post(m.post_id));
    end if;
    if p[3] = 'story' then
      return exists (select 1 from public.stories s where s.key = p_key and public.ax_can_view_story(s.id))
          or exists (select 1 from public.post_media m where m.key = p_key and public.ax_can_view_post(m.post_id));
    end if;
    if p[3] = 'memory' then return false; end if;  -- only the owner (handled above)
    if p[3] = 'snap' then
      return exists (select 1 from public.snaps s where s.key = p_key and s.recipient_id = v_me and s.expires_at > now()
                     and (s.opened_at is not null and s.opened_at + make_interval(secs => s.duration_s + 30) > now()));
    end if;
  end if;
  return false;
end $$;

create or replace function public.ax_can_write(p_key text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  p text[] := string_to_array(p_key, '/');
begin
  if v_me is null or not public.nx_can_post(v_me) then return false; end if;
  if p[1] = 'attachments' then
    if p[2] = 'dm' then return p[3] ~* '^[0-9a-f-]{36}$' and public.nx_in_dm(p[3]::uuid, v_me); end if;
    if p[2] in ('users', 'shared') then return p[3] = v_me::text; end if;
    if p[2] = 'servers' then return p[3] ~* '^[0-9a-f-]{36}$' and public.nx_is_member(p[3]::uuid, v_me); end if;
    if p[2] = 'roles' then return p[3] ~* '^[0-9a-f-]{36}$' and public.has_permission(p[3]::uuid, v_me, 8); end if;
    if p[2] ~* '^[0-9a-f-]{36}$' and p[3] ~* '^[0-9a-f-]{36}$' then
      return public.nx_is_member(p[2]::uuid, v_me);
    end if;
    return false;
  end if;
  if p[1] = 'vault' then return p[2] = v_me::text; end if;
  if p[1] = 'social' then return p[2] = v_me::text and p[3] in ('avatar', 'misc', 'post', 'story', 'snap', 'memory'); end if;
  return false;
end $$;

-- Deleting: the uploader, or the owner of the space (your own vault / social files).
create or replace function public.ax_can_delete(p_key text)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  p text[] := string_to_array(p_key, '/');
begin
  if v_me is null then return false; end if;
  if exists (select 1 from antiplex.objects o where o.key = p_key and o.owner_id = v_me) then return true; end if;
  if p[1] = 'vault' or p[1] = 'social' then return p[2] = v_me::text; end if;
  if p[1] = 'attachments' and p[2] ~* '^[0-9a-f-]{36}$' then return public.has_permission(p[2]::uuid, v_me, 8192); end if;
  return public.nx_staff_can(v_me, 'delete_messages');
end $$;

grant execute on function public.ax_can_read(text), public.ax_can_write(text), public.ax_can_delete(text) to authenticated, anon;
