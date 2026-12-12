// The apx session app: what a signed-in person can do from apxc. It runs entirely on the server,
// as that person (row-level security applies to every query), and only ever sends rendered text.
// There are no admin features here, by design.
import { runRest, runRpc } from '../nx/rest.js';
import { C, cut, wrap, safe, width, Closed } from './tui.js';

const ago = (t) => {
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 7 * 86400) return Math.floor(s / 86400) + 'd'; return new Date(t).toISOString().slice(0, 10);
};
const hhmm = (t) => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const name = (p) => safe(p?.display_name || p?.username || 'someone');
const at = (p) => '@' + safe(p?.username || '?');
const VIS = { public: 'Everyone', followers: 'Followers', friends: 'Friends', only_me: 'Only me' };

export class ApxApp {
  constructor({ term, pg, rt, uid, user }) { this.t = term; this.pg = pg; this.rt = rt; this.uid = uid; this.user = user; }

  async rpc(fn, args = {}) { const r = await runRpc(this.pg, this.uid, fn, args).catch((e) => { throw new Error(e.message); }); return r.data; }
  async rest(q) { const r = await runRest(this.pg, this.uid, q).catch((e) => { throw new Error(e.message); }); return r.data; }
  async flash(fn, okMsg) {
    try { const v = await fn(); if (okMsg) { this.t.ok(okMsg); await sleep(650); } return v; }
    catch (e) { this.t.bad(safe(e.message)); await this.t.pause(); return undefined; }
  }

  /* ================= main menu ================= */
  async run() {
    let start = 0;
    for (;;) {
      const [inbox, notes, reqs] = await Promise.all([
        this.rpc('nx_inbox').catch(() => null), this.rpc('notifications_list', { p_limit: 60 }).catch(() => []), this.rpc('follow_requests').catch(() => []),
      ]);
      const unreadDm = (inbox?.dms || []).reduce((n, d) => n + (d.unread || 0), 0);
      const unreadN = (notes || []).filter((n) => !n.read_at).length;
      const friendReq = (inbox?.friendships || []).filter((f) => f.status === 'pending' && f.friend_id === this.uid).length;
      const me = await this.rest({ table: 'profiles', select: 'username,display_name,is_private', filters: [{ col: 'id', op: 'eq', val: this.uid }], single: 'one' });
      const items = [
        { label: 'Feed', hint: 'posts from people you follow and your friends', value: 'feed' },
        { label: 'Explore', hint: 'public posts from everyone', value: 'explore' },
        { label: 'New post', hint: 'share something', value: 'post' },
        { label: 'Messages' + (unreadDm ? `  (${unreadDm})` : ''), hint: 'chats and group chats', value: 'messages' },
        { label: 'Servers', hint: 'your servers and their channels', value: 'servers' },
        { label: 'Notifications' + (unreadN ? `  (${unreadN})` : ''), hint: 'likes, comments, follows', value: 'notes' },
        { label: 'Requests' + ((reqs?.length || 0) + friendReq ? `  (${(reqs?.length || 0) + friendReq})` : ''), hint: 'follow and friend requests', value: 'requests' },
        { label: 'People', hint: 'search and suggestions', value: 'people' },
        { label: 'Friends', hint: 'your friends list', value: 'friends' },
        { label: 'Snaps', hint: 'snaps and streaks', value: 'snaps' },
        { label: 'My profile', hint: at(me), value: 'me' },
        { label: me?.is_private ? 'Account: Private' : 'Account: Public', hint: me?.is_private ? 'only approved followers see your posts' : 'anyone can see your posts', value: 'privacy' },
        { label: 'Sign out', hint: '', value: 'quit' },
      ];
      const v = await this.t.menu(`Hi, ${name(me)}`, items, { start, back: false, sub: `${at(me)} · signed in with apxc` });
      start = items.findIndex((i) => i.value === v);
      if (v === 'quit') return;
      if (v === 'feed') await this.posts('Feed', 'feed');
      if (v === 'explore') await this.posts('Explore', 'explore');
      if (v === 'post') await this.newPost();
      if (v === 'messages') await this.messages();
      if (v === 'servers') await this.servers();
      if (v === 'notes') await this.notifications();
      if (v === 'requests') await this.requests();
      if (v === 'people') await this.people();
      if (v === 'friends') await this.friends();
      if (v === 'snaps') await this.snaps();
      if (v === 'me') await this.profile(me.username);
      if (v === 'privacy') await this.privacy(me);
    }
  }

  /* ================= posts ================= */
  postItem(p) {
    const media = p.media?.length ? `[${p.media.length} ${p.media.some((m) => m.mime_type?.startsWith('video/')) ? 'media' : p.media.length > 1 ? 'photos' : 'photo'}] ` : '';
    const text = p.caption || (p.shared ? 'shared a post' : '');
    return { label: `${at(p.author)}  ${media}${safe(text).replace(/\s+/g, ' ')}`, hint: `♥ ${p.likes ?? '–'}  💬 ${p.comments}  ${ago(p.created_at)}`, value: p.id };
  }
  async posts(title, fn, args = {}) {
    let list = await this.flash(() => this.rpc(fn, { ...args, p_limit: 40 }));
    if (!list) return;
    let start = 0;
    for (;;) {
      const items = list.map((p) => this.postItem(p));
      if (list.length >= 40) items.push({ label: 'Load more…', value: '__more' });
      const v = await this.t.menu(title, items, { start, sub: list.length ? '' : (fn === 'feed' ? 'Follow people (People → Search) to fill your feed.' : '') });
      if (v === null) return;
      if (v === '__more') { const more = await this.flash(() => this.rpc(fn, { ...args, p_before: list.at(-1).created_at, p_limit: 40 })); if (more) list = list.concat(more); start = items.length - 1; continue; }
      start = items.findIndex((i) => i.value === v);
      const fresh = await this.postView(v);
      if (fresh === 'deleted') list = list.filter((p) => p.id !== v);
      else if (fresh) list = list.map((p) => (p.id === v ? fresh : p));
    }
  }

  async postView(id) {
    let start = 0;
    for (;;) {
      const p = await this.flash(() => this.rpc('get_post', { p_post: id }));
      if (!p) return null;
      const comments = await this.rpc('post_comments_list', { p_post: id }).catch(() => []);
      const mine = p.author_id === this.uid;
      const top = () => {
        const w = Math.min(this.t.cols - 6, 76);
        this.t.write(`  ${C.b}${name(p.author)}${C.reset} ${C.dgry}${at(p.author)} · ${ago(p.created_at)} · ${VIS[p.visibility] || p.visibility}${p.location ? ' · ' + safe(p.location) : ''}${C.reset}\n`);
        if (p.caption) wrap(safe(p.caption), w).slice(0, 8).forEach((l) => this.t.write('  ' + l + '\n'));
        if (p.media?.length) this.t.write(`  ${C.dgry}▣ ${p.media.length} ${p.media.length > 1 ? 'photos/videos' : p.media[0].mime_type?.startsWith('video/') ? 'video' : 'photo'} — open Antiplex in a browser to see ${p.media.length > 1 ? 'them' : 'it'}${C.reset}\n`);
        if (p.shared) this.t.write(`  ${C.dgry}↻ shared from ${p.shared.unavailable ? 'a post that isn’t available' : at(p.shared.author) + ': ' + cut(safe(p.shared.caption || ''), w - 20)}${C.reset}\n`);
        this.t.write(`\n  ${p.liked ? C.red + '♥' : '♡'}${C.reset} ${p.likes ?? 'hidden'} likes   💬 ${p.comments} comments${p.saved ? '   ' + C.wht + '★ saved' + C.reset : ''}\n`);
        comments.slice(-3).forEach((c) => this.t.write(`  ${C.b}${at(c.author)}${C.reset} ${cut(safe(c.content).replace(/\s+/g, ' '), w - 20)} ${C.dgry}${ago(c.created_at)}${C.reset}\n`));
        this.t.write('\n');
      };
      const items = [
        { label: p.liked ? 'Unlike' : 'Like', value: 'like' },
        { label: 'Comment', value: 'comment', disabled: p.comments_off && !mine },
        { label: `All comments (${comments.length})`, value: 'comments' },
        { label: p.saved ? 'Unsave' : 'Save', value: 'save' },
        { label: 'Share to my profile', value: 'share', disabled: mine },
        { label: `Open ${at(p.author)}`, value: 'author' },
        ...(mine ? [{ label: 'Edit caption', value: 'edit' }, { label: 'Delete post', value: 'delete' }] : []),
      ];
      const v = await this.t.menu('Post', items, { top, start });
      if (v === null) return p;
      start = items.findIndex((i) => i.value === v);
      if (v === 'like') await this.flash(() => this.rpc('toggle_like', { p_post: id }));
      if (v === 'save') await this.flash(() => this.rpc('toggle_save', { p_post: id }), p.saved ? 'Removed from saved' : 'Saved');
      if (v === 'comment') { const c = await this.t.input('Comment:', { max: 2200, hint: 'Enter to post · Esc to cancel' }); if (c && c.trim()) await this.flash(() => this.rest({ table: 'post_comments', method: 'POST', body: { post_id: id, content: c.trim() } }), 'Comment posted'); }
      if (v === 'comments') await this.commentsView(id);
      if (v === 'share') { const c = await this.t.input('Say something (optional):', { max: 2200 }); if (c !== null) await this.flash(() => this.rpc('create_post', { p_caption: c, p_visibility: 'public', p_media: [], p_shared: id }), 'Shared'); }
      if (v === 'author') await this.profile(p.author.username);
      if (v === 'edit') { const c = await this.t.input('Caption:', { max: 2200, value: p.caption || '' }); if (c !== null) await this.flash(() => this.rest({ table: 'posts', method: 'PATCH', body: { caption: c, edited_at: new Date().toISOString() }, filters: [{ col: 'id', op: 'eq', val: id }] }), 'Saved'); }
      if (v === 'delete' && (await this.t.confirm('Delete this post?'))) { if (await this.flash(() => this.rest({ table: 'posts', method: 'DELETE', filters: [{ col: 'id', op: 'eq', val: id }] }).then(() => true), 'Deleted')) return 'deleted'; }
    }
  }

  async commentsView(postId) {
    for (;;) {
      const list = await this.rpc('post_comments_list', { p_post: postId }).catch(() => []);
      const items = list.map((c) => ({ label: `${at(c.author)}  ${safe(c.content).replace(/\s+/g, ' ')}`, hint: `${c.liked ? '♥' : '♡'} ${c.likes} · ${ago(c.created_at)}`, value: c.id }));
      items.push({ label: '+ Add a comment', value: '__add' });
      const v = await this.t.menu('Comments', items);
      if (v === null) return;
      if (v === '__add') { const c = await this.t.input('Comment:', { max: 2200 }); if (c && c.trim()) await this.flash(() => this.rest({ table: 'post_comments', method: 'POST', body: { post_id: postId, content: c.trim() } }), 'Comment posted'); continue; }
      const c = list.find((x) => x.id === v);
      const acts = [{ label: c.liked ? 'Unlike comment' : 'Like comment', value: 'like' }, { label: 'Reply', value: 'reply' }, { label: `Open ${at(c.author)}`, value: 'author' }];
      if (c.author_id === this.uid) acts.push({ label: 'Delete comment', value: 'del' });
      const a = await this.t.menu('Comment', acts, { top: () => { wrap(safe(c.content), Math.min(this.t.cols - 6, 76)).slice(0, 10).forEach((l) => this.t.write('  ' + l + '\n')); this.t.write(`  ${C.dgry}${at(c.author)} · ${ago(c.created_at)}${C.reset}\n\n`); } });
      if (a === 'like') await this.flash(() => this.rpc('toggle_comment_like', { p_comment: v }));
      if (a === 'reply') { const r = await this.t.input(`Reply to ${at(c.author)}:`, { max: 2200, value: `${at(c.author)} ` }); if (r && r.trim()) await this.flash(() => this.rest({ table: 'post_comments', method: 'POST', body: { post_id: postId, content: r.trim(), reply_to_id: v } }), 'Reply posted'); }
      if (a === 'author') await this.profile(c.author.username);
      if (a === 'del') await this.flash(() => this.rest({ table: 'post_comments', method: 'DELETE', filters: [{ col: 'id', op: 'eq', val: v }] }), 'Deleted');
    }
  }

  async newPost() {
    this.t.header('New post', 'Text posts from the terminal. Add photos and videos from the Antiplex web app.');
    const caption = await this.t.input('What’s on your mind?', { max: 2200, hint: 'Enter to continue · Esc to cancel' });
    if (caption === null || !caption.trim()) return;
    const vis = await this.t.menu('Who can see it?', [
      { label: 'Everyone', hint: 'public (followers only, if your account is private)', value: 'public' },
      { label: 'Followers', hint: 'people who follow you, and friends', value: 'followers' },
      { label: 'Friends', hint: 'only your friends', value: 'friends' },
      { label: 'Only me', hint: 'a private note', value: 'only_me' },
    ]);
    if (!vis) return;
    this.t.header('New post');
    wrap(safe(caption), Math.min(this.t.cols - 6, 76)).forEach((l) => this.t.write('  ' + l + '\n'));
    this.t.write(`\n  ${C.dgry}Visible to: ${VIS[vis]}${C.reset}\n\n`);
    if (!(await this.t.confirm('Post it?', true))) return;
    await this.flash(() => this.rpc('create_post', { p_caption: caption, p_visibility: vis, p_media: [] }), 'Posted');
  }

  /* ================= messages ================= */
  async messages() {
    let start = 0;
    for (;;) {
      const inbox = await this.flash(() => this.rpc('nx_inbox'));
      if (!inbox) return;
      const items = (inbox.dms || []).map((d) => {
        const title = d.is_group ? (safe(d.name) || d.people.map(name).join(', ')) : name(d.people[0]);
        const last = d.last ? (d.last.author_id === this.uid ? 'You: ' : '') + (safe(d.last.content || '') || (d.last.files ? '[file]' : '')) : 'no messages yet';
        return { label: (d.unread ? '● ' : '  ') + title + (d.is_group ? ` (${d.people.length + 1})` : ''), hint: cut(last.replace(/\s+/g, ' '), 40) + (d.last ? ' · ' + ago(d.last.created_at) : ''), value: d.id };
      });
      items.unshift({ label: '+ New chat', hint: 'message a friend', value: '__new' }, { label: '+ New group chat', hint: 'with several friends', value: '__group' });
      const v = await this.t.menu('Messages', items, { start });
      if (v === null) return;
      start = items.findIndex((i) => i.value === v);
      if (v === '__new') { const f = await this.pickFriend('Message who?'); if (f) { const id = await this.flash(() => this.rpc('open_dm', { p_other: f.id })); if (id) await this.chat({ kind: 'dm', id, title: name(f) }); } continue; }
      if (v === '__group') { await this.newGroup(); continue; }
      const d = inbox.dms.find((x) => x.id === v);
      await this.chat({ kind: 'dm', id: v, title: d.is_group ? (safe(d.name) || d.people.map(name).join(', ')) : name(d.people[0]) });
    }
  }

  async friendList() {
    const rows = await this.rest({ table: 'friendships', select: '*', or: [`user_id.eq.${this.uid},friend_id.eq.${this.uid}`] });
    const ids = rows.filter((f) => f.status === 'accepted').map((f) => (f.user_id === this.uid ? f.friend_id : f.user_id));
    if (!ids.length) return [];
    return this.rest({ table: 'profiles', select: 'id,username,display_name,status', filters: [{ col: 'id', op: 'in', val: ids }], order: [{ column: 'username' }] });
  }
  async pickFriend(title) {
    const fr = await this.friendList();
    if (!fr.length) { this.t.header(title); this.t.warn('You don’t have friends here yet. Add some from People.'); await this.t.pause(); return null; }
    const v = await this.t.menu(title, fr.map((f) => ({ label: name(f), hint: at(f), value: f.id })));
    return fr.find((f) => f.id === v) || null;
  }
  async newGroup() {
    const fr = await this.friendList();
    if (fr.length < 2) { this.t.header('New group chat'); this.t.warn('You need at least two friends for a group chat.'); await this.t.pause(); return; }
    const picked = new Set();
    for (;;) {
      const items = fr.map((f) => ({ label: `${picked.has(f.id) ? '[x]' : '[ ]'} ${name(f)}`, hint: at(f), value: f.id }));
      items.push({ label: `Create group (${picked.size} picked)`, value: '__go', disabled: picked.size < 2 });
      const v = await this.t.menu('New group chat', items, { sub: 'enter toggles a person' , start: Math.max(0, items.findIndex((i) => i.value === this._last)) });
      if (v === null) return;
      this._last = v;
      if (v === '__go') break;
      picked.has(v) ? picked.delete(v) : picked.add(v);
    }
    this.t.header('New group chat');
    const gname = await this.t.input('Group name (optional):', { max: 60 });
    if (gname === null) return;
    const id = await this.flash(() => this.rpc('create_group_dm', { p_name: gname.trim() || null, p_members: [...picked] }));
    if (id) await this.chat({ kind: 'dm', id, title: gname.trim() || 'Group chat' });
  }

  async servers() {
    for (;;) {
      const inbox = await this.flash(() => this.rpc('nx_inbox'));
      if (!inbox) return;
      const sv = await this.t.menu('Servers', (inbox.servers || []).map((s) => ({ label: (s.unread ? '● ' : '  ') + safe(s.name), value: s.id })), { sub: inbox.servers?.length ? '' : 'Join or create servers in the Antiplex web app.' });
      if (sv === null) return;
      const server = inbox.servers.find((s) => s.id === sv);
      for (;;) {
        const chans = await this.rest({ table: 'channels', select: 'id,name,type,topic,position', filters: [{ col: 'server_id', op: 'eq', val: sv }, { col: 'type', op: 'in', val: ['text', 'announcement'] }], order: [{ column: 'position' }] }).catch(() => []);
        const cv = await this.t.menu(safe(server.name), chans.map((c) => ({ label: '# ' + safe(c.name), hint: cut(safe(c.topic || ''), 40), value: c.id })));
        if (cv === null) break;
        const c = chans.find((x) => x.id === cv);
        await this.chat({ kind: 'channel', id: cv, title: `${safe(server.name)} · #${safe(c.name)}` });
      }
    }
  }

  // A live chat: newest messages at the bottom, a line to type in, new messages appear as they come.
  async chat({ kind, id, title }) {
    const table = kind === 'dm' ? 'dm_messages' : 'messages';
    const fk = kind === 'dm' ? 'conversation_id' : 'channel_id';
    const people = new Map();
    const load = async () => {
      const rows = await this.rest({ table, select: 'id,author_id,content,created_at,edited_at', filters: [{ col: fk, op: 'eq', val: id }], order: [{ column: 'created_at', ascending: false }], limit: 80 });
      return rows.reverse();
    };
    let msgs = await this.flash(load);
    if (!msgs) return;
    const who = async (ids) => {
      const need = [...new Set(ids)].filter((x) => x && !people.has(x));
      if (need.length) (await this.rest({ table: 'profiles', select: 'id,username,display_name', filters: [{ col: 'id', op: 'in', val: need }] })).forEach((p) => people.set(p.id, p));
    };
    await who([...msgs.map((m) => m.author_id), this.uid]);
    const markRead = () => (kind === 'dm' ? this.rpc('nx_mark_dm_read', { p_conv: id }) : this.rpc('nx_mark_channel_read', { p_channel: id })).catch(() => {});
    markRead();
    // live: new rows for this chat (each one re-checked against what this person may see)
    const off = this.rt.subscribeServer(this.uid, table, (evt) => { if (evt.new?.[fk] === id || evt.old?.[fk] === id) this.t.poke({ chat: evt }); });
    let buf = '';
    const draw = () => {
      this.t.clear();
      this.t.write(`\n  ${C.b}${C.wht}${cut(title, this.t.cols - 30)}${C.reset}  ${C.dgry}enter send · esc back${C.reset}\n`);
      this.t.rule();
      const w = Math.min(this.t.cols - 4, 100);
      const lines = [];
      let lastDay = '';
      for (const m of msgs) {
        const day = new Date(m.created_at).toDateString();
        if (day !== lastDay) { lines.push(`  ${C.dgry}── ${day} ──${C.reset}`); lastDay = day; }
        const p = people.get(m.author_id);
        const head = `${C.dgry}${hhmm(m.created_at)}${C.reset} ${m.author_id === this.uid ? C.wht + C.b : C.b}${cut(name(p), 20)}${C.reset} `;
        const hw = width(head);
        const body = wrap(safe(m.content || '[file]') + (m.edited_at ? ' (edited)' : ''), Math.max(10, w - hw - 2));
        lines.push('  ' + head + body[0]);
        body.slice(1).forEach((l) => lines.push('  ' + ' '.repeat(hw) + l));
      }
      const room = Math.max(3, this.t.rows - 7);
      const shown = lines.slice(-room);
      this.t.write('\n'.repeat(Math.max(0, room - shown.length)) + shown.join('\n') + '\n');
      this.t.rule();
      const room2 = Math.max(10, this.t.cols - 8);
      const tail = width(buf) > room2 ? '…' + [...buf].slice(-(room2 - 1)).join('') : buf;
      this.t.write(`  ${C.wht}›${C.reset} ${tail}${C.show}`);
    };
    try {
      draw();
      for (;;) {
        const e = await this.t.next();
        if (e.type === 'closed') throw new Closed();
        if (e.type === 'resize') { draw(); continue; }
        if (e.type === 'event' && e.chat) {
          const ev = e.chat;
          if (ev.e === 'INSERT' && !msgs.some((m) => m.id === ev.new.id)) { await who([ev.new.author_id]); msgs.push(ev.new); markRead(); }
          if (ev.e === 'UPDATE') msgs = msgs.map((m) => (m.id === ev.new.id ? { ...m, ...ev.new } : m));
          if (ev.e === 'DELETE') msgs = msgs.filter((m) => m.id !== ev.old.id);
          draw(); continue;
        }
        if (e.type !== 'key') continue;
        const k = e.key;
        if (k === 'esc') return;
        if (k === 'ctrl-c') throw new Closed();
        if (k === 'enter') {
          const text = buf.trim(); buf = '';
          if (text) {
            try {
              const row = await this.rest({ table, method: 'POST', body: { [fk]: id, content: text }, returning: true, select: 'id,author_id,content,created_at,edited_at', single: 'one' });
              if (!msgs.some((m) => m.id === row.id)) msgs.push(row);
            } catch (err) { msgs.push({ id: 'err' + Date.now(), author_id: null, content: '✘ not sent: ' + err.message, created_at: new Date().toISOString() }); }
          }
          draw(); continue;
        }
        if (k === 'backspace') buf = [...buf].slice(0, -1).join('');
        else if (k === 'ctrl-u') buf = '';
        else if (k.length && [...k].length === 1 && buf.length < 4000) buf += k;
        else continue;
        draw();
      }
    } finally { off(); this.t.write(C.hide); }
  }

  /* ================= notifications / requests ================= */
  async notifications() {
    const TXT = { follow: 'started following you', follow_request: 'asked to follow you', follow_accepted: 'accepted your follow request', like: 'liked your post', comment: 'commented', comment_like: 'liked your comment', mention: 'mentioned you', snap: 'sent you a snap', story_reply: 'replied to your story', share: 'shared your post', friend_request: 'sent you a friend request', friend_accepted: 'accepted your friend request' };
    let list = await this.flash(() => this.rpc('notifications_list', { p_limit: 80 }));
    if (!list) return;
    this.rpc('notifications_read').catch(() => {});
    for (;;) {
      const items = list.map((n) => ({ label: `${n.read_at ? '  ' : '● '}${at(n.actor)} ${TXT[n.kind] || n.kind}${n.text && (n.kind === 'comment' || n.kind === 'mention') ? ': ' + safe(n.text).replace(/\s+/g, ' ') : ''}`, hint: ago(n.created_at), value: n.id }));
      const v = await this.t.menu('Notifications', items);
      if (v === null) return;
      const n = list.find((x) => x.id === v);
      if (n.post_id) await this.postView(n.post_id);
      else if (n.kind === 'follow_request' || n.kind === 'friend_request') await this.requests();
      else if (n.actor) await this.profile(n.actor.username);
    }
  }

  async requests() {
    for (;;) {
      const [follows, inbox] = await Promise.all([this.rpc('follow_requests').catch(() => []), this.rpc('nx_inbox').catch(() => ({}))]);
      const friends = (inbox.friendships || []).filter((f) => f.status === 'pending' && f.friend_id === this.uid);
      const sent = (inbox.friendships || []).filter((f) => f.status === 'pending' && f.user_id === this.uid);
      const items = [
        ...follows.map((p) => ({ label: `Follow request · ${name(p)}`, hint: at(p), value: 'f:' + p.id })),
        ...friends.map((f) => ({ label: `Friend request · ${name(f.other)}`, hint: at(f.other), value: 'r:' + f.user_id })),
        ...sent.map((f) => ({ label: `Sent friend request · ${name(f.other)}`, hint: 'waiting', value: 's:' + f.friend_id })),
      ];
      const v = await this.t.menu('Requests', items, { sub: items.length ? 'Following and friends are separate: following is one-way, friends is both ways (and unlocks messages + snaps).' : 'No requests right now.' });
      if (v === null) return;
      const [kind, uid] = [v.slice(0, 1), v.slice(2)];
      if (kind === 'f') {
        const a = await this.t.menu('Follow request', [{ label: 'Accept', value: 'y' }, { label: 'Decline', value: 'n' }]);
        if (a === 'y') await this.flash(() => this.rpc('accept_follow', { p_from: uid }), 'Accepted');
        if (a === 'n') await this.flash(() => this.rpc('remove_follower', { p_from: uid }), 'Declined');
      } else if (kind === 'r') {
        const a = await this.t.menu('Friend request', [{ label: 'Accept', value: 'y' }, { label: 'Ignore', value: 'n' }]);
        if (a === 'y') await this.flash(() => this.rpc('accept_friend_request', { p_from: uid }), 'You’re friends now');
        if (a === 'n') await this.flash(() => this.rpc('remove_friend', { p_other: uid }), 'Ignored');
      } else if (kind === 's') {
        if (await this.t.confirm('Cancel this friend request?')) await this.flash(() => this.rpc('remove_friend', { p_other: uid }), 'Cancelled');
      }
    }
  }

  /* ================= people / profiles ================= */
  async people() {
    for (;;) {
      const v = await this.t.menu('People', [{ label: 'Search', hint: 'by username or name', value: 'search' }, { label: 'Suggested for you', value: 'suggested' }, { label: 'Saved posts', value: 'saved' }]);
      if (v === null) return;
      if (v === 'saved') { await this.posts('Saved posts', 'saved_feed'); continue; }
      let list;
      if (v === 'search') { this.t.header('Search people'); const q = await this.t.input('Search:', { max: 40 }); if (!q || !q.trim()) continue; list = await this.flash(() => this.rpc('search_people', { p_query: q.trim() })); }
      else list = await this.flash(() => this.rpc('suggested_people', { p_limit: 20 }));
      if (!list) continue;
      for (;;) {
        const p = await this.t.menu(v === 'search' ? 'Results' : 'Suggested', list.map((x) => ({ label: `${name(x)}  ${at(x)}${x.is_private ? ' 🔒' : ''}`, hint: `${x.followers ?? 0} followers${x.mutuals ? ` · ${x.mutuals} mutual` : ''}${x.you_follow ? ` · ${x.you_follow === 'pending' ? 'requested' : 'following'}` : ''}`, value: x.username })), { sub: list.length ? '' : 'No one found.' });
        if (p === null) break;
        await this.profile(p);
      }
    }
  }

  async friends() {
    for (;;) {
      const fr = await this.flash(() => this.friendList());
      if (!fr) return;
      const v = await this.t.menu('Friends', fr.map((f) => ({ label: name(f), hint: at(f) + (f.status && f.status !== 'invisible' ? ` · ${f.status}` : ''), value: f.username })), { sub: fr.length ? '' : 'No friends yet. Find people in People and send a friend request.' });
      if (v === null) return;
      await this.profile(v);
    }
  }

  async profile(username) {
    let start = 0;
    for (;;) {
      const p = await this.flash(() => this.rpc('profile_view', { p_username: username }));
      if (!p) { if (p === null) { this.t.header('Profile'); this.t.bad('That account doesn’t exist.'); await this.t.pause(); } return; }
      const r = p.relation || {};
      const top = () => {
        const w = Math.min(this.t.cols - 6, 76);
        this.t.write(`  ${C.b}${C.wht}${name(p)}${C.reset} ${C.dgry}${at(p)}${p.pronouns ? ' · ' + safe(p.pronouns) : ''}${p.is_private ? ' · 🔒 private' : ''}${C.reset}\n`);
        this.t.write(`  ${C.b}${p.posts}${C.reset} posts   ${C.b}${p.followers}${C.reset} followers   ${C.b}${p.following}${C.reset} following${r.follows_me === 'accepted' ? `   ${C.dgry}follows you${C.reset}` : ''}${r.friend === 'friends' ? `   ${C.dgry}friends${C.reset}` : ''}\n`);
        if (p.bio) wrap(safe(p.bio), w).slice(0, 4).forEach((l) => this.t.write('  ' + l + '\n'));
        if (p.website) this.t.write(`  ${C.ul}${safe(p.website)}${C.reset}\n`);
        if (!p.can_view && !r.me) this.t.write(`\n  ${C.dgry}🔒 This account is private. Follow it to see posts.${C.reset}\n`);
        this.t.write('\n');
      };
      const items = [];
      if (r.me) {
        items.push({ label: 'My posts', value: 'posts' }, { label: 'Followers', value: 'followers' }, { label: 'Following', value: 'following' },
          { label: 'Edit name', value: 'ename' }, { label: 'Edit bio', value: 'ebio' }, { label: 'Edit website', value: 'eweb' });
      } else if (r.blocked) items.push({ label: 'Unblock', value: 'unblock' });
      else {
        items.push({ label: r.following === 'accepted' ? 'Unfollow' : r.following === 'pending' ? 'Cancel follow request' : (p.is_private ? 'Request to follow' : 'Follow'), value: 'follow' });
        items.push({ label: r.friend === 'friends' ? 'Remove friend' : r.friend === 'sent' ? 'Cancel friend request' : r.friend === 'received' ? 'Accept friend request' : 'Add friend', value: 'friend' });
        if (r.friend === 'friends') items.push({ label: 'Message', value: 'msg' });
        if (p.can_view) items.push({ label: `Posts (${p.posts})`, value: 'posts' }, { label: 'Followers', value: 'followers' }, { label: 'Following', value: 'following' });
        if (r.follows_me === 'accepted') items.push({ label: 'Remove as follower', value: 'rmfollower' });
        items.push({ label: 'Block', value: 'block' });
      }
      const v = await this.t.menu(r.me ? 'My profile' : 'Profile', items, { top, start });
      if (v === null) return;
      start = items.findIndex((i) => i.value === v);
      if (v === 'posts') await this.posts(`${at(p)} · posts`, 'user_posts', { p_user: p.id });
      if (v === 'followers' || v === 'following') {
        const list = await this.flash(() => this.rpc('follow_list', { p_user: p.id, p_kind: v }));
        if (list) { const u = await this.t.menu(`${at(p)} · ${v}`, list.map((x) => ({ label: name(x), hint: at(x) + (x.you_follow ? ' · ' + (x.you_follow === 'pending' ? 'requested' : 'following') : ''), value: x.username }))); if (u) await this.profile(u); }
      }
      if (v === 'follow') {
        if (r.following) await this.flash(() => this.rpc('unfollow_user', { p_user: p.id }), r.following === 'pending' ? 'Request cancelled' : 'Unfollowed');
        else { const s = await this.flash(() => this.rpc('follow_user', { p_user: p.id })); if (s) { this.t.ok(s === 'pending' ? 'Follow request sent' : 'Following'); await sleep(650); } }
      }
      if (v === 'friend') {
        if (r.friend === 'friends' && !(await this.t.confirm(`Remove ${at(p)} as a friend?`))) continue;
        if (r.friend === 'received') await this.flash(() => this.rpc('accept_friend_request', { p_from: p.id }), 'You’re friends now');
        else if (r.friend) await this.flash(() => this.rpc('remove_friend', { p_other: p.id }), 'Done');
        else await this.flash(() => this.rpc('send_friend_request', { p_username: p.username }), 'Friend request sent');
      }
      if (v === 'msg') { const id = await this.flash(() => this.rpc('open_dm', { p_other: p.id })); if (id) await this.chat({ kind: 'dm', id, title: name(p) }); }
      if (v === 'rmfollower' && (await this.t.confirm(`Remove ${at(p)} from your followers?`))) await this.flash(() => this.rpc('remove_follower', { p_from: p.id }), 'Removed');
      if (v === 'block' && (await this.t.confirm(`Block ${at(p)}? They won’t be able to see your posts or message you.`))) await this.flash(() => this.rest({ table: 'blocked_users', method: 'POST', body: { user_id: this.uid, blocked_id: p.id } }), 'Blocked');
      if (v === 'unblock') await this.flash(() => this.rest({ table: 'blocked_users', method: 'DELETE', filters: [{ col: 'user_id', op: 'eq', val: this.uid }, { col: 'blocked_id', op: 'eq', val: p.id }] }), 'Unblocked');
      const edit = { ename: ['display_name', 'Display name:', 64, p.display_name], ebio: ['bio', 'Bio:', 1000, p.bio], eweb: ['website', 'Website:', 200, p.website] }[v];
      if (edit) { const val = await this.t.input(edit[1], { max: edit[2], value: edit[3] || '' }); if (val !== null) await this.flash(() => this.rest({ table: 'profiles', method: 'PATCH', body: { [edit[0]]: val.trim() || null }, filters: [{ col: 'id', op: 'eq', val: this.uid }] }), 'Saved'); }
    }
  }

  async privacy(me) {
    this.t.header('Account privacy');
    this.t.write(me.is_private
      ? `  Your account is ${C.b}private${C.reset}: only people you approve see your posts, stories,\n  followers and following. Going public approves every waiting request.\n\n`
      : `  Your account is ${C.b}public${C.reset}: anyone signed in can see your posts.\n  Going private means new followers have to ask first.\n\n`);
    if (await this.t.confirm(me.is_private ? 'Make my account public?' : 'Make my account private?')) await this.flash(() => this.rpc('set_account_private', { p_private: !me.is_private }), 'Saved');
  }

  async snaps() {
    for (;;) {
      const list = await this.flash(() => this.rpc('snap_inbox'));
      if (!list) return;
      const items = list.map((s) => ({ label: `${s.unopened?.length ? '■ ' : '□ '}${name(s)}${s.streak ? `  🔥${s.streak}` : ''}`, hint: `${s.unopened?.length ? s.unopened.length + ' new · ' : ''}${s.last_dir === 'sent' ? (s.last_opened ? 'opened' : 'delivered') : (s.last_opened ? 'received' : 'new snap')}${s.screenshot ? ' · screenshot' : ''} · ${ago(s.last_at)}`, value: s.id }));
      const v = await this.t.menu('Snaps', items, { sub: 'Snaps are photos and videos — open them in the Antiplex web app. Streaks count days you both snapped.' });
      if (v === null) return;
      const s = list.find((x) => x.id === v);
      await this.profile(s.username);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
