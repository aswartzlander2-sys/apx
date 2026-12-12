/* Antiplex social: Feed, Explore, Saved, profiles (public / private), posts with likes, comments,
   saves and shares, 24-hour stories, notifications and requests — plus Snaps (camera, disappearing
   snaps, streaks). Following is one-way (private
   accounts approve followers); friends is the two-way chat friendship. */
(function () {
  const esc = NX.esc, $ = NX.$, P = () => NX.people;
  const db = () => window.db;
  const ME = () => NX.me;
  const ago = (t) => {
    const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
    if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86400) return Math.floor(s / 3600) + 'h';
    if (s < 7 * 86400) return Math.floor(s / 86400) + 'd';
    return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  };
  const n = (x) => (x >= 1e6 ? (x / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : x >= 1e4 ? Math.round(x / 1e3) + 'K' : x >= 1e3 ? (x / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(x ?? 0));
  async function rpc(fn, args = {}) { const { data, error } = await db().rpc(fn, args); if (error) throw new Error(error.message); return data; }
  const av = (p, size = 40) => P().avatar(p || {}, size, { halo: false, deco: false });
  const nameOf = (p) => p?.display_name || p?.username || 'someone';
  const VIS = { public: ['fa-earth-americas', 'Everyone'], followers: ['fa-user-group', 'Followers'], friends: ['fa-user-check', 'Friends'], only_me: ['fa-lock', 'Only me'] };
  // escape, then link @mentions and #tags
  const rich = (s) => esc(s || '').replace(/(^|[\s(])@([A-Za-z0-9_.]{2,32})/g, '$1<a href="#/u/$2" class="ax-at">@$2</a>').replace(/(^|\s)#([\p{L}\p{N}_]{1,50})/gu, '$1<span class="ax-tag">#$2</span>');
  const isVideo = (m) => /^video\//.test(m?.mime_type || '');

  /* ---------------- uploads ---------------- */
  async function shrink(file, max = 2048) {
    if (!/^image\/(jpeg|png|webp|heic|bmp)/.test(file.type) || file.type === 'image/gif') return { file };
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
      const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
      const blob = await new Promise((r) => c.toBlob(r, 'image/webp', 0.86));
      if (!blob || blob.size >= file.size) return { file, width: bmp.width, height: bmp.height };
      return { file: new File([blob], file.name.replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' }), width: w, height: h };
    } catch { return { file }; }
  }
  async function upload(file, kind, onProgress) {
    const s = await shrink(file);
    const safe = (s.file.name || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '_').slice(-80) || 'file';
    const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${safe}`;
    const up = await window.CloudGate.upload(`social/${ME().id}/${kind}`, name, s.file, { onProgress });
    return { url: up.url, key: up.key, mime_type: s.file.type || up.type, width: s.width || null, height: s.height || null };
  }
  const pickFiles = (accept, multiple) => new Promise((res) => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = accept; i.multiple = !!multiple;
    i.onchange = () => res([...i.files]); i.click();
  });

  /* ---------------- shared state: notifications badge ---------------- */
  const ax = NX.ax = { unread: 0, requests: 0, snaps: 0 };
  async function refreshCounts() {
    try {
      const [notes, reqs, snaps] = await Promise.all([rpc('notifications_list', { p_limit: 60 }), rpc('follow_requests'), rpc('snap_inbox')]);
      ax.unread = notes.filter((x) => !x.read_at).length; ax.requests = reqs.length;
      ax.snaps = snaps.reduce((a, s) => a + (s.unopened?.length || 0), 0);
      NX.emit('ax-counts');
    } catch { /* not ready yet */ }
  }
  ax.refreshCounts = refreshCounts;
  let live = null;
  ax.start = () => {
    refreshCounts();
    live = db().channel('ax-live')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${ME().id}` }, (p) => {
        refreshCounts();
        const k = p.new?.kind;
        if (k === 'snap') NX.toast('New blink', { icon: 'fa-ghost' });
        NX.emit('ax-note', p.new);
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'snaps', filter: `recipient_id=eq.${ME().id}` }, () => { refreshCounts(); NX.emit('ax-snaps'); })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'snaps', filter: `sender_id=eq.${ME().id}` }, () => NX.emit('ax-snaps'))
      .subscribe();
  };

  /* ---------------- post card ---------------- */
  function mediaHtml(p, big) {
    if (!p.media?.length) return '';
    const items = p.media.map((m, i) => `<div class="ax-slide${i ? '' : ' on'}" data-i="${i}">${isVideo(m)
      ? `<video src="${esc(m.url)}" playsinline controls preload="metadata" ${big ? '' : 'muted loop'}></video>`
      : `<img src="${esc(m.url)}" alt="" loading="lazy" decoding="async" data-act="dbl">`}</div>`).join('');
    const ratio = p.media[0].width && p.media[0].height ? Math.max(0.8, Math.min(1.91, p.media[0].width / p.media[0].height)) : 1;
    return `<div class="ax-media" style="--r:${ratio}">${items}${p.media.length > 1 ? `<button class="ax-nav prev" data-act="prev" aria-label="Previous"><i class="fa-solid fa-chevron-left"></i></button><button class="ax-nav next" data-act="next" aria-label="Next"><i class="fa-solid fa-chevron-right"></i></button><div class="ax-dots">${p.media.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}<div class="ax-heart"><i class="fa-solid fa-heart"></i></div></div>`;
  }
  function postCard(p, { big = false, comments = null } = {}) {
    const mine = p.author_id === ME().id;
    const vis = VIS[p.visibility] || VIS.public;
    const sh = p.shared ? (p.shared.unavailable
      ? '<div class="ax-shared gone">This post isn’t available.</div>'
      : `<a class="ax-shared" href="#/p/${esc(p.shared.id)}"><div class="ax-shared-head">${av(p.shared.author, 22)}<b>${esc(nameOf(p.shared.author))}</b><span>${ago(p.shared.created_at)}</span></div>${p.shared.caption ? `<div class="ax-cap">${rich(p.shared.caption)}</div>` : ''}${p.shared.media?.[0] ? (isVideo(p.shared.media[0]) ? `<video src="${esc(p.shared.media[0].url)}" muted playsinline preload="metadata"></video>` : `<img src="${esc(p.shared.media[0].url)}" alt="" loading="lazy">`) : ''}</a>`) : '';
    const likedBy = p.liked_by?.length ? `Liked by <a href="#/u/${esc(p.liked_by[0].username)}">${esc(p.liked_by[0].username)}</a>${p.likes > 1 ? ` and <b>${n(p.likes - 1)} other${p.likes - 1 === 1 ? '' : 's'}</b>` : ''}` : (p.likes != null ? `<b>${n(p.likes)}</b> like${p.likes === 1 ? '' : 's'}` : '');
    return `<article class="ax-post${big ? ' big' : ''}" data-post="${esc(p.id)}">
      <header class="ax-ph"><div class="ax-ph-who"><a href="#/u/${esc(p.author.username)}">${av(p.author, 36)}</a><span><a href="#/u/${esc(p.author.username)}"><b>${esc(nameOf(p.author))}</b></a><small>@${esc(p.author.username)} · <a href="#/p/${esc(p.id)}">${ago(p.created_at)}</a> · <i class="fa-solid ${vis[0]}" title="${vis[1]}"></i>${p.location ? ' · ' + esc(p.location) : ''}${p.edited_at ? ' · edited' : ''}</small></span></div>
        <button class="icon-btn" data-act="more" aria-label="More"><i class="fa-solid fa-ellipsis"></i></button></header>
      ${p.caption && !p.media?.length && !p.shared ? `<div class="ax-text${p.caption.length < 140 ? ' lg' : ''}">${rich(p.caption)}</div>` : ''}
      ${mediaHtml(p, big)}${sh}
      <div class="ax-acts">
        <button class="ax-act${p.liked ? ' on' : ''}" data-act="like" aria-label="Like"><i class="fa-${p.liked ? 'solid' : 'regular'} fa-heart"></i></button>
        <button class="ax-act" data-act="comment" aria-label="Comment"><i class="fa-regular fa-comment"></i></button>
        <button class="ax-act" data-act="share" aria-label="Share to your profile"><i class="fa-solid fa-retweet"></i></button>
        <button class="ax-act" data-act="send" aria-label="Send to friends"><i class="fa-regular fa-paper-plane"></i></button>
        <span class="grow"></span>
        <button class="ax-act${p.saved ? ' on' : ''}" data-act="save" aria-label="Save"><i class="fa-${p.saved ? 'solid' : 'regular'} fa-bookmark"></i></button>
      </div>
      ${likedBy ? `<div class="ax-likes">${likedBy}</div>` : (p.likes == null ? '<div class="ax-likes faint">Likes are hidden</div>' : '')}
      ${p.caption && (p.media?.length || p.shared) ? `<div class="ax-cap"><a href="#/u/${esc(p.author.username)}"><b>${esc(p.author.username)}</b></a> ${rich(p.caption)}</div>` : ''}
      ${comments ? `<div class="ax-comments">${comments.map(commentHtml).join('') || '<p class="faint">No comments yet.</p>'}</div>` : (p.comments ? `<a class="ax-more" href="#/p/${esc(p.id)}">View ${p.comments === 1 ? 'the comment' : `all ${n(p.comments)} comments`}</a>` : '')}
      ${p.comments_off && !mine ? '<div class="ax-off faint">Comments are turned off.</div>' : `<form class="ax-cin" data-act="cform"><input class="ax-cinput" maxlength="2200" placeholder="Add a comment…" autocomplete="off"><button class="ax-cpost" disabled>Post</button></form>`}
    </article>`;
  }
  function commentHtml(c) {
    return `<div class="ax-c${c.reply_to_id ? ' reply' : ''}" data-comment="${esc(c.id)}">${av(c.author, 28)}<div class="ax-c-body"><div><a href="#/u/${esc(c.author.username)}"><b>${esc(c.author.username)}</b></a> ${rich(c.content)}</div>
      <small>${ago(c.created_at)}${c.likes ? ` · ${c.likes} like${c.likes === 1 ? '' : 's'}` : ''} · <button data-act="creply">Reply</button>${c.author_id === ME().id ? ' · <button data-act="cdel">Delete</button>' : ''}</small></div>
      <button class="ax-clike${c.liked ? ' on' : ''}" data-act="clike" aria-label="Like comment"><i class="fa-${c.liked ? 'solid' : 'regular'} fa-heart"></i></button></div>`;
  }

  // One delegated handler for every post card on the page.
  function wirePosts(root, { reload } = {}) {
    const card = (el) => el.closest('[data-post]');
    const refresh = async (el) => {
      const c = card(el); if (!c) return;
      try {
        const p = await rpc('get_post', { p_post: c.dataset.post });
        if (!p) { c.remove(); return; }
        const big = c.classList.contains('big');
        const comments = big ? await rpc('post_comments_list', { p_post: p.id }) : null;
        const fresh = NX.h(postCard(p, { big, comments }));
        const slide = c.querySelector('.ax-slide.on')?.dataset.i;
        c.replaceWith(fresh);
        if (slide) go(fresh, +slide);
      } catch (e) { NX.fail(e); }
    };
    const go = (c, i) => {
      const slides = [...c.querySelectorAll('.ax-slide')], dots = [...c.querySelectorAll('.ax-dots i')];
      if (!slides.length) return;
      i = (i + slides.length) % slides.length;
      slides.forEach((s, j) => { s.classList.toggle('on', j === i); if (j !== i) s.querySelector('video')?.pause(); });
      dots.forEach((d, j) => d.classList.toggle('on', j === i));
    };
    const like = async (c, burst) => {
      const btn = c.querySelector('[data-act="like"]');
      if (burst) { const h = c.querySelector('.ax-heart'); h?.classList.remove('pop'); void h?.offsetWidth; h?.classList.add('pop'); if (btn.classList.contains('on')) return; }
      btn.classList.toggle('on'); btn.innerHTML = `<i class="fa-${btn.classList.contains('on') ? 'solid' : 'regular'} fa-heart"></i>`;
      try { await rpc('toggle_like', { p_post: c.dataset.post }); } catch (e) { NX.fail(e); }
      refresh(btn);
    };
    root.addEventListener('dblclick', (e) => { const c = card(e.target); if (c && e.target.closest('.ax-media')) like(c, true); });
    root.addEventListener('input', (e) => { if (e.target.classList.contains('ax-cinput')) e.target.form.querySelector('.ax-cpost').disabled = !e.target.value.trim(); });
    root.addEventListener('submit', async (e) => {
      const f = e.target.closest('.ax-cin'); if (!f) return;
      e.preventDefault();
      const input = f.querySelector('input'), text = input.value.trim(); if (!text) return;
      const c = card(f);
      f.querySelector('button').disabled = true;
      const { error } = await db().from('post_comments').insert({ post_id: c.dataset.post, content: text, reply_to_id: f.dataset.reply || null });
      if (error) { NX.fail(error); f.querySelector('button').disabled = false; return; }
      input.value = ''; delete f.dataset.reply;
      refresh(f);
    });
    root.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-act]'); if (!a) return;
      const c = card(a); if (!c) return;
      const id = c.dataset.post, act = a.dataset.act;
      if (act === 'dbl' || act === 'cform') return;
      e.preventDefault();
      if (act === 'prev' || act === 'next') { const i = +c.querySelector('.ax-slide.on').dataset.i; return go(c, i + (act === 'next' ? 1 : -1)); }
      if (act === 'like') return like(c);
      if (act === 'save') { try { const on = await rpc('toggle_save', { p_post: id }); NX.toast(on ? 'Saved' : 'Removed from saved', { icon: 'fa-bookmark' }); } catch (err) { NX.fail(err); } return refresh(a); }
      if (act === 'comment') return openPost(id);
      if (act === 'share') return share(id);
      if (act === 'send') return sendToFriends(id);
      if (act === 'creply') { const cm = a.closest('[data-comment]'); const f = c.querySelector('.ax-cin'); const who = cm.querySelector('b').textContent; f.dataset.reply = cm.dataset.comment; const i = f.querySelector('input'); i.value = '@' + who + ' '; i.focus(); i.dispatchEvent(new Event('input', { bubbles: true })); return; }
      if (act === 'clike') { try { await rpc('toggle_comment_like', { p_comment: a.closest('[data-comment]').dataset.comment }); } catch (err) { NX.fail(err); } return refresh(a); }
      if (act === 'cdel') { if (!(await NX.confirm({ title: 'Delete comment?', danger: true }))) return; const { error } = await db().from('post_comments').delete().eq('id', a.closest('[data-comment]').dataset.comment); if (error) NX.fail(error); return refresh(a); }
      if (act === 'more') {
        const p = await rpc('get_post', { p_post: id }).catch(() => null); if (!p) return;
        const mine = p.author_id === ME().id;
        NX.menu(a, [
          { label: 'Open post', icon: 'fa-arrow-up-right-from-square', onClick: () => NX.go('p/' + id) },
          { label: 'Copy link', icon: 'fa-link', onClick: () => NX.copy(location.origin + location.pathname + '#/p/' + id) },
          { label: 'Edit caption', icon: 'fa-pen', hidden: !mine, onClick: async () => { const v = await NX.prompt({ title: 'Edit caption', value: p.caption || '', multiline: true, max: 2200, allowEmpty: true }); if (v === null) return; const { error } = await db().from('posts').update({ caption: v || null, edited_at: new Date().toISOString() }).eq('id', id); error ? NX.fail(error) : refresh(a); } },
          { label: p.comments_off ? 'Turn comments on' : 'Turn comments off', icon: 'fa-comment-slash', hidden: !mine, onClick: async () => { await db().from('posts').update({ comments_off: !p.comments_off }).eq('id', id); refresh(a); } },
          { label: p.hide_likes ? 'Show like count' : 'Hide like count', icon: 'fa-heart-crack', hidden: !mine, onClick: async () => { await db().from('posts').update({ hide_likes: !p.hide_likes }).eq('id', id); refresh(a); } },
          { label: 'Unfollow @' + p.author.username, icon: 'fa-user-minus', hidden: mine, onClick: async () => { await rpc('unfollow_user', { p_user: p.author_id }).catch(NX.fail); NX.toast('Unfollowed'); reload?.(); } },
          { sep: true, hidden: !mine },
          { label: 'Delete post', icon: 'fa-trash', danger: true, hidden: !mine, onClick: async () => { if (!(await NX.confirm({ title: 'Delete this post?', body: 'It’s gone for everyone, with its likes and comments.', danger: true }))) return; const { error } = await db().from('posts').delete().eq('id', id); if (error) return NX.fail(error); c.remove(); NX.toast('Deleted'); if (location.hash.includes('/p/')) NX.go('feed'); } },
        ]);
      }
    });
    // pause videos that scroll away
    const io = new IntersectionObserver((es) => es.forEach((x) => { if (!x.isIntersecting) x.target.pause(); }), { threshold: 0.2 });
    new MutationObserver(() => root.querySelectorAll('video:not([data-io])').forEach((v) => { v.dataset.io = 1; io.observe(v); })).observe(root, { childList: true, subtree: true });
  }

  async function share(id) {
    const v = await NX.prompt({ title: 'Share to your profile', label: 'Say something (optional)', multiline: true, max: 2200, allowEmpty: true, ok: 'Share' });
    if (v === null) return;
    try { await rpc('create_post', { p_caption: v, p_visibility: ME().is_private ? 'followers' : 'public', p_media: [], p_shared: id }); NX.toast('Shared to your profile', { icon: 'fa-retweet' }); } catch (e) { NX.fail(e); }
  }

  /* ---------------- composer ---------------- */
  async function composer({ onDone } = {}) {
    const files = [];
    const body = NX.h(`<div class="ax-compose">
      <div class="ax-compose-who">${av(ME(), 40)}<div><b>${esc(nameOf(ME()))}</b>
        <select class="input ax-vis">${ME().is_private ? '' : '<option value="public">🌎 Everyone</option>'}<option value="followers">👥 Followers</option><option value="friends">🤝 Friends</option><option value="only_me">🔒 Only me</option></select></div></div>
      <textarea class="input ax-cap-in" rows="4" maxlength="2200" placeholder="What’s on your mind? @mention people, #tag things"></textarea>
      <div class="ax-thumbs"></div>
      <div class="ax-compose-row">
        <button type="button" class="btn btn-quiet btn-sm" data-add><i class="fa-solid fa-images"></i> Photos / videos</button>
        <input class="input ax-loc" maxlength="100" placeholder="Add a location">
      </div>
      <label class="ax-check"><input type="checkbox" class="ax-coff"> Turn off comments</label>
      <label class="ax-check"><input type="checkbox" class="ax-hlikes"> Hide the like count</label>
      <div class="ax-prog hidden"><div></div></div>
      <p class="err"></p></div>`);
    if (ME().is_private) body.querySelector('.ax-vis').insertAdjacentHTML('afterend', '<small class="faint" style="display:block;margin-top:4px">Your account is private, so posts go to your approved followers at most.</small>');
    const paint = () => {
      body.querySelector('.ax-thumbs').innerHTML = files.map((f, i) => `<div class="ax-thumb">${f.type.startsWith('video/') ? `<video src="${f._u}" muted></video>` : `<img src="${f._u}" alt="">`}<button type="button" data-rm="${i}" aria-label="Remove"><i class="fa-solid fa-xmark"></i></button></div>`).join('');
    };
    body.addEventListener('click', async (e) => {
      if (e.target.closest('[data-add]')) { const fs = await pickFiles('image/*,video/*', true); for (const f of fs.slice(0, 10 - files.length)) { f._u = URL.createObjectURL(f); files.push(f); } paint(); }
      const rm = e.target.closest('[data-rm]'); if (rm) { files.splice(+rm.dataset.rm, 1); paint(); }
    });
    const m = NX.modal({
      title: 'New post', body, wide: true, foot: [
        { label: 'Cancel', value: null },
        { label: 'Post', cls: 'btn-primary', primary: true, onClick: async () => {
          const cap = body.querySelector('.ax-cap-in').value.trim();
          if (!cap && !files.length) { body.querySelector('.err').textContent = 'Add a photo, a video or some text.'; return false; }
          const bar = body.querySelector('.ax-prog'); bar.classList.remove('hidden');
          try {
            const media = [];
            for (let i = 0; i < files.length; i++) media.push(await upload(files[i], 'post', (f) => { bar.firstElementChild.style.width = ((i + f) / files.length * 100) + '%'; }));
            const id = await rpc('create_post', { p_caption: cap, p_visibility: body.querySelector('.ax-vis').value, p_media: media, p_location: body.querySelector('.ax-loc').value.trim() || null, p_comments_off: body.querySelector('.ax-coff').checked, p_hide_likes: body.querySelector('.ax-hlikes').checked });
            NX.toast('Posted', { icon: 'fa-check' });
            onDone?.(id);
            return id;
          } catch (e) { body.querySelector('.err').textContent = e.message; bar.classList.add('hidden'); return false; }
        } },
      ],
    });
    return m.result;
  }

  /* ---------------- stories ---------------- */
  async function storyTray(host) {
    const tray = await rpc('story_tray').catch(() => []);
    const mine = tray.find((t) => t.id === ME().id);
    host.innerHTML = `<div class="ax-tray">
      <div class="ax-story me${mine ? ' has' : ''}">
        <button class="ax-story-av" ${mine ? `data-story="${esc(mine.id)}"` : 'data-story-add'} aria-label="${mine ? 'Your story' : 'Add to your story'}">${av(ME(), 60)}</button>
        <button class="ax-plus" data-story-add aria-label="Add to your story"><i class="fa-solid fa-plus"></i></button><small>Your story</small></div>
      ${tray.filter((t) => t.id !== ME().id).map((t) => `<button class="ax-story${t.unseen ? ' new' : ''}" data-story="${esc(t.id)}">${av(t, 60)}<small>${esc(t.username)}</small></button>`).join('')}
    </div>`;
    host.onclick = async (e) => {
      if (e.target.closest('[data-story-add]')) return addStory(() => storyTray(host));
      const b = e.target.closest('[data-story]'); if (!b) return;
      const i = tray.findIndex((t) => t.id === b.dataset.story);
      viewStories(tray, i, () => storyTray(host));
    };
  }
  async function addStory(after, file) {
    if (!file) [file] = await pickFiles('image/*,video/*');
    if (!file) return;
    const cap = await NX.prompt({ title: 'Add to your story', label: 'Caption (optional)', max: 300, allowEmpty: true, ok: 'Share to story' });
    if (cap === null) return;
    try {
      NX.toast('Uploading your story…', { icon: 'fa-cloud-arrow-up' });
      const up = await upload(file, 'story');
      const { error } = await db().from('stories').insert({ url: up.url, key: up.key, mime_type: up.mime_type, caption: cap || null, audience: 'followers' });
      if (error) throw new Error(error.message);
      NX.toast('Added to your story — it disappears in 24 hours', { icon: 'fa-circle-play' });
      after?.();
    } catch (e) { NX.fail(e); }
  }
  ax.addStory = addStory;
  function viewStories(tray, start, onClose) {
    let ui = start, si = Math.max(0, tray[start].stories.findIndex((s) => !s.seen)), timer = null, t0 = 0, paused = false, left = 0;
    const ov = NX.h('<div class="ax-sv" role="dialog" aria-modal="true"><div class="ax-sv-card"></div></div>');
    document.body.appendChild(ov);
    const close = () => { clearTimeout(timer); cancelAnimationFrame(raf); ov.remove(); document.removeEventListener('keydown', keys); onClose?.(); };
    let raf = 0;
    const next = () => { const u = tray[ui]; if (si < u.stories.length - 1) si++; else if (ui < tray.length - 1) { ui++; si = 0; } else return close(); show(); };
    const prev = () => { if (si > 0) si--; else if (ui > 0) { ui--; si = tray[ui].stories.length - 1; } show(); };
    function show() {
      clearTimeout(timer); cancelAnimationFrame(raf);
      const u = tray[ui], s = u.stories[si], mine = u.id === ME().id;
      if (!mine && !s.seen) { s.seen = true; db().from('story_views').upsert({ story_id: s.id, viewer_id: ME().id }, { ignoreDuplicates: true }).then(() => {}); }
      const card = ov.querySelector('.ax-sv-card');
      card.innerHTML = `<div class="ax-sv-bars">${u.stories.map((x, i) => `<i><b style="width:${i < si ? 100 : 0}%"></b></i>`).join('')}</div>
        <div class="ax-sv-head">${av(u, 32)}<b>${esc(u.username)}</b><span>${ago(s.created_at)}</span><span class="grow"></span>
          ${mine ? `<button class="icon-btn" data-sv="del" title="Delete"><i class="fa-solid fa-trash"></i></button>` : ''}<button class="icon-btn" data-sv="x" aria-label="Close"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="ax-sv-media">${/^video\//.test(s.mime_type) ? `<video src="${esc(s.url)}" autoplay playsinline></video>` : `<img src="${esc(s.url)}" alt="">`}</div>
        ${s.caption ? `<div class="ax-sv-cap">${rich(s.caption)}</div>` : ''}
        <button class="ax-sv-tap l" data-sv="prev" aria-label="Previous"></button><button class="ax-sv-tap r" data-sv="next" aria-label="Next"></button>
        <div class="ax-sv-foot">${mine ? `<button class="btn btn-quiet btn-sm" data-sv="viewers"><i class="fa-solid fa-eye"></i> ${s.views || 0} view${s.views === 1 ? '' : 's'}</button>` : `<form class="ax-sv-reply"><input placeholder="Reply to ${esc(u.username)}…" maxlength="1000"><button class="btn btn-primary btn-sm">Send</button></form>`}</div>`;
      const bar = card.querySelectorAll('.ax-sv-bars b')[si];
      const vid = card.querySelector('video');
      const dur = () => (vid && isFinite(vid.duration) ? vid.duration * 1000 : 5000);
      t0 = performance.now(); left = 0;
      const tick = () => { if (!paused) { const p = Math.min(1, (performance.now() - t0) / dur()); bar.style.width = (p * 100) + '%'; if (p >= 1) return next(); } raf = requestAnimationFrame(tick); };
      raf = requestAnimationFrame(tick);
      card.querySelector('.ax-sv-reply')?.addEventListener('focusin', () => { paused = true; left = performance.now() - t0; });
      card.querySelector('.ax-sv-reply')?.addEventListener('focusout', () => { paused = false; t0 = performance.now() - left; });
      card.querySelector('.ax-sv-reply')?.addEventListener('submit', async (e) => {
        e.preventDefault(); const v = e.target.querySelector('input').value.trim(); if (!v) return;
        try {
          const conv = await rpc('open_dm', { p_other: u.id });
          const { error } = await db().from('dm_messages').insert({ conversation_id: conv, content: `↩ Replied to your story: ${v}` });
          if (error) throw new Error(error.message);
          NX.toast('Reply sent', { icon: 'fa-paper-plane' }); e.target.querySelector('input').value = ''; e.target.querySelector('input').blur();
        } catch (err) { NX.toast(/friend/i.test(err.message) ? 'You can reply once you’re friends.' : err.message, { err: true }); }
      });
    }
    ov.addEventListener('click', async (e) => {
      if (e.target === ov) return close();
      const b = e.target.closest('[data-sv]'); if (!b) return;
      const k = b.dataset.sv;
      if (k === 'x') close(); if (k === 'next') next(); if (k === 'prev') prev();
      if (k === 'del') { paused = true; if (await NX.confirm({ title: 'Delete this story?', danger: true })) { await db().from('stories').delete().eq('id', tray[ui].stories[si].id); close(); } else paused = false; }
      if (k === 'viewers') {
        paused = true;
        const list = await rpc('story_viewers', { p_story: tray[ui].stories[si].id }).catch(() => []);
        await NX.modal({ title: 'Viewers', body: list.length ? `<div class="ax-people">${list.map((x) => `<a class="ax-person" href="#/u/${esc(x.username)}">${av(x, 36)}<span><b>${esc(nameOf(x))}</b><small>@${esc(x.username)} · ${ago(x.viewed_at)}</small></span></a>`).join('')}</div>` : '<p class="faint">No one yet.</p>' }).result;
        paused = false; t0 = performance.now() - left;
      }
    });
    const keys = (e) => { if (e.target.closest?.('input')) return; if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') next(); if (e.key === 'ArrowLeft') prev(); };
    document.addEventListener('keydown', keys);
    show();
  }

  /* ---------------- people lists ---------------- */
  const personRow = (x, { btn = true } = {}) => {
    const f = x.you_follow;
    return `<div class="ax-person"><a href="#/u/${esc(x.username)}">${av(x, 40)}<span><b>${esc(nameOf(x))}${x.is_private ? ' <i class="fa-solid fa-lock faint" title="Private account"></i>' : ''}</b><small>@${esc(x.username)}${x.mutuals ? ` · ${x.mutuals} mutual` : ''}${x.followers != null ? ` · ${n(x.followers)} followers` : ''}</small></span></a>
      ${btn && x.id !== ME().id ? `<button class="btn btn-sm ${f ? 'btn-quiet' : 'btn-primary'}" data-follow="${esc(x.id)}" data-state="${esc(f || '')}" data-private="${x.is_private ? 1 : ''}">${f === 'accepted' ? 'Following' : f === 'pending' ? 'Requested' : 'Follow'}</button>` : ''}</div>`;
  };
  async function followBtn(b) {
    const id = b.dataset.follow, st = b.dataset.state;
    b.disabled = true;
    try {
      if (st) { await rpc('unfollow_user', { p_user: id }); b.dataset.state = ''; b.textContent = 'Follow'; b.className = 'btn btn-sm btn-primary'; }
      else { const s = await rpc('follow_user', { p_user: id }); b.dataset.state = s; b.textContent = s === 'pending' ? 'Requested' : 'Following'; b.className = 'btn btn-sm btn-quiet'; }
    } catch (e) { NX.fail(e); }
    b.disabled = false;
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-follow]'); if (b) { e.preventDefault(); followBtn(b); } });
  async function followListModal(user, kind) {
    try {
      const list = await rpc('follow_list', { p_user: user.id, p_kind: kind });
      NX.modal({ title: kind === 'followers' ? 'Followers' : 'Following', body: list.length ? `<div class="ax-people">${list.map((x) => personRow(x)).join('')}</div>` : '<p class="faint">No one yet.</p>' });
    } catch (e) { NX.fail(e); }
  }

  /* ================= the Social view ================= */
  let main, page = null, onRoute = [];
  // the Antiplex grid: faint grey squares that slowly fade in and out behind the social pages
  function pixels(host) {
    if (!host || host.querySelector(':scope > .ax-pixels') || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ns = 'http://www.w3.org/2000/svg', cols = 32, rows = 20;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'ax-pixels ax-pixels-app'); svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', `0 0 ${cols} ${rows}`); svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      if (Math.random() < 0.45) continue;
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x + 0.1); r.setAttribute('y', y + 0.1); r.setAttribute('width', 0.8); r.setAttribute('height', 0.8); r.setAttribute('rx', 0.15);
      r.style.animationDelay = `${(Math.random() * 7).toFixed(2)}s`; r.style.animationDuration = `${(6 + Math.random() * 7).toFixed(2)}s`;
      svg.append(r);
    }
    host.prepend(svg);
  }

  function pageHead(title, icon, extra = '') {
    return `<div class="chat-head ax-head"><button class="icon-btn mobile-only" data-drawer aria-label="Menu"><i class="fa-solid fa-bars"></i></button><i class="fa-solid ${icon} faint"></i><b>${esc(title)}</b><span class="grow"></span>${extra}</div>`;
  }

  async function render(parts) {
    const [a, b] = parts;
    stopCam?.(); stopCam = null;
    page = a === 'u' && b === ME().username ? 'me' : a;
    main.innerHTML = '';
    main.onclick = (e) => { if (e.target.closest('[data-drawer]')) NX.openDrawer(); };
    const go = () => {
      if (a === 'feed') { NX.go('home', { replace: true }); return; }
      if (a === 'snaps' || a === 'blinks') { page = 'snaps'; return snapsPage(); }
      if (a === 'explore') return explorePage(b ? decodeURIComponent(b) : '');
      if (a === 'saved') return gridPage('Saved', 'fa-bookmark', 'saved_feed', {}, 'Posts you save show up here. Only you can see them.');
      if (a === 'notifications') return notesPage();
      if (a === 'requests') return requestsPage();
      if (a === 'u' && b) return profilePage(decodeURIComponent(b));
      if (a === 'p' && b) return postPage(b);
    };
    const out = go();   // each page draws its frame right away, so the squares can go behind it
    pixels(main);
    return out;
  }

  async function feedPage() {
    main.innerHTML = pageHead('Feed', 'fa-house') + `<div class="ax-scroll"><div class="ax-col">
      <div class="ax-tray-host"></div>
      <button class="ax-composer" data-compose>${av(ME(), 40)}<span>What’s on your mind, ${esc(nameOf(ME()).split(' ')[0])}?</span><i class="fa-solid fa-images"></i></button>
      <div class="ax-list"></div><div class="ax-end"></div></div>
      <aside class="ax-aside"></aside></div>`;
    main.querySelector('[data-compose]').onclick = () => composer({ onDone: () => feedPage() });
    storyTray(main.querySelector('.ax-tray-host'));
    const list = main.querySelector('.ax-list');
    wirePosts(list, { reload: feedPage });
    await pager(list, main.querySelector('.ax-end'), 'feed', {}, `<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-seedling"></i></div><h3>Your feed is empty</h3><p>Follow people to see their posts here, or share your first post.</p><a class="btn btn-primary" href="#/explore">Find people</a></div>`);
    suggestions(main.querySelector('.ax-aside'));
  }
  async function suggestions(host) {
    const list = await rpc('suggested_people', { p_limit: 6 }).catch(() => []);
    host.innerHTML = `<div class="ax-me">${av(ME(), 48)}<span><b>${esc(nameOf(ME()))}</b><small>@${esc(ME().username)}${ME().is_private ? ' · private' : ''}</small></span><a href="#/u/${esc(ME().username)}">Profile</a></div>
      ${list.length ? `<h4>Suggested for you</h4><div class="ax-people">${list.map((x) => personRow(x)).join('')}</div>` : ''}
      <p class="ax-foot faint">Antiplex · self-hosted</p>`;
  }
  // loads pages of posts from an RPC as you scroll
  async function pager(list, end, fn, args, empty, render = (p) => postCard(p)) {
    let before = null, done = false, busy = false, first = true;
    const more = async () => {
      if (busy || done) return; busy = true;
      end.innerHTML = '<div class="ax-spin"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
      try {
        const rows = await rpc(fn, { ...args, p_before: before, p_limit: 15 });
        if (first && !rows.length && empty) list.innerHTML = empty;
        first = false;
        rows.forEach((p) => list.insertAdjacentHTML('beforeend', render(p)));
        if (rows.length) before = rows.at(-1).created_at;
        if (rows.length < 15) done = true;
      } catch (e) { list.insertAdjacentHTML('beforeend', `<p class="err">${esc(e.message)}</p>`); done = true; }
      end.innerHTML = done && !first && list.children.length > 2 ? '<p class="faint ax-allcaught"><i class="fa-solid fa-check"></i> You’re all caught up</p>' : '';
      busy = false;
    };
    const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) more(); }, { rootMargin: '600px' });
    io.observe(end);
    await more();
  }

  async function explorePage(q) {
    main.innerHTML = pageHead('Explore', 'fa-compass') + `<div class="ax-scroll"><div class="ax-col wide">
      <form class="ax-search big"><i class="fa-solid fa-magnifying-glass"></i><input placeholder="Search people by name or username" maxlength="40" value="${esc(q)}"></form>
      <div class="ax-found"></div><h4 class="ax-h4">Popular posts</h4><div class="ax-grid"></div><div class="ax-end"></div></div></div>`;
    main.querySelector('.ax-search').onsubmit = (e) => { e.preventDefault(); const v = e.target.querySelector('input').value.trim(); NX.go('explore' + (v ? '/' + encodeURIComponent(v) : '')); };
    const found = main.querySelector('.ax-found');
    if (q) {
      const list = await rpc('search_people', { p_query: q }).catch(() => []);
      found.innerHTML = `<h4 class="ax-h4">People</h4>${list.length ? `<div class="ax-people">${list.map((x) => personRow(x)).join('')}</div>` : '<p class="faint">No one found.</p>'}`;
    } else {
      const list = await rpc('suggested_people', { p_limit: 8 }).catch(() => []);
      if (list.length) found.innerHTML = `<h4 class="ax-h4">People you might know</h4><div class="ax-people cols">${list.map((x) => personRow(x)).join('')}</div>`;
    }
    const grid = main.querySelector('.ax-grid');
    wireGrid(grid);
    await pager(grid, main.querySelector('.ax-end'), 'explore', {}, '<p class="faint">No public posts yet.</p>', tile);
  }
  function tile(p) {
    const m = p.media?.[0];
    const inner = m ? (isVideo(m) ? `<video src="${esc(m.url)}" muted playsinline preload="metadata"></video><i class="fa-solid fa-play ax-tile-ic"></i>` : `<img src="${esc(m.url)}" alt="" loading="lazy">`)
      : `<div class="ax-tile-text">${esc((p.caption || (p.shared ? '↻ ' + (p.shared.caption || 'shared a post') : '')).slice(0, 180))}</div>`;
    return `<a class="ax-tile" href="#/p/${esc(p.id)}">${inner}${p.media?.length > 1 ? '<i class="fa-solid fa-clone ax-tile-ic"></i>' : ''}<span class="ax-tile-over"><span><i class="fa-solid fa-heart"></i> ${p.likes == null ? '–' : n(p.likes)}</span><span><i class="fa-solid fa-comment"></i> ${n(p.comments)}</span></span></a>`;
  }
  function wireGrid() { /* tiles are plain links */ }
  async function gridPage(title, icon, fn, args, empty) {
    main.innerHTML = pageHead(title, icon) + `<div class="ax-scroll"><div class="ax-col wide"><div class="ax-grid"></div><div class="ax-end"></div></div></div>`;
    await pager(main.querySelector('.ax-grid'), main.querySelector('.ax-end'), fn, args, `<p class="faint" style="grid-column:1/-1;padding:30px;text-align:center">${empty}</p>`, tile);
  }

  async function postPage(id) {
    main.innerHTML = pageHead('Post', 'fa-image', '<button class="btn btn-quiet btn-sm" data-back><i class="fa-solid fa-arrow-left"></i> Back</button>') + '<div class="ax-scroll"><div class="ax-col"><div class="ax-list"></div></div></div>';
    main.querySelector('[data-back]').onclick = () => history.length > 1 ? history.back() : NX.go('feed');
    const list = main.querySelector('.ax-list');
    wirePosts(list);
    try {
      const p = await rpc('get_post', { p_post: id });
      if (!p) { list.innerHTML = '<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-lock"></i></div><h3>This post isn’t available</h3><p>It was deleted, or it’s from a private account you don’t follow.</p></div>'; return; }
      const comments = await rpc('post_comments_list', { p_post: id });
      list.innerHTML = postCard(p, { big: true, comments });
    } catch (e) { list.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
  }

  // target: draw into this element instead of the main area (your profile inside Settings → Profile)
  async function profilePage(username, target) {
    const spin = '<div class="ax-spin"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
    let host;
    if (target) { target.innerHTML = `<div class="ax-prof-host">${spin}</div>`; host = target.querySelector('.ax-prof-host'); }
    else { main.innerHTML = pageHead('@' + username, 'fa-circle-user') + `<div class="ax-scroll"><div class="ax-col wide ax-prof-host">${spin}</div></div>`; host = main.querySelector('.ax-prof-host'); }
    const again = () => profilePage(username, target);
    let p;
    try { p = await rpc('profile_view', { p_username: username }); } catch (e) { host.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    if (!p) { host.innerHTML = '<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-user-slash"></i></div><h3>No one has that username</h3></div>'; return; }
    const r = p.relation || {}, me = r.me;
    const followLabel = r.following === 'accepted' ? 'Following' : r.following === 'pending' ? 'Requested' : (r.follows_me === 'accepted' ? 'Follow back' : 'Follow');
    // one relationship: following someone asks them to be friends
    const relLabel = r.friend === 'friends' ? '<i class="fa-solid fa-user-check"></i> Friends'
      : r.friend === 'received' || r.follows_me === 'pending' ? '<i class="fa-solid fa-user-plus"></i> Accept request'
      : r.following === 'pending' ? 'Requested'
      : r.following === 'accepted' ? 'Following' : (r.follows_me === 'accepted' ? 'Follow back' : '<i class="fa-solid fa-user-plus"></i> Follow');
    host.innerHTML = `<div class="ax-prof">
      <div class="ax-banner"${p.banner_url ? ` style="background-image:url('${esc(p.banner_url)}')"` : ''}></div>
      <div class="ax-prof-top">${av(p, 112)}
        <div class="ax-prof-main">
          <div class="ax-prof-name"><h2>${esc(nameOf(p))}</h2>${p.is_private ? '<span class="ax-pill"><i class="fa-solid fa-lock"></i> Private</span>' : ''}${p.platform_role ? `<span class="ax-pill">${esc(p.platform_role)}</span>` : ''}</div>
          <div class="faint">@${esc(p.username)}${p.pronouns ? ' · ' + esc(p.pronouns) : ''}${r.follows_me === 'accepted' && !me ? ' · <span class="ax-pill sm">Follows you</span>' : ''}</div>
          <div class="ax-stats"><span><b>${n(p.posts)}</b> posts</span><button data-list="followers"${p.can_view ? '' : ' disabled'}><b>${n(p.followers)}</b> followers</button><button data-list="following"${p.can_view ? '' : ' disabled'}><b>${n(p.following)}</b> following</button></div>
          ${p.bio ? `<div class="ax-bio">${rich(p.bio)}</div>` : ''}
          ${p.website ? `<a class="ax-web" href="${esc(/^https?:\/\//.test(p.website) ? p.website : 'https://' + p.website)}" target="_blank" rel="noopener noreferrer nofollow"><i class="fa-solid fa-link"></i> ${esc(p.website.replace(/^https?:\/\//, ''))}</a>` : ''}
          ${!me && r.mutuals ? `<div class="faint ax-mut">${r.mutuals} mutual follower${r.mutuals === 1 ? '' : 's'}</div>` : ''}
          <div class="ax-prof-btns">${me
            ? `<button class="btn btn-quiet btn-sm" data-pa="edit"><i class="fa-solid fa-pen"></i> Edit profile</button><button class="btn btn-quiet btn-sm" data-pa="privacy"><i class="fa-solid fa-${p.is_private ? 'lock' : 'earth-americas'}"></i> ${p.is_private ? 'Private account' : 'Public account'}</button><button class="btn btn-quiet btn-sm" data-pa="story"><i class="fa-solid fa-circle-plus"></i> Add to story</button>`
            : r.blocked ? '<button class="btn btn-quiet btn-sm" data-pa="unblock">Unblock</button>'
              : `<button class="btn btn-sm ${r.friend === 'friends' || r.following ? 'btn-quiet' : 'btn-primary'}" data-pa="${r.friend === 'received' ? 'accept' : 'follow'}">${relLabel}</button>
                 ${r.friend === 'friends' ? '<button class="btn btn-quiet btn-sm" data-pa="msg"><i class="fa-solid fa-comment"></i> Message</button>' : ''}
                 <button class="icon-btn" data-pa="more" aria-label="More"><i class="fa-solid fa-ellipsis"></i></button>`}</div>
        </div></div>
      ${!p.can_view ? `<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-lock"></i></div><h3>This account is private</h3><p>${r.following === 'pending' ? 'Your follow request is waiting for approval.' : 'Follow this account to see their photos, videos and stories.'}</p></div>`
        : `<div class="ax-tabs"><button class="on" data-tab="user_posts"><i class="fa-solid fa-table-cells"></i> Posts</button>${me ? '<button data-tab="saved_feed"><i class="fa-solid fa-bookmark"></i> Saved</button><button data-tab="archive"><i class="fa-solid fa-clock-rotate-left"></i> Story archive</button>' : ''}</div><div class="ax-grid"></div><div class="ax-end"></div>`}
    </div>`;
    const loadTab = async (fn) => {
      host.querySelector('.ax-grid').innerHTML = '';
      host.querySelector('.ax-grid').classList.toggle('ax-archive', fn === 'archive');
      if (fn === 'archive') {
        // every story you've posted, including the ones that are past their 24 hours (only you see this)
        const { data } = await db().from('stories').select('*').eq('author_id', ME().id).order('created_at', { ascending: false }).limit(300);
        const list = data || [];
        const grid = host.querySelector('.ax-grid');
        grid.innerHTML = list.length ? list.map((x) => `<button class="ax-tile" data-arch="${esc(x.id)}">${/^video\//.test(x.mime_type) ? `<video src="${esc(x.url)}" muted preload="metadata"></video>` : `<img src="${esc(x.url)}" alt="" loading="lazy">`}<span class="ax-tile-date">${new Date(x.created_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}</span></button>`).join('')
          : '<p class="faint" style="grid-column:1/-1;padding:30px;text-align:center">Stories you share stay here after their 24 hours. Only you can see your archive.</p>';
        grid.onclick = (e) => {
          const b = e.target.closest('[data-arch]'); if (!b) return;
          const i = list.findIndex((x) => x.id === b.dataset.arch);
          viewStories([{ ...ME(), id: ME().id, stories: list.slice(i).map((x) => ({ ...x, seen: true })) }], 0, () => {});
        };
        return;
      }
      const end = host.querySelector('.ax-end'), fresh = end.cloneNode(); end.replaceWith(fresh);
      pager(host.querySelector('.ax-grid'), fresh, fn, fn === 'user_posts' ? { p_user: p.id } : {}, `<p class="faint" style="grid-column:1/-1;padding:30px;text-align:center">${fn === 'saved_feed' ? 'Nothing saved yet.' : me ? 'Share your first post.' : 'No posts yet.'}</p>`, tile);
    };
    if (p.can_view) loadTab('user_posts');
    host.onclick = async (e) => {
      const tab = e.target.closest('[data-tab]');
      if (tab) { host.querySelectorAll('[data-tab]').forEach((t) => t.classList.toggle('on', t === tab)); return loadTab(tab.dataset.tab); }
      const l = e.target.closest('[data-list]'); if (l && !l.disabled) return followListModal(p, l.dataset.list);
      const b = e.target.closest('[data-pa]'); if (!b) return;
      const act = b.dataset.pa;
      try {
        if (act === 'accept') { await rpc('accept_follow', { p_from: p.id }); NX.toast(`You and @${p.username} are friends now`); NX.data.refreshFriends?.(); }
        if (act === 'follow') {
          const on = r.friend === 'friends' || r.following;
          if (on) {
            const what = r.friend === 'friends' ? 'Unfriend' : r.following === 'pending' ? 'Cancel request' : 'Unfollow';
            if (!(await NX.confirm({ title: `${what} @${p.username}?`, body: r.friend === 'friends' ? 'You stop following each other and can’t message or send blinks until you’re friends again.' : p.is_private ? 'Their account is private: you’d have to ask again to see their posts.' : '', ok: what, danger: r.friend === 'friends' }))) return;
            await rpc('unfollow_user', { p_user: p.id });
          } else {
            const st = await rpc('follow_user', { p_user: p.id });
            NX.toast(st === 'friends' ? `You and @${p.username} are friends now` : st === 'pending' ? 'Request sent' : `Following @${p.username} — they can follow back to be friends`);
          }
          NX.data.refreshFriends?.();
        }
        if (act === 'msg') { const id = await rpc('open_dm', { p_other: p.id }); await NX.data.loadInbox?.().catch(() => {}); return NX.go('dm/' + id); }
        if (act === 'unblock') { await db().from('blocked_users').delete().eq('user_id', ME().id).eq('blocked_id', p.id); }
        if (act === 'edit') { if (target) return document.querySelector('.page [data-k="display_name"]')?.focus(); return NX.go('settings/profile'); }
        if (act === 'story') return addStory(again);
        if (act === 'privacy') {
          const to = !p.is_private;
          if (!(await NX.confirm({ title: to ? 'Make your account private?' : 'Make your account public?', body: to ? 'Only people you approve will see your posts, stories, followers and following. People who already follow you stay.' : 'Anyone signed in can see your posts. Everyone waiting on a follow request is approved.', ok: to ? 'Go private' : 'Go public' }))) return;
          await rpc('set_account_private', { p_private: to }); ME().is_private = to;
          NX.toast(to ? 'Your account is private' : 'Your account is public');
        }
        if (act === 'more') {
          return NX.menu(b, [
            { label: 'Copy profile link', icon: 'fa-link', onClick: () => NX.copy(location.origin + location.pathname + '#/u/' + p.username) },
            { label: 'Remove as follower', icon: 'fa-user-xmark', hidden: r.follows_me !== 'accepted', onClick: async () => { await rpc('remove_follower', { p_from: p.id }).catch(NX.fail); again(); } },
            { sep: true },
            { label: `Block @${p.username}`, icon: 'fa-ban', danger: true, onClick: async () => { if (!(await NX.confirm({ title: `Block @${p.username}?`, body: 'They won’t see your posts or stories, can’t message you, and you both stop following each other.', ok: 'Block', danger: true }))) return; const { error } = await db().from('blocked_users').insert({ user_id: ME().id, blocked_id: p.id }); if (error) NX.fail(error); again(); } },
          ]);
        }
      } catch (err) { NX.fail(err); }
      again();
    };
  }

  async function notesPage() {
    main.innerHTML = pageHead('Notifications', 'fa-heart', '<button class="btn btn-quiet btn-sm" data-readall>Mark all read</button>') + '<div class="ax-scroll"><div class="ax-col"><div class="ax-reqs"></div><div class="ax-notes"></div></div></div>';
    const TXT = { follow: 'started following you.', follow_request: 'asked to follow you.', follow_accepted: 'accepted your follow request.', like: 'liked your post.', comment: 'commented:', comment_like: 'liked your comment.', mention: 'mentioned you:', snap: 'sent you a blink.', story_reply: 'replied to your story.', share: 'shared your post.', friend_request: 'sent you a friend request.', friend_accepted: 'accepted your friend request.' };
    const [list, reqs] = await Promise.all([rpc('notifications_list', { p_limit: 80 }).catch(() => []), rpc('follow_requests').catch(() => [])]);
    if (reqs.length) main.querySelector('.ax-reqs').innerHTML = `<a class="ax-reqlink" href="#/requests"><span class="ax-stack">${reqs.slice(0, 2).map((x) => av(x, 32)).join('')}</span><span><b>Follow requests</b><small>${esc(reqs[0].username)}${reqs.length > 1 ? ` + ${reqs.length - 1} more` : ''}</small></span><em>${reqs.length}</em></a>`;
    const groups = { Today: [], 'This week': [], Earlier: [] };
    list.forEach((x) => { const age = Date.now() - new Date(x.created_at); (age < 86400e3 ? groups.Today : age < 7 * 86400e3 ? groups['This week'] : groups.Earlier).push(x); });
    main.querySelector('.ax-notes').innerHTML = !list.length ? '<div class="empty ax-empty"><div class="ico"><i class="fa-regular fa-heart"></i></div><h3>Nothing yet</h3><p>Likes, comments, follows and mentions show up here.</p></div>'
      : Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) => `<h4 class="ax-h4">${k}</h4>${v.map((x) => `<div class="ax-note${x.read_at ? '' : ' unread'}" data-note-go="${esc(x.post_id ? 'p/' + x.post_id : x.kind === 'snap' ? 'blinks' : x.kind === 'follow_request' ? 'requests' : x.kind.startsWith('friend') ? 'home/pending' : 'u/' + (x.actor?.username || ''))}">
          ${av(x.actor, 40)}<div class="ax-note-txt"><a href="#/u/${esc(x.actor?.username || '')}"><b>${esc(x.actor?.username || 'someone')}</b></a> ${TXT[x.kind] || x.kind}${x.text && (x.kind === 'comment' || x.kind === 'mention') ? ` <span class="ax-q">${esc(x.text)}</span>` : ''} <small>${ago(x.created_at)}</small></div>
          ${x.thumb ? `<img class="ax-note-th" src="${esc(x.thumb)}" alt="">` : (x.kind === 'follow' || x.kind === 'follow_accepted') && x.actor ? `<button class="btn btn-sm ${x.you_follow ? 'btn-quiet' : 'btn-primary'}" data-follow="${esc(x.actor.id)}" data-state="${esc(x.you_follow || '')}">${x.you_follow === 'accepted' ? 'Following' : x.you_follow === 'pending' ? 'Requested' : 'Follow back'}</button>` : ''}</div>`).join('')}`).join('');
    main.querySelector('.ax-notes').onclick = (e) => { if (e.target.closest('a,button')) return; const r = e.target.closest('[data-note-go]'); if (r) NX.go(r.dataset.noteGo); };
    main.querySelector('[data-readall]').onclick = async () => { await rpc('notifications_read').catch(() => {}); refreshCounts(); notesPage(); };
    setTimeout(() => rpc('notifications_read').then(refreshCounts).catch(() => {}), 1500);
  }

  async function requestsPage() {
    main.innerHTML = pageHead('Requests', 'fa-user-clock') + '<div class="ax-scroll"><div class="ax-col"><div class="ax-rq"></div></div></div>';
    const host = main.querySelector('.ax-rq');
    const paint = async () => {
      const list = await rpc('follow_requests').catch(() => []);
      const sent = (await db().from('friendships').select('friend_id').eq('user_id', ME().id).eq('status', 'pending')).data || [];
      const sids = sent.map((x) => x.friend_id);
      const sp = sids.length ? (await db().from('profiles').select('id,username,display_name,avatar_url,accent_color').in('id', sids)).data || [] : [];
      host.innerHTML = `<p class="faint ax-explain">Following someone asks them to be friends. When they accept (or follow you back) you’re friends: you see each other’s posts and stories — even on private accounts — and can message and send blinks.</p>
        <h4 class="ax-h4">Requests to you</h4>${list.length ? list.map((x) => `<div class="ax-person"><a href="#/u/${esc(x.username)}">${av(x, 40)}<span><b>${esc(nameOf(x))}</b><small>@${esc(x.username)} · ${ago(x.requested_at)}</small></span></a><button class="btn btn-sm btn-primary" data-acc="${esc(x.id)}">Accept</button><button class="btn btn-sm btn-quiet" data-dec="${esc(x.id)}">Delete</button></div>`).join('') : '<p class="faint">No one is waiting.</p>'}
        <h4 class="ax-h4">Waiting on them</h4>${sp.length ? sp.map((x) => `<div class="ax-person"><a href="#/u/${esc(x.username)}">${av(x, 40)}<span><b>${esc(nameOf(x))}</b><small>@${esc(x.username)}</small></span></a><button class="btn btn-sm btn-quiet" data-cancel="${esc(x.id)}">Cancel</button></div>`).join('') : '<p class="faint">No requests sent.</p>'}`;
    };
    host.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      try {
        if (b.dataset.acc) { await rpc('accept_follow', { p_from: b.dataset.acc }); NX.toast('You’re friends now'); }
        if (b.dataset.dec) await rpc('remove_follower', { p_from: b.dataset.dec });
        if (b.dataset.cancel) await rpc('unfollow_user', { p_user: b.dataset.cancel });
        NX.data.refreshFriends?.();
      } catch (err) { NX.fail(err); }
      refreshCounts(); paint();
    };
    paint();
  }

  /* ---------------- post window (Instagram-style) ---------------- */
  async function sendToFriends(postId) {
    const friends = await friendsList();
    if (!friends.length) return NX.toast('Add friends to send them posts.', { err: true });
    const pick = new Set();
    const body = NX.h(`<div class="ax-pick">${friends.map((f) => `<label class="ax-person"><input type="checkbox" value="${esc(f.id)}">${av(f, 36)}<span><b>${esc(nameOf(f))}</b><small>@${esc(f.username)}</small></span></label>`).join('')}</div>`);
    body.onchange = (e) => { e.target.checked ? pick.add(e.target.value) : pick.delete(e.target.value); };
    const ok = await NX.modal({ title: 'Send to…', body, foot: [{ label: 'Cancel', value: null }, { label: 'Send', cls: 'btn-primary', primary: true, value: true }] }).result;
    if (!ok || !pick.size) return;
    const link = location.origin + location.pathname + '#/p/' + postId;
    let n = 0;
    for (const id of pick) {
      try {
        const conv = await rpc('open_dm', { p_other: id });
        const { error } = await db().from('dm_messages').insert({ conversation_id: conv, content: `Shared a post: ${link}` });
        if (!error) n++;
      } catch { /* skip */ }
    }
    NX.toast(n ? `Sent to ${n} friend${n === 1 ? '' : 's'}` : 'Couldn’t send it', { icon: 'fa-paper-plane', err: !n });
  }
  ax.sendToFriends = sendToFriends;

  async function openPost(id) {
    let p;
    try { p = await rpc('get_post', { p_post: id }); } catch (e) { return NX.fail(e); }
    if (!p) return NX.toast('This post isn’t available.', { err: true });
    const ov = NX.h('<div class="ax-pm-ov" role="dialog" aria-modal="true"><button class="ax-pm-x" aria-label="Close"><i class="fa-solid fa-xmark"></i></button><div class="ax-pm"><div class="ax-pm-media"></div><div class="ax-pm-side"></div></div></div>');
    document.body.appendChild(ov);
    const mediaBox = ov.querySelector('.ax-pm-media'), side = ov.querySelector('.ax-pm-side');
    let slide = 0;
    const paintMedia = () => {
      if (p.media?.length) {
        const m = p.media[slide];
        mediaBox.innerHTML = (isVideo(m) ? `<video src="${esc(m.url)}" controls autoplay playsinline></video>` : `<img src="${esc(m.url)}" alt="">`) +
          (p.media.length > 1 ? `<button class="ax-nav prev" data-pm="prev" aria-label="Previous"${slide ? '' : ' hidden'}><i class="fa-solid fa-chevron-left"></i></button><button class="ax-nav next" data-pm="next" aria-label="Next"${slide < p.media.length - 1 ? '' : ' hidden'}><i class="fa-solid fa-chevron-right"></i></button><div class="ax-dots">${p.media.map((_, i) => `<i class="${i === slide ? 'on' : ''}"></i>`).join('')}</div>` : '') +
          '<div class="ax-heart"><i class="fa-solid fa-heart"></i></div>';
      } else if (p.shared && !p.shared.unavailable && p.shared.media?.[0]) {
        const m = p.shared.media[0];
        mediaBox.innerHTML = isVideo(m) ? `<video src="${esc(m.url)}" controls playsinline></video>` : `<img src="${esc(m.url)}" alt="">`;
      } else {
        mediaBox.innerHTML = `<div class="ax-pm-text${(p.caption || '').length < 160 ? ' lg' : ''}">${rich(p.caption || (p.shared ? (p.shared.caption || 'Shared a post') : ''))}</div><div class="ax-heart"><i class="fa-solid fa-heart"></i></div>`;
      }
    };
    let replyTo = null;
    const paintSide = async (keepScroll) => {
      const comments = await rpc('post_comments_list', { p_post: id }).catch(() => []);
      const prof = p.author_id === ME().id ? null : await rpc('profile_view', { p_username: p.author.username }).catch(() => null);
      const following = prof?.relation?.following;
      const top = side.querySelector('.ax-pm-scroll')?.scrollTop || 0;
      const date = new Date(p.created_at).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' });
      side.innerHTML = `<header class="ax-pm-head"><a href="#/u/${esc(p.author.username)}" data-close>${av(p.author, 36)}</a><a href="#/u/${esc(p.author.username)}" data-close><b>${esc(p.author.username)}</b></a>
          ${prof && !following ? `<span class="ax-dot">•</span><button class="ax-pm-follow" data-pm="follow">${prof.is_private ? 'Request' : 'Follow'}</button>` : prof && following === 'pending' ? '<span class="ax-dot">•</span><span class="faint">Requested</span>' : ''}
          <span class="grow"></span><button class="icon-btn" data-pm="more" aria-label="More"><i class="fa-solid fa-ellipsis"></i></button></header>
        <div class="ax-pm-scroll">
          ${p.caption && (p.media?.length || p.shared) ? `<div class="ax-c">${av(p.author, 32)}<div class="ax-c-body"><div><a href="#/u/${esc(p.author.username)}" data-close><b>${esc(p.author.username)}</b></a> ${rich(p.caption)}</div><small>${ago(p.created_at)}${p.edited_at ? ' · edited' : ''}${p.location ? ' · ' + esc(p.location) : ''}</small></div></div>` : ''}
          ${p.shared && !p.shared.unavailable ? `<a class="ax-shared" href="#/p/${esc(p.shared.id)}"><div class="ax-shared-head">${av(p.shared.author, 22)}<b>${esc(nameOf(p.shared.author))}</b><span>${ago(p.shared.created_at)}</span></div>${p.shared.caption ? `<div class="ax-cap">${rich(p.shared.caption)}</div>` : ''}</a>` : ''}
          ${comments.map(commentHtml).join('') || (p.comments_off ? '' : '<div class="ax-pm-empty"><b>No comments yet.</b><small>Start the conversation.</small></div>')}
        </div>
        <div class="ax-pm-acts">
          <button class="ax-act${p.liked ? ' on' : ''}" data-pm="like" aria-label="Like"><i class="fa-${p.liked ? 'solid' : 'regular'} fa-heart"></i></button>
          <button class="ax-act" data-pm="comment" aria-label="Comment"><i class="fa-regular fa-comment"></i></button>
          <button class="ax-act" data-pm="share" aria-label="Share to your profile"><i class="fa-solid fa-retweet"></i></button>
          <button class="ax-act" data-pm="send" aria-label="Send to friends"><i class="fa-regular fa-paper-plane"></i></button>
          <span class="grow"></span>
          <button class="ax-act${p.saved ? ' on' : ''}" data-pm="save" aria-label="Save"><i class="fa-${p.saved ? 'solid' : 'regular'} fa-bookmark"></i></button>
        </div>
        <div class="ax-pm-meta">${p.likes == null ? '<span class="faint">Likes are hidden</span>' : `<b>${n(p.likes)} like${p.likes === 1 ? '' : 's'}</b>`}<small>${esc(date)}</small></div>
        ${p.comments_off && p.author_id !== ME().id ? '<div class="ax-off faint">Comments are turned off.</div>' : `<form class="ax-pm-cin"><i class="fa-regular fa-face-smile"></i><input maxlength="2200" placeholder="${replyTo ? 'Reply…' : 'Add a comment…'}" autocomplete="off"><button disabled>Post</button></form>`}`;
      if (keepScroll) side.querySelector('.ax-pm-scroll').scrollTop = top;
      const f = side.querySelector('.ax-pm-cin');
      if (f) {
        const i = f.querySelector('input'), btn = f.querySelector('button');
        i.oninput = () => { btn.disabled = !i.value.trim(); };
        f.onsubmit = async (e) => {
          e.preventDefault(); const text = i.value.trim(); if (!text) return;
          btn.disabled = true;
          const { error } = await db().from('post_comments').insert({ post_id: id, content: text, reply_to_id: replyTo });
          if (error) { NX.fail(error); btn.disabled = false; return; }
          replyTo = null; p = (await rpc('get_post', { p_post: id }).catch(() => null)) || p;
          await paintSide(); const sc = side.querySelector('.ax-pm-scroll'); sc.scrollTop = sc.scrollHeight;
        };
      }
    };
    const refresh = async () => { p = (await rpc('get_post', { p_post: id }).catch(() => null)) || p; await paintSide(true); };
    const like = async (burst) => {
      if (burst) { const h = mediaBox.querySelector('.ax-heart'); h?.classList.remove('pop'); void h?.offsetWidth; h?.classList.add('pop'); if (p.liked) return; }
      try { await rpc('toggle_like', { p_post: id }); } catch (e) { NX.fail(e); }
      refresh();
    };
    const close = () => { ov.remove(); document.removeEventListener('keydown', keys); };
    const keys = (e) => {
      if (e.target.closest?.('input, textarea') && e.key !== 'Escape') return;
      if (e.key === 'Escape' && !NX.topModal()) close();
      if (e.key === 'ArrowRight' && p.media?.length > slide + 1) { slide++; paintMedia(); }
      if (e.key === 'ArrowLeft' && slide > 0) { slide--; paintMedia(); }
    };
    document.addEventListener('keydown', keys);
    ov.addEventListener('dblclick', (e) => { if (e.target.closest('.ax-pm-media')) like(true); });
    ov.addEventListener('click', async (e) => {
      if (e.target === ov || e.target.closest('.ax-pm-x')) return close();
      if (e.target.closest('[data-close]') || e.target.closest('a[href^="#/"]')) { close(); return; }
      const b = e.target.closest('[data-pm], [data-act]'); if (!b) return;
      const a = b.dataset.pm || b.dataset.act;
      if (a === 'prev' || a === 'next') { slide += a === 'next' ? 1 : -1; return paintMedia(); }
      if (a === 'like') return like();
      if (a === 'save') { try { await rpc('toggle_save', { p_post: id }); } catch (err) { NX.fail(err); } return refresh(); }
      if (a === 'comment') return side.querySelector('.ax-pm-cin input')?.focus();
      if (a === 'share') return share(id);
      if (a === 'send') return sendToFriends(id);
      if (a === 'follow') { try { const st = await rpc('follow_user', { p_user: p.author_id }); NX.toast(st === 'pending' ? 'Follow request sent' : `Following @${p.author.username}`); } catch (err) { NX.fail(err); } return paintSide(true); }
      if (a === 'creply') { const cm = b.closest('[data-comment]'); replyTo = cm.dataset.comment; const i = side.querySelector('.ax-pm-cin input'); if (i) { i.value = '@' + cm.querySelector('b').textContent + ' '; i.focus(); i.dispatchEvent(new Event('input')); } return; }
      if (a === 'clike') { try { await rpc('toggle_comment_like', { p_comment: b.closest('[data-comment]').dataset.comment }); } catch (err) { NX.fail(err); } return paintSide(true); }
      if (a === 'cdel') { if (!(await NX.confirm({ title: 'Delete comment?', danger: true }))) return; await db().from('post_comments').delete().eq('id', b.closest('[data-comment]').dataset.comment); return refresh(); }
      if (a === 'more') {
        const mine = p.author_id === ME().id;
        NX.menu(b, [
          { label: 'Go to post', icon: 'fa-arrow-up-right-from-square', onClick: () => { close(); NX.go('p/' + id); } },
          { label: 'Copy link', icon: 'fa-link', onClick: () => NX.copy(location.origin + location.pathname + '#/p/' + id) },
          { label: 'Send to friends', icon: 'fa-paper-plane', onClick: () => sendToFriends(id) },
          { label: 'Edit caption', icon: 'fa-pen', hidden: !mine, onClick: async () => { const v = await NX.prompt({ title: 'Edit caption', value: p.caption || '', multiline: true, max: 2200, allowEmpty: true }); if (v === null) return; await db().from('posts').update({ caption: v || null, edited_at: new Date().toISOString() }).eq('id', id); refresh(); } },
          { label: 'Unfollow @' + p.author.username, icon: 'fa-user-minus', hidden: mine, onClick: async () => { await rpc('unfollow_user', { p_user: p.author_id }).catch(NX.fail); paintSide(true); } },
          { sep: true, hidden: !mine },
          { label: 'Delete post', icon: 'fa-trash', danger: true, hidden: !mine, onClick: async () => { if (!(await NX.confirm({ title: 'Delete this post?', danger: true }))) return; await db().from('posts').delete().eq('id', id); close(); NX.toast('Deleted'); if (page) render(location.hash.replace(/^#\/?/, '').split('/')); } },
        ]);
      }
    });
    paintMedia();
    await paintSide();
  }
  ax.openPost = openPost;
  // Clicking a post (grid tile, its time, "View all comments") opens the post window.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#/p/"]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || a.closest('.ax-pm-ov')) return;
    e.preventDefault();
    openPost(a.getAttribute('href').slice(4));
  });

  /* ================= Home: For you + messages, snaps and servers ================= */
  let homeTab = NX.ls.get('ax_home_tab', 'foryou');
  ax.mountHome = (host) => {
    if (!host) return;
    main = host.closest('#main') || main;
    host.innerHTML = `<div class="ax-home">
      <div class="ax-home-feed">
        <div class="ax-tray-host"></div>
        <button class="ax-composer" data-compose>${av(ME(), 40)}<span>What’s on your mind, ${esc(nameOf(ME()).split(' ')[0])}?</span><i class="fa-solid fa-images"></i><i class="fa-solid fa-camera" data-hcam title="Blinks"></i></button>
        <div class="ax-hometabs" role="tablist">
          <button data-ht="foryou"${homeTab === 'foryou' ? ' class="on"' : ''}><i class="fa-solid fa-fire"></i> For you</button>
          <button data-ht="following"${homeTab === 'following' ? ' class="on"' : ''}><i class="fa-solid fa-user-group"></i> Following</button>
          <button data-ht="explore"${homeTab === 'explore' ? ' class="on"' : ''}><i class="fa-solid fa-compass"></i> Explore</button>
        </div>
        <div class="ax-list"></div><div class="ax-end"></div>
      </div>
      <aside class="ax-home-side">
        <section class="ax-hcard" data-hc="dms"><header><h3><i class="fa-solid fa-paper-plane"></i> Messages</h3><span class="grow"></span><button class="icon-btn" data-h="newdm" title="New chat or group chat"><i class="fa-solid fa-pen-to-square"></i></button></header><div class="ax-hbody"></div></section>
        <section class="ax-hcard" data-hc="snaps"><header><h3><i class="fa-solid fa-ghost"></i> Blinks</h3><span class="grow"></span><button class="icon-btn" data-h="cam" title="Open the camera"><i class="fa-solid fa-camera"></i></button></header><div class="ax-hbody"></div></section>
        <section class="ax-hcard" data-hc="servers"><header><h3><i class="fa-solid fa-server"></i> Servers</h3><span class="grow"></span><button class="icon-btn" data-h="addsrv" title="Create or join a server"><i class="fa-solid fa-plus"></i></button></header><div class="ax-hbody"></div></section>
        <section class="ax-hcard" data-hc="people"><header><h3><i class="fa-solid fa-user-plus"></i> People to follow</h3></header><div class="ax-hbody"></div></section>
      </aside></div>`;
    storyTray(host.querySelector('.ax-tray-host'));
    const list = host.querySelector('.ax-list');
    wirePosts(list, { reload: () => loadTab() });
    const loadTab = () => {
      list.innerHTML = '';
      const old = host.querySelector('.ax-end'), end = old.cloneNode(); old.replaceWith(end);
      const empty = `<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-seedling"></i></div><h3>Nothing here yet</h3><p>Follow people and share your first post — it all shows up here.</p></div>`;
      if (homeTab === 'following') return pager(list, end, 'feed', {}, empty);
      if (homeTab === 'explore') return pager(list, end, 'explore', {}, empty);
      return offsetPager(list, end, 'for_you', empty);
    };
    host.querySelector('.ax-hometabs').onclick = (e) => {
      const b = e.target.closest('[data-ht]'); if (!b) return;
      homeTab = b.dataset.ht; NX.ls.set('ax_home_tab', homeTab);
      host.querySelectorAll('[data-ht]').forEach((x) => x.classList.toggle('on', x === b));
      loadTab();
    };
    host.querySelector('[data-compose]').onclick = (e) => { if (e.target.closest('[data-hcam]')) return NX.go('blinks'); composer({ onDone: () => loadTab() }); };
    host.querySelector('.ax-home-side').onclick = async (e) => {
      const h = e.target.closest('[data-h]')?.dataset.h;
      if (h === 'newdm') return NX.newDmDialog?.();
      if (h === 'cam') return NX.go('blinks');
      if (h === 'addsrv') return document.querySelector('#rail [data-add]')?.click();
      const go = e.target.closest('[data-go]'); if (go) { e.preventDefault(); return NX.go(go.dataset.go); }
      const sn = e.target.closest('[data-snapto]'); if (sn) { if (sn.dataset.open) return openSnap(sn.dataset.open); ax.snapTo = sn.dataset.snapto; return NX.go('blinks'); }
    };
    loadTab();
    paintHomeSide(host);
    const offs = [NX.on('dms', () => paintHomeSide(host)), NX.on('servers', () => paintHomeSide(host)), NX.on('ax-snaps', () => paintHomeSide(host))];
    const watch = setInterval(() => { if (!host.isConnected) { offs.forEach((f) => f()); clearInterval(watch); } }, 2000);
  };
  async function offsetPager(list, end, fn, empty) {
    let off = 0, done = false, busy = false, first = true;
    const more = async () => {
      if (busy || done || !list.isConnected) return; busy = true;
      end.innerHTML = '<div class="ax-spin"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
      try {
        const rows = await rpc(fn, { p_offset: off, p_limit: 12 });
        if (first && !rows.length) list.innerHTML = empty;
        first = false; off += rows.length;
        rows.forEach((p) => { if (!list.querySelector(`[data-post="${p.id}"]`)) list.insertAdjacentHTML('beforeend', postCard(p)); });
        if (rows.length < 12) done = true;
      } catch (e) { list.insertAdjacentHTML('beforeend', `<p class="err">${esc(e.message)}</p>`); done = true; }
      end.innerHTML = done && list.children.length > 2 ? '<p class="faint ax-allcaught"><i class="fa-solid fa-check"></i> You’re all caught up</p>' : '';
      busy = false;
    };
    const io = new IntersectionObserver((es) => { if (es[0].isIntersecting) more(); }, { rootMargin: '700px' });
    io.observe(end);
    await more();
  }
  async function paintHomeSide(host) {
    if (!host?.isConnected) return;
    const card = (k) => host.querySelector(`[data-hc="${k}"] .ax-hbody`);
    // messages: chats and group chats, newest first
    const dms = (NX.data.ready ? NX.data.visibleDms() : []).slice(0, 7);
    card('dms').innerHTML = dms.length ? dms.map((c) => {
      const o = c.people[0], unread = c.unread > 0;
      const title = NX.data.dmTitle ? NX.data.dmTitle(c) : nameOf(o);
      const last = c.last ? (c.last.author_id === ME().id ? 'You: ' : '') + (c.last.content || 'Sent a file') : (c.is_group ? `${c.people.length + 1} members` : 'Say hi 👋');
      return `<a class="ax-hrow${unread ? ' unread' : ''}" href="#/dm/${esc(c.id)}" data-go="dm/${esc(c.id)}">${c.is_group ? '<span class="av ax-gav"><i class="fa-solid fa-user-group"></i></span>' : av(o, 38)}<span><b>${esc(title)}</b><small>${esc(String(last).slice(0, 60))}</small></span>${unread ? `<em>${c.unread > 99 ? '99+' : c.unread}</em>` : ''}</a>`;
    }).join('') + '<a class="ax-hmore" href="#/home/online" data-go="home/online">Friends & all messages</a>'
      : '<p class="faint">No chats yet. Start one with <i class="fa-solid fa-pen-to-square"></i> — pick one friend, or several for a group chat.</p>';
    // snaps: friends to snap, with streaks; new blinks open straight away
    const [inbox, friends] = await Promise.all([rpc('snap_inbox').catch(() => []), friendsList().catch(() => [])]);
    if (!host.isConnected) return;
    const by = new Map(inbox.map((x) => [x.id, x]));
    const people = [...inbox.map((x) => x), ...friends.filter((f) => !by.has(f.id))].slice(0, 12);
    card('snaps').innerHTML = people.length ? `<div class="ax-snapstrip">${people.map((f) => {
      const x = by.get(f.id), nNew = x?.unopened?.length || 0;
      return `<button class="ax-snapf${nNew ? ' new' : ''}" data-snapto="${esc(f.id)}"${nNew ? ` data-open="${esc(x.unopened[0].id)}"` : ''} title="${nNew ? 'Open blink from ' : 'Blink '}${esc(nameOf(f))}">${av(f, 46)}<small>${esc(f.username)}</small>${x?.streak ? `<em>🔥${x.streak}</em>` : ''}</button>`;
    }).join('')}</div>` : '<p class="faint">Blinks go to friends. Follow people — when they follow back you’re friends.</p>';
    // servers, Discord-style
    const servers = NX.data.ready ? NX.data.servers : [];
    card('servers').innerHTML = servers.length ? `<div class="ax-srvs">${servers.slice(0, 12).map((sv) => `<a class="ax-srv${sv.unread ? ' unread' : ''}" href="#/s/${esc(sv.id)}" data-go="s/${esc(sv.id)}" title="${esc(sv.name)}">${sv.icon_url ? `<img src="${esc(sv.icon_url)}" alt="">` : `<span>${esc(String(sv.name).split(/\s+/).map((w) => [...w][0] || '').join('').slice(0, 3).toUpperCase())}</span>`}</a>`).join('')}</div>`
      : '<p class="faint">Servers are group spaces with channels, voice and video. Create one or join with an invite.</p>';
    const sugg = await rpc('suggested_people', { p_limit: 5 }).catch(() => []);
    if (host.isConnected) card('people').innerHTML = sugg.length ? `<div class="ax-people">${sugg.map((x) => personRow(x)).join('')}</div>` : '<p class="faint">You’re following everyone here.</p>';
  }

  const SOCIAL = ['feed', 'explore', 'saved', 'u', 'p', 'notifications', 'requests', 'snaps', 'blinks'];
  ax.isSocial = (r) => SOCIAL.includes(r);
  ax.renderMain = (m, parts) => {
    if (main !== m || !onRoute.length) { onRoute.forEach((f) => f?.()); onRoute = [NX.on('ax-snaps', () => page === 'snaps' && paintSnapSide())]; }
    main = m; render(parts);
  };
  ax.leaveMain = () => { stopCam?.(); stopCam = null; onRoute.forEach((f) => f?.()); onRoute = []; page = null; };
  ax.embedProfile = (el) => profilePage(ME().username, el);
  ax.compose = () => composer({ onDone: () => { if (page === 'feed') render(['feed']); else NX.go('feed'); } });


  /* ================= Snaps ================= */
  let snapSide, snapMain, cam = null, snapOff = [], snapTab = 'chats';
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-st]'); if (!b || !snapSide?.contains(b)) return; snapTab = b.dataset.st; paintSnapSide(); });
  async function snapHistory(f) {
    const rows = await rpc('snap_history', { p_other: f.id }).catch(() => []);
    const m = NX.modal({ title: `Blinks with ${nameOf(f)}`, sub: f.streak ? `🔥 ${f.streak}-day blink streak` : '', body: `<div class="ax-hist">${rows.map((r) => `<div class="ax-hist-row${r.can_open ? ' new' : ''}"><i class="fa-solid ${r.dir === 'sent' ? 'fa-paper-plane' : 'fa-inbox'}"></i><span><b>${r.dir === 'sent' ? 'You sent' : 'You got'} a ${r.kind}</b><small>${new Date(r.created_at).toLocaleString()}${r.opened_at ? ' · opened ' + ago(r.opened_at) : r.dir === 'sent' ? ' · not opened yet' : ''}${r.screenshot ? ' · 📸 screenshot' : ''}</small></span>${r.can_open ? `<button class="btn btn-primary btn-sm" data-open="${esc(r.id)}">Open</button>` : ''}</div>`).join('') || '<p class="faint">No blinks yet.</p>'}</div>`,
      foot: [{ left: `<a class="btn btn-quiet btn-sm" href="#/u/${esc(f.username)}">View profile</a>` }, { label: 'Close', value: null }] });
    m.body.addEventListener('click', (e) => { const b = e.target.closest('[data-open]'); if (b) { m.close(); openSnap(b.dataset.open); } });
    m.el.addEventListener('click', (e) => { if (e.target.closest('a[href^="#/u/"]')) m.close(); });
  }
  async function paintMemories() {
    const { data } = await db().from('memories').select('*').order('created_at', { ascending: false }).limit(200);
    const list = data || [];
    snapSide.innerHTML = `<div class="ax-snapcol">
      <div class="ax-seg2"><button data-st="chats">Blinks</button><button class="on" data-st="memories">Memories</button></div>
      <p class="faint ax-explain">Blinks you save stay here, just for you. Save one from the camera with <i class="fa-solid fa-download"></i>.</p>
      <div class="ax-mem">${list.map((m) => `<button class="ax-mem-t" data-mem="${esc(m.id)}">${/^video\//.test(m.mime_type) ? `<video src="${esc(m.url)}" muted preload="metadata"></video><i class="fa-solid fa-play"></i>` : `<img src="${esc(m.url)}" alt="" loading="lazy">`}</button>`).join('') || '<p class="faint">No memories yet.</p>'}</div></div>`;
    snapSide.querySelector('.ax-mem').onclick = (e) => { const b = e.target.closest('[data-mem]'); if (b) viewMemory(list.find((x) => x.id === b.dataset.mem)); };
  }
  async function viewMemory(mem) {
    const isV = /^video\//.test(mem.mime_type);
    const m = NX.modal({ title: 'Memory', sub: new Date(mem.created_at).toLocaleString(), wide: true,
      body: `<div class="ax-memview">${isV ? `<video src="${esc(mem.url)}" controls autoplay playsinline></video>` : `<img src="${esc(mem.url)}" alt="">`}${mem.caption ? `<p>${esc(mem.caption)}</p>` : ''}</div>`,
      foot: [{ left: '<button class="btn btn-danger btn-sm" data-del>Delete</button>' }, { label: 'Add to story', value: 'story' }, { label: 'Send as a blink', cls: 'btn-primary', value: 'snap', primary: true }] });
    m.el.querySelector('[data-del]').onclick = async () => {
      if (!(await NX.confirm({ title: 'Delete this memory?', danger: true }))) return;
      await db().from('memories').delete().eq('id', mem.id);
      await window.CloudGate.deleteFile(mem.key).catch(() => {});
      m.close(); paintMemories();
    };
    const v = await m.result;
    if (!v) return;
    const blob = await fetch(mem.url, { credentials: 'same-origin' }).then((r) => r.blob());
    const file = new File([blob], mem.key.split('/').pop(), { type: mem.mime_type || blob.type });
    if (v === 'story') return addStory(() => {}, file);
    if (v === 'snap') return sendSnapFile(file, mem.caption || '', 10);
  }
  async function sendSnapFile(file, caption, duration) {
    const friends = await friendsList();
    if (!friends.length) { NX.toast('Blinks go to friends — add some first.', { err: true }); return false; }
    const pick = new Set();
    if (ax.snapTo && friends.some((f) => f.id === ax.snapTo)) pick.add(ax.snapTo);
    const body = NX.h(`<div class="ax-pick">${friends.map((f) => `<label class="ax-person"><input type="checkbox" value="${esc(f.id)}"${pick.has(f.id) ? ' checked' : ''}>${av(f, 36)}<span><b>${esc(nameOf(f))}</b><small>@${esc(f.username)}</small></span></label>`).join('')}</div>`);
    body.onchange = (ev) => { ev.target.checked ? pick.add(ev.target.value) : pick.delete(ev.target.value); };
    const ok = await NX.modal({ title: 'Send to…', body, foot: [{ label: 'Cancel', value: null }, { label: 'Send', cls: 'btn-primary', primary: true, value: true }] }).result;
    if (!ok || !pick.size) return false;
    ax.snapTo = null;
    try {
      NX.toast('Sending…', { icon: 'fa-paper-plane' });
      const up = await upload(file, 'snap');
      const nSent = await rpc('send_snap', { p_to: [...pick], p_url: up.url, p_key: up.key, p_mime: up.mime_type, p_caption: caption || null, p_duration: duration });
      NX.toast(`Sent to ${nSent} friend${nSent === 1 ? '' : 's'}`, { icon: 'fa-ghost' });
      if (snapSide?.isConnected) paintSnapSide();
      return true;
    } catch (err) { NX.fail(err); return false; }
  }
  async function paintSnapSide() {
    const list = await rpc('snap_inbox').catch(() => []);
    const fr = (NX.data.friends?.() || []);
    if (!snapSide?.isConnected) return;
    if (snapTab === 'memories') return paintMemories();
    snapSide.innerHTML = `<div class="ax-snapcol">
      <div class="ax-seg2"><button class="on" data-st="chats">Blinks</button><button data-st="memories">Memories</button></div>
      <p class="faint ax-explain">Blinks go to friends and disappear after they’re opened. 🔥 = days in a row you’ve both blinked.</p>
      <div class="ax-snaplist">${list.length ? list.map((s) => {
        const unopened = s.unopened?.length || 0;
        const st = unopened ? `<b class="ax-snap-new">■ New ${s.last_kind === 'video' ? 'video' : 'blink'}${unopened > 1 ? 's (' + unopened + ')' : ''}</b>` : s.last_dir === 'sent' ? (s.last_opened ? '▷ Opened' : '► Delivered') : '□ Received';
        return `<button class="ax-snaprow${unopened ? ' new' : ''}" data-snap="${esc(s.id)}">${av(s, 40)}<span><b>${esc(nameOf(s))}</b><small>${st} · ${ago(s.last_at)}${s.screenshot ? ' · 📸' : ''}</small></span>${s.streak ? `<em>🔥${s.streak}</em>` : ''}</button>`;
      }).join('') : '<p class="faint">No blinks yet. Take one!</p>'}</div></div>`;
    snapSide.querySelector('.ax-snaplist').onclick = async (e) => {
      const b = e.target.closest('[data-snap]'); if (!b) return;
      const s = list.find((x) => x.id === b.dataset.snap);
      if (s.unopened?.length) openSnap(s.unopened[0].id); else snapHistory(s);
    };
  }
  async function openSnap(id) {
    let s;
    try { s = await rpc('open_snap', { p_snap: id }); } catch (e) { return NX.fail(e); }
    const ov = NX.h(`<div class="ax-snapview"><div class="ax-snapview-card">
      <div class="ax-sv-head">${av(s.sender, 32)}<b>${esc(s.sender.username)}</b><span class="grow"></span><span class="ax-count">${s.duration_s}</span></div>
      <div class="ax-sv-media">${/^video\//.test(s.mime_type) ? `<video src="${esc(s.url)}" autoplay playsinline></video>` : `<img src="${esc(s.url)}" alt="">`}</div>
      ${s.caption ? `<div class="ax-snap-cap">${esc(s.caption)}</div>` : ''}</div></div>`);
    document.body.appendChild(ov);
    let left = s.duration_s;
    const tick = setInterval(() => { left--; ov.querySelector('.ax-count').textContent = Math.max(0, left); if (left <= 0) end(); }, 1000);
    const end = () => { clearInterval(tick); ov.remove(); refreshCounts(); paintSnapSide(); };
    ov.onclick = end;
  }
  async function camera(host) {
    host.innerHTML = `<div class="ax-cam">
      <video class="ax-cam-live" autoplay playsinline muted></video>
      <div class="ax-cam-shot hidden"></div>
      <div class="ax-cam-msg hidden"><i class="fa-solid fa-camera"></i><p>Allow the camera to take blinks, or pick a photo or video.</p><button class="btn btn-primary btn-sm" data-c="file"><i class="fa-solid fa-image"></i> Choose a file</button></div>
      <div class="ax-cam-bar live">
        <button class="icon-btn" data-c="file" title="Choose a photo or video"><i class="fa-solid fa-image"></i></button>
        <button class="ax-shutter" data-c="shoot" title="Click: photo · Hold: video"><span></span></button>
        <button class="icon-btn" data-c="flip" title="Switch camera"><i class="fa-solid fa-camera-rotate"></i></button>
      </div>
      <div class="ax-cam-bar edit hidden">
        <input class="input ax-cam-cap" maxlength="250" placeholder="Add a caption…">
        <select class="input ax-cam-t" title="How long it shows"><option value="3">3s</option><option value="5">5s</option><option value="10" selected>10s</option><option value="30">30s</option></select>
        <button class="btn btn-quiet btn-sm" data-c="retake" title="Retake"><i class="fa-solid fa-rotate-left"></i></button>
        <button class="btn btn-quiet btn-sm" data-c="save" title="Save to Memories"><i class="fa-solid fa-download"></i></button>
        <button class="btn btn-quiet btn-sm" data-c="story"><i class="fa-solid fa-circle-plus"></i> Story</button>
        <button class="btn btn-primary btn-sm" data-c="send">Send to <i class="fa-solid fa-paper-plane"></i></button>
      </div>
      <p class="ax-cam-hint faint">Click for a photo · hold for a video (up to 15 s)</p></div>`;
    const live = host.querySelector('.ax-cam-live'), shot = host.querySelector('.ax-cam-shot');
    let facing = 'user', blob = null, rec = null, holdT = null, recording = false;
    const stop = () => { cam?.getTracks().forEach((t) => t.stop()); cam = null; };
    const start = async () => {
      stop();
      try { cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1080 }, height: { ideal: 1920 } }, audio: true }); live.srcObject = cam; host.querySelector('.ax-cam-msg').classList.add('hidden'); }
      catch { host.querySelector('.ax-cam-msg').classList.remove('hidden'); }
    };
    const showShot = (b) => {
      blob = b;
      const u = URL.createObjectURL(b);
      shot.innerHTML = b.type.startsWith('video/') ? `<video src="${u}" autoplay loop playsinline></video>` : `<img src="${u}" alt="">`;
      shot.classList.remove('hidden'); live.classList.add('hidden');
      host.querySelector('.live').classList.add('hidden'); host.querySelector('.edit').classList.remove('hidden');
    };
    const retake = () => { blob = null; shot.classList.add('hidden'); shot.innerHTML = ''; live.classList.remove('hidden'); host.querySelector('.live').classList.remove('hidden'); host.querySelector('.edit').classList.add('hidden'); };
    const photo = () => {
      if (!cam) return;
      const c = document.createElement('canvas'); c.width = live.videoWidth; c.height = live.videoHeight;
      const g = c.getContext('2d'); if (facing === 'user') { g.translate(c.width, 0); g.scale(-1, 1); } g.drawImage(live, 0, 0);
      c.toBlob((b) => b && showShot(new File([b], 'snap.webp', { type: 'image/webp' })), 'image/webp', 0.9);
    };
    const shutter = host.querySelector('[data-c="shoot"]');
    shutter.addEventListener('pointerdown', () => {
      if (!cam) return;
      holdT = setTimeout(() => {
        const type = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus') ? 'video/webm;codecs=vp9,opus' : MediaRecorder.isTypeSupported('video/mp4') ? 'video/mp4' : 'video/webm';
        const chunks = []; rec = new MediaRecorder(cam, { mimeType: type }); recording = true;
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        rec.onstop = () => { recording = false; shutter.classList.remove('rec'); const t = type.split(';')[0]; showShot(new File([new Blob(chunks, { type: t })], 'snap.' + (t === 'video/mp4' ? 'mp4' : 'webm'), { type: t })); };
        rec.start(); shutter.classList.add('rec');
        setTimeout(() => rec?.state === 'recording' && rec.stop(), 15000);
      }, 350);
    });
    const release = () => { clearTimeout(holdT); if (recording) rec.stop(); else if (holdT && !blob) { holdT = null; photo(); } holdT = null; };
    shutter.addEventListener('pointerup', release);
    shutter.addEventListener('pointerleave', () => { clearTimeout(holdT); if (recording) rec.stop(); holdT = null; });
    host.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-c]'); if (!b) return;
      const c = b.dataset.c;
      if (c === 'flip') { facing = facing === 'user' ? 'environment' : 'user'; start(); }
      if (c === 'file') { const [f] = await pickFiles('image/*,video/*'); if (f) showShot(f); }
      if (c === 'retake') retake();
      if (c === 'story') { await addStory(() => {}, blob); retake(); }
      if (c === 'save') {
        try {
          const up = await upload(blob, 'memory');
          const { error } = await db().from('memories').insert({ url: up.url, key: up.key, mime_type: up.mime_type, caption: host.querySelector('.ax-cam-cap').value.trim() || null });
          if (error) throw new Error(error.message);
          NX.toast('Saved to Memories', { icon: 'fa-download' });
          if (snapTab === 'memories' && snapSide?.isConnected) paintMemories();
        } catch (err) { NX.fail(err); }
      }
      if (c === 'send') {
        if (await sendSnapFile(blob, host.querySelector('.ax-cam-cap').value.trim(), +host.querySelector('.ax-cam-t').value)) retake();
      }
    });
    start();
    return stop;
  }
  async function friendsList() {
    const { data } = await db().from('friendships').select('*').or(`user_id.eq.${ME().id},friend_id.eq.${ME().id}`).eq('status', 'accepted');
    const ids = (data || []).map((f) => (f.user_id === ME().id ? f.friend_id : f.user_id));
    if (!ids.length) return [];
    return (await db().from('profiles').select('id,username,display_name,avatar_url,accent_color').in('id', ids)).data || [];
  }
  let stopCam = null;
  async function snapsPage() {
    main.innerHTML = pageHead('Blinks', 'fa-ghost') + '<div class="ax-scroll ax-snapsplit"><div class="ax-cam-host"></div><aside class="ax-snapside"></aside></div>';
    snapSide = main.querySelector('.ax-snapside');
    paintSnapSide();
    const host = main.querySelector('.ax-cam-host');
    const stop = await camera(host);
    if (!host.isConnected) { stop?.(); return; }
    stopCam = stop;
  }
  ax.snapsPage = snapsPage;

})();
