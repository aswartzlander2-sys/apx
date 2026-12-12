/* Antiplex social: Feed, Explore, Saved, profiles (public / private), posts with likes, comments,
   saves and shares, 24-hour stories, notifications and requests — plus Snaps (camera, disappearing
   snaps, streaks) and the Workspace tab (browser, terminal, files). Following is one-way (private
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
        if (k === 'snap') NX.toast('New snap', { icon: 'fa-ghost' });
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
        <button class="ax-act" data-act="share" aria-label="Share"><i class="fa-solid fa-retweet"></i></button>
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
      if (act === 'comment') { const inp = c.querySelector('.ax-cinput'); if (inp) inp.focus(); else NX.go('p/' + id); return; }
      if (act === 'share') return share(id);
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
    try { await rpc('create_post', { p_caption: v, p_visibility: 'public', p_media: [], p_shared: id }); NX.toast('Shared to your profile', { icon: 'fa-retweet' }); } catch (e) { NX.fail(e); }
  }

  /* ---------------- composer ---------------- */
  async function composer({ onDone } = {}) {
    const files = [];
    const body = NX.h(`<div class="ax-compose">
      <div class="ax-compose-who">${av(ME(), 40)}<div><b>${esc(nameOf(ME()))}</b>
        <select class="input ax-vis"><option value="public">🌎 Everyone</option><option value="followers">👥 Followers</option><option value="friends">🤝 Friends</option><option value="only_me">🔒 Only me</option></select></div></div>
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
    if (ME().is_private) body.querySelector('.ax-vis').insertAdjacentHTML('afterend', '<small class="faint" style="display:block;margin-top:4px">Your account is private: “Everyone” means your approved followers.</small>');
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
      <button class="ax-story me" data-story-add>${av(ME(), 60)}<span class="ax-plus"><i class="fa-solid fa-plus"></i></span><small>Your story</small></button>
      ${mine ? `<button class="ax-story${mine.unseen ? ' new' : ''}" data-story="${esc(mine.id)}">${av(mine, 60)}<small>You</small></button>` : ''}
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
  let side, main, page = null, onRoute = [];
  function paintSide(active) {
    const items = [
      ['feed', 'fa-house', 'Feed'], ['explore', 'fa-compass', 'Explore'], ['notifications', 'fa-heart', 'Notifications', ax.unread],
      ['requests', 'fa-user-clock', 'Requests', ax.requests], ['saved', 'fa-bookmark', 'Saved'], ['u/' + ME().username, 'fa-circle-user', 'Profile'],
    ];
    side.innerHTML = `<div class="side-head ax-side-head"><b>Social</b></div>
      <div class="ax-side">
        <form class="ax-search"><i class="fa-solid fa-magnifying-glass"></i><input placeholder="Search people" maxlength="40"></form>
        <nav class="ax-nav-list">${items.map(([r, ic, label, badge]) => `<a class="ax-navi${active === r.split('/')[0] || (r.startsWith('u/') && active === 'me') ? ' on' : ''}" href="#/${esc(r)}"><i class="fa-solid ${ic}"></i><span>${label}</span>${badge ? `<em>${badge > 99 ? '99+' : badge}</em>` : ''}</a>`).join('')}</nav>
        <button class="btn btn-primary ax-newpost" data-new><i class="fa-solid fa-plus"></i> New post</button>
        <button class="btn btn-quiet ax-newpost" data-newstory><i class="fa-solid fa-circle-plus"></i> Add to story</button>
      </div>`;
    side.querySelector('.ax-search').onsubmit = (e) => { e.preventDefault(); const q = e.target.querySelector('input').value.trim(); if (q) NX.go('explore/' + encodeURIComponent(q)); };
    side.querySelector('[data-new]').onclick = () => composer({ onDone: () => { if (page === 'feed') render(['feed']); else NX.go('feed'); } });
    side.querySelector('[data-newstory]').onclick = () => addStory(() => { if (page === 'feed') render(['feed']); });
  }

  function pageHead(title, icon, extra = '') {
    return `<div class="chat-head ax-head"><button class="icon-btn mobile-only" data-drawer aria-label="Menu"><i class="fa-solid fa-bars"></i></button><i class="fa-solid ${icon} faint"></i><b>${esc(title)}</b><span class="grow"></span>${extra}</div>`;
  }

  async function render(parts) {
    const [a, b] = parts;
    page = a === 'u' && b === ME().username ? 'me' : a;
    paintSide(page);
    main.innerHTML = '';
    main.onclick = (e) => { if (e.target.closest('[data-drawer]')) NX.openDrawer(); };
    if (a === 'feed') return feedPage();
    if (a === 'explore') return explorePage(b ? decodeURIComponent(b) : '');
    if (a === 'saved') return gridPage('Saved', 'fa-bookmark', 'saved_feed', {}, 'Posts you save show up here. Only you can see them.');
    if (a === 'notifications') return notesPage();
    if (a === 'requests') return requestsPage();
    if (a === 'u' && b) return profilePage(decodeURIComponent(b));
    if (a === 'p' && b) return postPage(b);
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

  async function profilePage(username) {
    main.innerHTML = pageHead('@' + username, 'fa-circle-user') + '<div class="ax-scroll"><div class="ax-col wide ax-prof-host"><div class="ax-spin"><i class="fa-solid fa-circle-notch fa-spin"></i></div></div></div>';
    const host = main.querySelector('.ax-prof-host');
    let p;
    try { p = await rpc('profile_view', { p_username: username }); } catch (e) { host.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
    if (!p) { host.innerHTML = '<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-user-slash"></i></div><h3>No one has that username</h3></div>'; return; }
    const r = p.relation || {}, me = r.me;
    const followLabel = r.following === 'accepted' ? 'Following' : r.following === 'pending' ? 'Requested' : (r.follows_me === 'accepted' ? 'Follow back' : 'Follow');
    const friendLabel = r.friend === 'friends' ? '<i class="fa-solid fa-user-check"></i> Friends' : r.friend === 'sent' ? 'Friend request sent' : r.friend === 'received' ? 'Accept friend request' : '<i class="fa-solid fa-user-plus"></i> Add friend';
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
              : `<button class="btn btn-sm ${r.following ? 'btn-quiet' : 'btn-primary'}" data-pa="follow">${followLabel}</button>
                 <button class="btn btn-quiet btn-sm" data-pa="friend">${friendLabel}</button>
                 ${r.friend === 'friends' ? '<button class="btn btn-quiet btn-sm" data-pa="msg"><i class="fa-solid fa-comment"></i> Message</button>' : ''}
                 <button class="icon-btn" data-pa="more" aria-label="More"><i class="fa-solid fa-ellipsis"></i></button>`}</div>
        </div></div>
      ${!p.can_view ? `<div class="empty ax-empty"><div class="ico"><i class="fa-solid fa-lock"></i></div><h3>This account is private</h3><p>${r.following === 'pending' ? 'Your follow request is waiting for approval.' : 'Follow this account to see their photos, videos and stories.'}</p></div>`
        : `<div class="ax-tabs"><button class="on" data-tab="user_posts"><i class="fa-solid fa-table-cells"></i> Posts</button>${me ? '<button data-tab="saved_feed"><i class="fa-solid fa-bookmark"></i> Saved</button>' : ''}</div><div class="ax-grid"></div><div class="ax-end"></div>`}
    </div>`;
    const loadTab = (fn) => {
      host.querySelector('.ax-grid').innerHTML = '';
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
        if (act === 'follow') {
          if (r.following === 'accepted' && !(await NX.confirm({ title: `Unfollow @${p.username}?`, body: p.is_private ? 'Their account is private: you’d have to ask again to see their posts.' : '', ok: 'Unfollow' }))) return;
          if (r.following) await rpc('unfollow_user', { p_user: p.id }); else { const s = await rpc('follow_user', { p_user: p.id }); NX.toast(s === 'pending' ? 'Follow request sent' : `Following @${p.username}`); }
        }
        if (act === 'friend') {
          if (r.friend === 'friends') { if (!(await NX.confirm({ title: `Remove @${p.username} as a friend?`, body: 'Following stays as it is. You won’t be able to message or snap each other until you’re friends again.', ok: 'Remove', danger: true }))) return; await rpc('remove_friend', { p_other: p.id }); }
          else if (r.friend === 'sent') await rpc('remove_friend', { p_other: p.id });
          else if (r.friend === 'received') { await rpc('accept_friend_request', { p_from: p.id }); NX.toast('You’re friends now'); }
          else { await rpc('send_friend_request', { p_username: p.username }); NX.toast('Friend request sent'); }
          NX.data.reloadFriends?.();
        }
        if (act === 'msg') { const id = await rpc('open_dm', { p_other: p.id }); await NX.data.loadInbox?.().catch(() => {}); return NX.go('dm/' + id); }
        if (act === 'unblock') { await db().from('blocked_users').delete().eq('user_id', ME().id).eq('blocked_id', p.id); }
        if (act === 'edit') return NX.go('settings/profile');
        if (act === 'story') return addStory(() => profilePage(username));
        if (act === 'privacy') {
          const to = !p.is_private;
          if (!(await NX.confirm({ title: to ? 'Make your account private?' : 'Make your account public?', body: to ? 'Only people you approve will see your posts, stories, followers and following. People who already follow you stay.' : 'Anyone signed in can see your posts. Everyone waiting on a follow request is approved.', ok: to ? 'Go private' : 'Go public' }))) return;
          await rpc('set_account_private', { p_private: to }); ME().is_private = to;
          NX.toast(to ? 'Your account is private' : 'Your account is public');
        }
        if (act === 'more') {
          return NX.menu(b, [
            { label: 'Copy profile link', icon: 'fa-link', onClick: () => NX.copy(location.origin + location.pathname + '#/u/' + p.username) },
            { label: 'Remove as follower', icon: 'fa-user-xmark', hidden: r.follows_me !== 'accepted', onClick: async () => { await rpc('remove_follower', { p_from: p.id }).catch(NX.fail); profilePage(username); } },
            { sep: true },
            { label: `Block @${p.username}`, icon: 'fa-ban', danger: true, onClick: async () => { if (!(await NX.confirm({ title: `Block @${p.username}?`, body: 'They won’t see your posts or stories, can’t message you, and you both stop following each other.', ok: 'Block', danger: true }))) return; const { error } = await db().from('blocked_users').insert({ user_id: ME().id, blocked_id: p.id }); if (error) NX.fail(error); profilePage(username); } },
          ]);
        }
      } catch (err) { NX.fail(err); }
      profilePage(username);
    };
  }

  async function notesPage() {
    main.innerHTML = pageHead('Notifications', 'fa-heart', '<button class="btn btn-quiet btn-sm" data-readall>Mark all read</button>') + '<div class="ax-scroll"><div class="ax-col"><div class="ax-reqs"></div><div class="ax-notes"></div></div></div>';
    const TXT = { follow: 'started following you.', follow_request: 'asked to follow you.', follow_accepted: 'accepted your follow request.', like: 'liked your post.', comment: 'commented:', comment_like: 'liked your comment.', mention: 'mentioned you:', snap: 'sent you a snap.', story_reply: 'replied to your story.', share: 'shared your post.', friend_request: 'sent you a friend request.', friend_accepted: 'accepted your friend request.' };
    const [list, reqs] = await Promise.all([rpc('notifications_list', { p_limit: 80 }).catch(() => []), rpc('follow_requests').catch(() => [])]);
    if (reqs.length) main.querySelector('.ax-reqs').innerHTML = `<a class="ax-reqlink" href="#/requests"><span class="ax-stack">${reqs.slice(0, 2).map((x) => av(x, 32)).join('')}</span><span><b>Follow requests</b><small>${esc(reqs[0].username)}${reqs.length > 1 ? ` + ${reqs.length - 1} more` : ''}</small></span><em>${reqs.length}</em></a>`;
    const groups = { Today: [], 'This week': [], Earlier: [] };
    list.forEach((x) => { const age = Date.now() - new Date(x.created_at); (age < 86400e3 ? groups.Today : age < 7 * 86400e3 ? groups['This week'] : groups.Earlier).push(x); });
    main.querySelector('.ax-notes').innerHTML = !list.length ? '<div class="empty ax-empty"><div class="ico"><i class="fa-regular fa-heart"></i></div><h3>Nothing yet</h3><p>Likes, comments, follows and mentions show up here.</p></div>'
      : Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) => `<h4 class="ax-h4">${k}</h4>${v.map((x) => `<div class="ax-note${x.read_at ? '' : ' unread'}" data-note-go="${esc(x.post_id ? 'p/' + x.post_id : x.kind === 'snap' ? 'snaps' : x.kind === 'follow_request' ? 'requests' : x.kind.startsWith('friend') ? 'home/pending' : 'u/' + (x.actor?.username || ''))}">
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
      const [follows, fr] = await Promise.all([rpc('follow_requests').catch(() => []), db().from('friendships').select('*').eq('friend_id', ME().id).eq('status', 'pending')]);
      const fids = (fr.data || []).map((x) => x.user_id);
      const fps = fids.length ? (await db().from('profiles').select('id,username,display_name,avatar_url,accent_color').in('id', fids)).data || [] : [];
      host.innerHTML = `<p class="faint ax-explain"><b>Following</b> is one-way: it shows you someone’s posts and stories. <b>Friends</b> is both ways and unlocks messages and snaps. They’re separate — you can be one without the other.</p>
        <h4 class="ax-h4">Follow requests</h4>${follows.length ? follows.map((x) => `<div class="ax-person"><a href="#/u/${esc(x.username)}">${av(x, 40)}<span><b>${esc(nameOf(x))}</b><small>@${esc(x.username)} · ${ago(x.requested_at)}</small></span></a><button class="btn btn-sm btn-primary" data-acc="${esc(x.id)}">Confirm</button><button class="btn btn-sm btn-quiet" data-dec="${esc(x.id)}">Delete</button></div>`).join('') : `<p class="faint">${ME().is_private ? 'No one is waiting.' : 'Your account is public, so people can follow you without asking.'}</p>`}
        <h4 class="ax-h4">Friend requests</h4>${fps.length ? fps.map((x) => `<div class="ax-person"><a href="#/u/${esc(x.username)}">${av(x, 40)}<span><b>${esc(nameOf(x))}</b><small>@${esc(x.username)}</small></span></a><button class="btn btn-sm btn-primary" data-facc="${esc(x.id)}">Accept</button><button class="btn btn-sm btn-quiet" data-fdec="${esc(x.id)}">Ignore</button></div>`).join('') : '<p class="faint">No friend requests.</p>'}`;
    };
    host.onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      try {
        if (b.dataset.acc) await rpc('accept_follow', { p_from: b.dataset.acc });
        if (b.dataset.dec) await rpc('remove_follower', { p_from: b.dataset.dec });
        if (b.dataset.facc) { await rpc('accept_friend_request', { p_from: b.dataset.facc }); NX.data.reloadFriends?.(); }
        if (b.dataset.fdec) await rpc('remove_friend', { p_other: b.dataset.fdec });
      } catch (err) { NX.fail(err); }
      refreshCounts(); paint();
    };
    paint();
  }

  NX.views.social = {
    enter(s, m, parts) { side = s; main = m; render(parts); onRoute = [NX.on('ax-counts', () => paintSide(page))]; },
    update(parts) { render(parts); },
    leave() { onRoute.forEach((f) => f?.()); onRoute = []; },
    viewingKey: () => null,
  };

  /* ================= Snaps ================= */
  let snapSide, snapMain, cam = null, snapOff = [];
  async function paintSnapSide() {
    const list = await rpc('snap_inbox').catch(() => []);
    const fr = (NX.data.friends?.() || []);
    snapSide.innerHTML = `<div class="side-head ax-side-head"><b>Snaps</b></div><div class="ax-side">
      <p class="faint ax-explain">Snaps go to friends and disappear after they’re opened. 🔥 = days in a row you’ve both snapped.</p>
      <div class="ax-snaplist">${list.length ? list.map((s) => {
        const unopened = s.unopened?.length || 0;
        const st = unopened ? `<b class="ax-snap-new">■ New ${s.last_kind === 'video' ? 'video' : 'snap'}${unopened > 1 ? 's (' + unopened + ')' : ''}</b>` : s.last_dir === 'sent' ? (s.last_opened ? '▷ Opened' : '► Delivered') : '□ Received';
        return `<button class="ax-snaprow${unopened ? ' new' : ''}" data-snap="${esc(s.id)}">${av(s, 40)}<span><b>${esc(nameOf(s))}</b><small>${st} · ${ago(s.last_at)}${s.screenshot ? ' · 📸' : ''}</small></span>${s.streak ? `<em>🔥${s.streak}</em>` : ''}</button>`;
      }).join('') : '<p class="faint">No snaps yet. Take one!</p>'}</div></div>`;
    snapSide.querySelector('.ax-snaplist').onclick = async (e) => {
      const b = e.target.closest('[data-snap]'); if (!b) return;
      const s = list.find((x) => x.id === b.dataset.snap);
      if (s.unopened?.length) openSnap(s.unopened[0].id); else NX.go('u/' + s.username);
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
      <div class="ax-cam-msg hidden"><i class="fa-solid fa-camera"></i><p>Allow the camera to take snaps, or pick a photo or video.</p><button class="btn btn-primary btn-sm" data-c="file"><i class="fa-solid fa-image"></i> Choose a file</button></div>
      <div class="ax-cam-bar live">
        <button class="icon-btn" data-c="file" title="Choose a photo or video"><i class="fa-solid fa-image"></i></button>
        <button class="ax-shutter" data-c="shoot" title="Click: photo · Hold: video"><span></span></button>
        <button class="icon-btn" data-c="flip" title="Switch camera"><i class="fa-solid fa-camera-rotate"></i></button>
      </div>
      <div class="ax-cam-bar edit hidden">
        <input class="input ax-cam-cap" maxlength="250" placeholder="Add a caption…">
        <select class="input ax-cam-t" title="How long it shows"><option value="3">3s</option><option value="5">5s</option><option value="10" selected>10s</option><option value="30">30s</option></select>
        <button class="btn btn-quiet btn-sm" data-c="retake"><i class="fa-solid fa-rotate-left"></i></button>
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
      if (c === 'send') {
        const friends = (await friendsList()).map((f) => ({ ...f }));
        if (!friends.length) return NX.toast('Snaps go to friends — add some first.', { err: true });
        const pick = new Set();
        const body = NX.h(`<div class="ax-pick">${friends.map((f) => `<label class="ax-person"><input type="checkbox" value="${esc(f.id)}">${av(f, 36)}<span><b>${esc(nameOf(f))}</b><small>@${esc(f.username)}</small></span></label>`).join('')}</div>`);
        body.onchange = (ev) => { ev.target.checked ? pick.add(ev.target.value) : pick.delete(ev.target.value); };
        const ok = await NX.modal({ title: 'Send to…', body, foot: [{ label: 'Cancel', value: null }, { label: 'Send', cls: 'btn-primary', primary: true, value: true }] }).result;
        if (!ok || !pick.size) return;
        try {
          NX.toast('Sending…', { icon: 'fa-paper-plane' });
          const up = await upload(blob, 'snap');
          const nSent = await rpc('send_snap', { p_to: [...pick], p_url: up.url, p_key: up.key, p_mime: up.mime_type, p_caption: host.querySelector('.ax-cam-cap').value.trim() || null, p_duration: +host.querySelector('.ax-cam-t').value });
          NX.toast(`Sent to ${nSent} friend${nSent === 1 ? '' : 's'}`, { icon: 'fa-ghost' });
          retake(); paintSnapSide();
        } catch (err) { NX.fail(err); }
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
  NX.views.snaps = {
    async enter(s, m) {
      snapSide = s; snapMain = m;
      snapMain.innerHTML = pageHead('Snaps', 'fa-ghost') + '<div class="ax-cam-host"></div>';
      snapMain.onclick = (e) => { if (e.target.closest('[data-drawer]')) NX.openDrawer(); };
      paintSnapSide();
      stopCam = await camera(snapMain.querySelector('.ax-cam-host'));
      snapOff = [NX.on('ax-snaps', paintSnapSide)];
    },
    leave() { stopCam?.(); stopCam = null; snapOff.forEach((f) => f?.()); },
    viewingKey: () => null,
  };

  /* ================= Workspace (browser, terminal, files) ================= */
  let wsFrame = null;
  const WS_TABS = [['home', 'fa-table-cells-large', 'Home'], ['browser', 'fa-globe', 'Browser'], ['terminal', 'fa-terminal', 'Terminal'], ['files', 'fa-folder', 'Files'], ['settings', 'fa-shield-halved', 'Security'], ['admin', 'fa-sliders', 'Server admin']];
  NX.views.workspace = {
    noSide: true,
    enter(s, m, parts) {
      const sub = WS_TABS.some((t) => t[0] === parts[1]) ? parts[1] : 'home';
      const isAdmin = ME().platform_role === 'owner' || window.ANTIPLEX_SERVER?.session?.user?.app_metadata?.role !== 'user';
      m.innerHTML = `<div class="ax-ws"><div class="chat-head ax-head ax-ws-tabs"><button class="icon-btn mobile-only" data-drawer aria-label="Menu"><i class="fa-solid fa-bars"></i></button><i class="fa-solid fa-terminal faint"></i><b>Workspace</b>
        ${WS_TABS.filter((t) => t[0] !== 'admin' || isAdmin).map(([k, ic, l]) => `<button class="ax-wtab${k === sub ? ' on' : ''}" data-ws="${k}"><i class="fa-solid ${ic}"></i><span>${l}</span></button>`).join('')}</div>
        <iframe class="ax-frame" title="Workspace" allow="clipboard-read; clipboard-write; fullscreen; camera; microphone" src="workspace/?embed=1#/${sub}"></iframe></div>`;
      wsFrame = m.querySelector('iframe');
      m.onclick = (e) => {
        if (e.target.closest('[data-drawer]')) return NX.openDrawer();
        const b = e.target.closest('[data-ws]'); if (!b) return;
        NX.go('workspace/' + b.dataset.ws, { silent: true });
        m.querySelectorAll('[data-ws]').forEach((x) => x.classList.toggle('on', x === b));
        try { wsFrame.contentWindow.location.hash = '#/' + b.dataset.ws; } catch { wsFrame.src = 'workspace/?embed=1#/' + b.dataset.ws; }
      };
    },
    update(parts) { const b = document.querySelector(`[data-ws="${parts[1] || 'home'}"]`); b?.click(); },
    leave() { wsFrame = null; },
    viewingKey: () => null,
  };
})();
