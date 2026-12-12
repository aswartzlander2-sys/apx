/* App shell: boot, sign-in, the server rail, the sidebar frame, routing
   between views, and app-wide dialogs (create/join server, new DM, quick
   switcher). Views register themselves in NX.views. */
(function () {
  const { esc, $ } = NX;
  const P = () => NX.people;

  let current = null;        // { name, key, view }
  let baseRoute = 'home';    // last non-overlay route, to return to from settings pages
  let page = null;           // overlay page view (settings, admin, server settings)

  /* ---------- legacy globals still used by vendor-ish modules (voice, drive) ---------- */
  window.UI = Object.assign(window.UI || {}, {
    toast: (m, err) => NX.toast(m, { err: !!err }),
    esc: NX.esc,
    confirmDialog: (title, body, danger, ok) => NX.confirm({ title, body, danger, ok }),
    copyOrShow: (text, opts) => NX.copyOrShow(text, opts),
    go: (u) => legacyGo(u),
    avatar: (p, s, o) => P().avatar(p, s, o),
    params: () => NX.pageParams(),
    pageUrl: (p) => NX.pageUrl(p),
  });

  /* ---------- boot ---------- */
  async function boot() {
    const bootEl = $('#boot');
    const { data } = await window.db.auth.getSession();
    window.AXBoot?.set(0.18);
    if (!data.session) {
      bootEl?.classList.add('gone'); return showAuth();
    }
    try {
      await NX.data.loadMe(data.session.user.id);
      window.AXBoot?.set(0.36);
    } catch (e) {
      // Only an account that no longer exists signs out. A network blip or a
      // server error used to sign people out too; now they get Try again.
      if (e?.code === 'PGRST116') {
        await window.db.auth.signOut({ scope: 'local' }).catch(() => {});
        bootEl?.classList.add('gone');
        return showAuth();
      }
      const box = NX.h(`<div class="boot-fail"><b>Couldn’t reach Antiplex</b><small>${NX.esc(e?.message || 'Check your connection.')}</small><button class="btn btn-primary btn-sm">Try again</button></div>`);
      bootEl?.querySelector('.boot-fail')?.remove();
      bootEl?.appendChild(box);
      box.querySelector('button').onclick = () => NX.reload();
      return;
    }
    // Another tab signed out or signed in as someone else: this tab's state
    // belongs to the old account, so start over instead of mixing the two.
    window.db.auth.onAuthStateChange((event, session) => {
      if (!NX.me) return;
      if (event === 'SIGNED_OUT' || (session?.user && session.user.id !== NX.me.id)) NX.reload();
    });
    if (NX.me.is_banned) { bootEl?.classList.add('gone'); NX.guard.lock(NX.me.ban_reason); return; }
    mountShell();
    applyTheme();
    try { await NX.data.loadInbox(); }
    catch (e) { NX.fail(e, 'Could not load your servers and messages'); }
    window.AXBoot?.set(0.6);
    P().startPresence(NX.me);
    NX.data.startLive();
    NX.data.startCalls();
    NX.ax?.start();
    window.CloudGate?.refresh?.();
    // While the logo is still up: profiles, pictures, recent chats and server
    // channels, so switching around is instant. At most ~3 s, then the rest
    // carries on in the background.
    await Promise.race([warmUp(), NX.sleep(3000)]);
    window.AXBoot?.set(0.85);
    NX.on('route', route);
    route(firstRoute());
    await window.AXBoot?.finish();
    bootEl?.classList.add('gone');
    setTimeout(() => bootEl?.remove(), 400);
    // New announcements pop up once; afterwards they live on the home page.
    setTimeout(() => NX.dash?.announceNew().catch(() => {}), 1500);
    // Desktop notifications: ask once, after the user has done something.
    if ('Notification' in window && Notification.permission === 'default' && !NX.ls.get('nx_asked_notify')) {
      const ask = () => { NX.ls.set('nx_asked_notify', 1); Notification.requestPermission().catch(() => {}); window.removeEventListener('pointerdown', ask); };
      setTimeout(() => window.addEventListener('pointerdown', ask, { once: true }), 4000);
    }
  }

  async function warmUp() {
    const D = NX.data;
    const dms = D.visibleDms();
    const ids = new Set([...dms.flatMap((c) => c.people.map((p) => p.id)), ...D.friendIds()]);
    // full profiles (decorations, name styles, banners) for everyone you talk to
    await P().need([...ids]).catch(() => {});
    // pictures: decoded once now, instant later
    const urls = new Set();
    [...ids].map((id) => P().get(id)).filter(Boolean).forEach((p) => {
      if (NX.people.usableImg(p.avatar_url)) urls.add(p.avatar_url);
      const deco = P().decoPath(p, 'pfp');
      if (deco) urls.add(P().decoSrc(deco));
    });
    if (NX.people.usableImg(NX.me.avatar_url)) urls.add(NX.me.avatar_url);
    D.servers.forEach((s) => { if (s.icon_url) urls.add(s.icon_url); });
    const pics = [...urls].slice(0, 120).map(async (u) => {
      try {
        const src = window.Store?.isManaged(u) ? await window.Store.sign(u) : u;
        const im = new Image(); im.decoding = 'async'; im.src = src;
        await im.decode();
      } catch {}
    });
    // the latest messages of your most recent chats, and your servers' channels
    const chats = dms.slice(0, 6).map((c) => NX.views.home?.prefetch(c));
    const servers = D.servers.slice(0, 8).map((s) => NX.views.server?.prefetch(s.id));
    await Promise.allSettled([...pics, ...chats, ...servers]);
  }

  // Old links: portal.html?invite=, server.html?id=, dms.html?c=, profile.html …
  function firstRoute() {
    const r = NX.initRoute();
    const q = NX.pageParams();
    if (q.get('invite')) {
      const code = q.get('invite');
      if (!window.__NX_SHELL__) {
        const u = new URL(location.href); u.searchParams.delete('invite');
        try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch {}
      }
      return NX.go('invite/' + code, { replace: true, silent: true }) || NX.route();
    }
    const pg = (window.__NX_SHELL__?.page || location.pathname.split('/').pop() || '').replace(/\.html$/, '');
    if (!r.path) {
      const map = {
        server: q.get('id') ? 's/' + q.get('id') : 'home',
        dms: q.get('c') ? 'dm/' + q.get('c') + (q.get('call') || q.get('join') ? '?join=1' : '') : 'home',
        profile: 'settings', 'server-settings': q.get('id') ? `s/${q.get('id')}/settings` : 'home', admin: 'admin',
      };
      NX.go(map[pg] || 'home', { replace: true, silent: true });
    }
    return NX.route();
  }
  function legacyGo(u) {
    u = String(u);
    if (/^index\.html/.test(u) && !u.includes('#')) return NX.reload();
    const m = u.match(/^(\w[\w-]*)\.html(\?[^#]*)?(#.*)?$/);
    if (!m) { location.href = u; return; }
    const q = new URLSearchParams(m[2] || '');
    const map = { portal: 'home', server: 's/' + q.get('id'), dms: q.get('c') ? 'dm/' + q.get('c') : 'home', profile: 'settings', admin: 'admin', 'server-settings': `s/${q.get('id')}/settings` };
    NX.go(map[m[1]] || 'home');
  }

  /* ---------- sign-in ---------- */
  function showAuth() {
    document.body.classList.add('is-auth');
    const el = NX.h(`<div class="nxa">
      <div class="nxa-night" aria-hidden="true"></div>
      <main class="nxa-page"><div class="nxa-card">
        <header class="nxa-brand"><img class="ax-word" src="assets/img/antiplex-wordmark.svg" alt="Antiplex"></header>
        <div class="nxa-panel">
          <div class="nxa-seg${window.ANTIPLEX_SERVER?.signup === false ? ' login-only' : ''}"><span class="nxa-seg-ind" aria-hidden="true"></span><button type="button" class="on" data-t="in">Sign in</button>${window.ANTIPLEX_SERVER?.signup === false ? '' : '<button type="button" data-t="up">New here?</button>'}</div>
          <form data-f="in" class="nxa-form">
            <label class="nxa-field"><i class="fa-solid fa-at"></i><input id="aUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="username" aria-label="Username" required></label>
            <label class="nxa-field"><i class="fa-solid fa-lock"></i><input id="aPass" type="password" autocomplete="current-password" placeholder="password" aria-label="Password" required><button type="button" class="nxa-peek" data-peek title="Show password"><i class="fa-regular fa-eye"></i></button></label>
            <p class="nxa-err err"></p>
            <button class="nxa-go btn">Sign in</button>
          </form>
          <form data-f="owner" class="nxa-form hidden">
            <p class="nxa-hint"><b>Welcome to your new Antiplex server.</b> Create the Owner account: it runs this server and its admin console.</p>
            <label class="nxa-field"><i class="fa-solid fa-at"></i><input id="oUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="32" placeholder="owner username" aria-label="Username" required></label>
            <label class="nxa-field"><i class="fa-solid fa-lock"></i><input id="oPass" type="password" autocomplete="new-password" minlength="10" placeholder="password (10+ characters)" aria-label="Password" required><button type="button" class="nxa-peek" data-peek title="Show password"><i class="fa-regular fa-eye"></i></button></label>
            <label class="nxa-field"><i class="fa-solid fa-check-double"></i><input id="oPass2" type="password" autocomplete="new-password" placeholder="same again" aria-label="Confirm password" required></label>
            <p class="nxa-err err"></p>
            <button class="nxa-go btn">Create the Owner account</button>
          </form>
          <form data-f="mfa" class="nxa-form hidden">
            <p class="nxa-hint">Two-step sign-in is on for this account. Enter the 6-digit code from your authenticator app.</p>
            <label class="nxa-field"><i class="fa-solid fa-shield-halved"></i><input id="aCode" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="123456" aria-label="Code" required></label>
            <p class="nxa-err err"></p>
            <button class="nxa-go btn">Verify</button>
          </form>
          <form data-f="up" class="nxa-form hidden">
            <label class="nxa-field"><i class="fa-solid fa-at"></i><input id="uUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="32" placeholder="pick a username" aria-label="Username" required></label>
            <label class="nxa-field"><i class="fa-solid fa-lock"></i><input id="uPass" type="password" autocomplete="new-password" minlength="10" placeholder="password (10+ characters)" aria-label="Password" required><button type="button" class="nxa-peek" data-peek title="Show password"><i class="fa-regular fa-eye"></i></button></label>
            <label class="nxa-field"><i class="fa-solid fa-check-double"></i><input id="uPass2" type="password" autocomplete="new-password" placeholder="same again" aria-label="Confirm password" required></label>
            <p class="nxa-hint">No email needed. Only this server's admins can reset a password, so keep it somewhere safe.</p>
            <p class="nxa-err err"></p>
            <button class="nxa-go btn">Create my account</button>
          </form>
        </div>
        <p class="nxa-foot">Antiplex v${esc(window.ANTIPLEX_SERVER?.version || '')} · self-hosted</p>
      </div></main></div>`);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // the Antiplex grid: grey squares that slowly fade in and out behind the card
    {
      const ns = 'http://www.w3.org/2000/svg', cols = 32, rows = 20;
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'ax-pixels'); svg.setAttribute('viewBox', `0 0 ${cols} ${rows}`); svg.setAttribute('preserveAspectRatio', 'xMidYMid slice');
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const r = document.createElementNS(ns, 'rect');
        r.setAttribute('x', x + 0.1); r.setAttribute('y', y + 0.1); r.setAttribute('width', 0.8); r.setAttribute('height', 0.8); r.setAttribute('rx', 0.15);
        r.style.animationDelay = `${(Math.random() * 7).toFixed(2)}s`; r.style.animationDuration = `${(5 + Math.random() * 6).toFixed(2)}s`;
        svg.append(r);
      }
      el.querySelector('.nxa-night').append(svg);
    }
    if (!reduce) {
      // the card leans toward the cursor a touch
      const panel = el.querySelector('.nxa-panel');
      if (matchMedia('(hover: hover)').matches) el.addEventListener('pointermove', (e) => {
        const x = e.clientX / innerWidth - 0.5, y = e.clientY / innerHeight - 0.5;
        panel.style.setProperty('--rx', (-y * 4).toFixed(2) + 'deg'); panel.style.setProperty('--ry', (x * 5).toFixed(2) + 'deg');
      }, { passive: true });
    }
    document.body.appendChild(el);
    const forms = { in: el.querySelector('[data-f="in"]'), up: el.querySelector('[data-f="up"]'), mfa: el.querySelector('[data-f="mfa"]'), owner: el.querySelector('[data-f="owner"]') };
    let challenge = null;
    if (window.ANTIPLEX_SERVER?.setup && !window.ANTIPLEX_SERVER.setup.hasOwner) {
      el.querySelector('.nxa-seg').classList.add('hidden');
      forms.in.classList.add('hidden'); forms.owner.classList.remove('hidden');
      setTimeout(() => $('#oUser')?.focus(), 60);
    }
    forms.owner.onsubmit = async (e) => {
      e.preventDefault();
      const err = forms.owner.querySelector('.err'); err.textContent = '';
      const u = $('#oUser').value.trim(), p1 = $('#oPass').value, p2 = $('#oPass2').value;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._]{2,31}$/.test(u)) { err.textContent = 'Usernames are 3–32 letters, numbers, dots or underscores (start with a letter or number).'; return; }
      if (p1 !== p2) { err.textContent = 'Those passwords don’t match.'; return; }
      busy(forms.owner, true);
      try {
        const r = await fetch('api/setup/owner', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-gnito': '1' }, body: JSON.stringify({ username: u, password: p1 }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'Could not create the Owner account.');
        await window.db.auth.refreshSession();
        done();
      } catch (ex) { err.textContent = ex.message; }
      finally { busy(forms.owner, false); }
    };
    el.querySelector('.nxa-seg').onclick = (e) => {
      const b = e.target.closest('[data-t]'); if (!b) return;
      el.querySelectorAll('.nxa-seg button').forEach((x) => x.classList.toggle('on', x === b));
      el.querySelector('.nxa-seg').classList.toggle('up', b.dataset.t === 'up');
      forms.in.classList.toggle('hidden', b.dataset.t !== 'in'); forms.up.classList.toggle('hidden', b.dataset.t !== 'up'); forms.mfa.classList.add('hidden');
      forms[b.dataset.t].querySelector('input').focus();
    };
    el.addEventListener('click', (e) => {
      const pk = e.target.closest('[data-peek]'); if (!pk) return;
      const inp = pk.parentElement.querySelector('input');
      inp.type = inp.type === 'password' ? 'text' : 'password';
      pk.innerHTML = `<i class="fa-regular fa-eye${inp.type === 'text' ? '-slash' : ''}"></i>`;
      inp.focus();
    });
    const addr = (u) => `${u.trim().toLowerCase()}@users.antiplex.local`;
    const busy = (f, on) => { const b = f.querySelector('.btn'); b.classList.toggle('busy', on); b.disabled = on; };
    const done = async () => { el.remove(); document.body.classList.remove('is-auth'); document.body.insertAdjacentHTML('afterbegin', '<div class="boot" id="boot"></div>'); window.AXBoot?.mount(); await boot(); };
    forms.in.onsubmit = async (e) => {
      e.preventDefault();
      const err = forms.in.querySelector('.err'); err.textContent = '';
      busy(forms.in, true);
      const { data, error } = await window.db.auth.signInWithPassword({ email: addr($('#aUser').value), password: $('#aPass').value });
      busy(forms.in, false);
      if (error?.code === 'mfa_required') { challenge = error.challenge; forms.in.classList.add('hidden'); forms.mfa.classList.remove('hidden'); $('#aCode').focus(); return; }
      if (error) { err.textContent = error.message || 'Wrong username or password.'; return; }
      await afterSignIn(data);
    };
    forms.mfa.onsubmit = async (e) => {
      e.preventDefault();
      const err = forms.mfa.querySelector('.err'); err.textContent = '';
      busy(forms.mfa, true);
      const { data, error } = await window.db.auth.verifyTotp(challenge, $('#aCode').value);
      busy(forms.mfa, false);
      if (error) { err.textContent = error.message; forms.mfa.classList.add('hidden'); forms.in.classList.remove('hidden'); forms.in.querySelector('.err').textContent = error.message; return; }
      await afterSignIn(data);
    };
    const afterSignIn = async (data) => {
      const { data: p } = await window.db.from('profiles').select('is_banned, ban_reason').eq('id', data.user.id).maybeSingle();
      if (p?.is_banned) {
        NX.guard.screen({ reason: p.ban_reason, userId: data.user.id, exitText: 'Back to sign in', onExit: async () => { await window.db.auth.signOut().catch(() => {}); NX.reload(); } });
        return;
      }
      done();
    };
    forms.up.onsubmit = async (e) => {
      e.preventDefault();
      const err = forms.up.querySelector('.err'); err.textContent = '';
      const u = $('#uUser').value.trim(), p1 = $('#uPass').value, p2 = $('#uPass2').value;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._]{2,31}$/.test(u)) { err.textContent = 'Usernames are 3–32 letters, numbers, dots or underscores (start with a letter or number).'; return; }
      if (p1.length < 10) { err.textContent = 'Use at least 10 characters for your password.'; return; }
      if (p1 !== p2) { err.textContent = 'Those passwords don’t match.'; return; }
      busy(forms.up, true);
      try {
        const { data: free } = await window.db.rpc('is_username_available', { p_username: u });
        if (free === false) throw new Error('That username is taken.');
        const { data, error } = await window.db.auth.signUp({ email: addr(u), password: p1, options: { data: { username: u, display_name: u } } });
        if (error) throw error;
        if (!data.session) {
          const r = await window.db.auth.signInWithPassword({ email: addr(u), password: p1 });
          if (r.error) throw r.error;
        }
        done();
      } catch (ex) { err.textContent = ex.message || 'Could not create that account.'; }
      finally { busy(forms.up, false); }
    };
    setTimeout(() => $('#aUser')?.focus(), 50);
  }

  /* ---------- shell ---------- */
  function mountShell() {
    document.body.classList.remove('is-auth');
    $('#app')?.remove();
    document.body.insertAdjacentHTML('beforeend', `
      <div id="wall"><div class="wall-img"></div><div class="wall-dim"></div></div>
      <div class="app" id="app">
        <div class="scrim" id="scrim"></div>
        <div class="drawer">
          <nav class="rail" id="rail" aria-label="Servers"></nav>
          <aside class="side" id="side"><div id="sideView" style="display:flex;flex-direction:column;flex:1;min-height:0"></div><div id="voicePanel"></div><div class="me-panel" id="mePanel"></div></aside>
        </div>
        <main class="main" id="main"></main>
      </div>`);
    $('#scrim').onclick = closeDrawer;
    wireRail();
    paintRail();
    paintMe();
    NX.call.wirePanel($('#voicePanel'));
    ['servers', 'unread', 'dms', 'friends', 'ax-counts'].forEach((e) => NX.on(e, NX.debounce(paintRail, 30)));
    NX.on('me', () => { paintMe(); paintRail(); applyTheme(); });
    NX.on('presence', () => P().refreshDots());
    NX.on('call', () => { paintVoicePanel(); paintRail(); });
    NX.on('people', () => P().refreshDots());
    paintVoicePanel();
    document.addEventListener('keydown', globalKeys);
    // swipe from the left edge opens the drawer on phones
    let sx = null, sy = null;
    document.addEventListener('touchstart', (e) => { const t = e.touches[0]; sx = t.clientX < 24 ? t.clientX : null; sy = t.clientY; }, { passive: true });
    document.addEventListener('touchend', (e) => {
      if (sx == null) return;
      const t = e.changedTouches[0];
      if (t.clientX - sx > 60 && Math.abs(t.clientY - sy) < 60) openDrawer();
      sx = null;
    }, { passive: true });
  }
  function openDrawer() { document.body.classList.add('drawer-open'); }
  function closeDrawer() { document.body.classList.remove('drawer-open'); }
  NX.openDrawer = openDrawer; NX.closeDrawer = closeDrawer;

  /* ---------- rail ---------- */
  function initials(name) {
    return (String(name || '?').trim().split(/\s+/).slice(0, 3).map((w) => [...w][0] || '').join('') || '?').toUpperCase();
  }
  function paintRail() {
    const rail = $('#rail');
    if (!rail) return;
    const r = NX.route();
    const onHome = !r.parts[0] || ['home', 'dm', 'feed', 'explore', 'saved', 'u', 'p', 'notifications', 'requests', 'snaps', 'blinks'].includes(r.parts[0]);
    const dmN = (NX.data.ready ? NX.data.dmUnreadTotal() : 0) + (NX.ax?.unread || 0) + (NX.ax?.requests || 0) + (NX.ax?.snaps || 0);
    const servers = NX.data.ready ? NX.data.servers : NX.ls.get('nx_rail_cache:' + (NX.me?.id || ''), []);
    const activeSrv = r.parts[0] === 's' ? r.parts[1] : (page ? baseRoute.split('/')[1] : null);
    const unreadDms = NX.data.ready ? NX.data.visibleDms().filter((c) => c.unread > 0 && NX.viewing !== 'dm:' + c.id).slice(0, 4) : [];
    const st = NX.call.state();
    const staff = P().rank(NX.me) > 0;
    const classic = document.body.classList.contains('ui-classic');
    const onDash = (!r.parts[0] || r.parts[0] === 'home') && !r.parts[1];
    const lastDm = NX.data.ready ? NX.data.visibleDms()[0] : null;
    const items = [];
    const add = (key, html) => items.push({ key, html });
    add('home', `<div class="r-item${(classic ? onDash : onHome) && !page ? ' on' : ''}"><span class="r-pip"></span><a class="r-btn home" href="#/home" data-go="home" data-tip="Home" data-tip-pos="right"><img src="assets/img/logo.svg" alt="Home"></a>${dmN && !classic ? `<span class="count">${dmN > 99 ? '99+' : dmN}</span>` : ''}</div>`);
    if (classic) {
      add('c-msg', `<div class="r-item r-classic${onHome && !onDash && !page ? ' on' : ''}"><span class="r-pip"></span><a class="r-btn tint" href="#/home" data-go="${lastDm ? 'dm/' + esc(lastDm.id) : 'home/online'}" data-tip="Messages" data-tip-pos="right"><i class="fa-solid fa-comment-dots"></i></a>${dmN ? `<span class="count">${dmN > 99 ? '99+' : dmN}</span>` : ''}</div>`);
      add('c-ann', '<div class="r-item r-classic"><span class="r-pip"></span><a class="r-btn tint" href="#/home" data-go="home" data-anns data-tip="Announcements" data-tip-pos="right"><i class="fa-solid fa-bullhorn"></i></a></div>');
    }
    const axItem = (key, route, icon, tip, badge) => add(key, `<div class="r-item${r.parts[0] === route || (route === 'feed' && ['feed', 'explore', 'saved', 'u', 'p', 'notifications', 'requests', 'snaps', 'blinks'].includes(r.parts[0])) ? ' on' : ''}"><span class="r-pip"></span><a class="r-btn tint ax" href="#/${route}" data-go="${route}" data-tip="${tip}" data-tip-pos="right"><i class="fa-solid ${icon}"></i></a>${badge ? `<span class="count">${badge > 99 ? '99+' : badge}</span>` : ''}</div>`);
    unreadDms.forEach((c) => add('udm:' + c.id, `<div class="r-item unread"><span class="r-pip"></span><a class="r-btn" href="#/dm/${esc(c.id)}" data-go="dm/${esc(c.id)}" data-tip="${esc(NX.data.dmTitle(c))}" data-tip-pos="right">${c.is_group ? '<i class="fa-solid fa-user-group"></i>' : P().avatar(c.people[0], 48, { halo: false, deco: false })}</a><span class="count">${c.unread > 99 ? '99+' : c.unread}</span></div>`));
    if (st.active) add('call', `<div class="r-item r-call"><a class="r-btn" href="#" data-call data-tip="Back to call: ${esc(st.channel?.name || '')}" data-tip-pos="right"><i class="fa-solid fa-phone-volume"></i></a></div>`);
    add('sep', '<div class="rail-sep"></div>');
    add('servers', `<div class="rail-list">${servers.map((s) => `<div class="r-item${s.id === activeSrv ? ' on' : ''}${s.unread && s.id !== activeSrv ? ' unread' : ''}"><span class="r-pip"></span><a class="r-btn tint" href="#/s/${esc(s.id)}" data-go="s/${esc(s.id)}" data-tip="${esc(s.name)}" data-tip-pos="right" data-sid="${esc(s.id)}">${s.icon_url ? `<img ${P().imgAttr(s.icon_url)} alt="">` : `<span style="font-size:${initials(s.name).length > 2 ? 12 : 15}px">${esc(initials(s.name))}</span>`}</a></div>`).join('')}</div>`);
    add('add', '<div class="r-item"><span class="r-pip"></span><button class="r-btn add" data-add data-tip="Add a server" data-tip-pos="right"><i class="fa-solid fa-plus"></i></button></div>');
    add('fill', '<div class="rail-fill"></div>');
    if (staff) add('admin', `<div class="r-item${r.parts[0] === 'admin' ? ' on' : ''}"><span class="r-pip"></span><a class="r-btn tint" href="#/admin" data-go="admin" data-tip="Admin console" data-tip-pos="right"><i class="fa-solid fa-shield-halved"></i></a></div>`);
    // updated in place: icons that didn't change keep their element
    NX.patch(rail, items);
  }
  function wireRail() {
    const rail = $('#rail');
    rail.addEventListener('click', (e) => {
      const go = e.target.closest('[data-go]');
      if (go) {
        e.preventDefault(); NX.go(go.dataset.go); if (!go.dataset.go.startsWith('s/')) closeDrawer();
        if (go.dataset.anns != null) setTimeout(() => document.querySelector('.dash-anns')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
        return;
      }
      if (e.target.closest('[data-add]')) { addServerDialog(); return; }
      if (e.target.closest('[data-call]')) { e.preventDefault(); NX.call.openRoom(); closeDrawer(); }
    });
    rail.addEventListener('contextmenu', (e) => {
      const a = e.target.closest('[data-sid]');
      if (!a) return;
      e.preventDefault();
      const s = NX.data.server(a.dataset.sid);
      if (s) serverMenu(s, e);
    });
  }
  function serverMenu(s, at) {
    const owner = s.owner_id === NX.me.id;
    NX.menu(at, [
      { label: 'Mark as read', icon: 'fa-check', hidden: !s.unread, onClick: () => markServerRead(s) },
      { label: 'Invite people', icon: 'fa-user-plus', onClick: () => NX.views.server?.invite(s.id) },
      { label: 'Server settings', icon: 'fa-gear', onClick: () => NX.go(`s/${s.id}/settings`) },
      { label: 'Copy server ID', icon: 'fa-id-card', onClick: () => NX.copy(s.id, 'ID copied') },
      { sep: true, hidden: owner },
      { label: 'Leave server', icon: 'fa-right-from-bracket', danger: true, hidden: owner, onClick: () => NX.data.leaveServer(s) },
    ]);
  }
  async function markServerRead(s) {
    s.unread = false;
    [...NX.chanServer.entries()].filter(([, sid]) => sid === s.id).forEach(([cid]) => {
      NX.data.chanUnread.set(cid, 0);
      if (NX.data.v3) NX.data.rpc('nx_mark_channel_read', { p_channel: cid });
    });
    NX.emit('servers'); NX.emit('unread');
  }
  NX.markServerRead = markServerRead;
  NX.serverMenu = serverMenu;

  /* ---------- me panel ---------- */
  function paintMe() {
    const el = $('#mePanel');
    if (!el || !NX.me) return;
    const st = NX.call.state();
    const status = P().myStatus();
    el.innerHTML = `
      <div class="me-id" data-a="status" title="Set status">${P().avatar(NX.me, 34, { presence: true })}
        <div class="t"><b>${P().nameText(NX.me)}</b><small>${esc(NX.me.custom_status || P().STATUS_LABEL[status] || '@' + NX.me.username)}</small></div></div>
      <button class="icon-btn${st.active && st.muted ? ' off' : ''}" data-a="mute" data-tip="${st.active ? (st.muted ? 'Unmute' : 'Mute') : 'Mute (in calls)'}"><i class="fa-solid fa-microphone${st.active && st.muted ? '-slash' : ''}"></i></button>
      <button class="icon-btn${st.active && st.deaf ? ' off' : ''}" data-a="deaf" data-tip="${st.active ? (st.deaf ? 'Undeafen' : 'Deafen') : 'Deafen (in calls)'}"><i class="fa-solid fa-headphones${st.active && st.deaf ? '' : ''}"></i></button>
      <button class="icon-btn" data-a="settings" data-tip="User settings"><i class="fa-solid fa-gear"></i></button>`;
    el.onclick = (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'settings') { NX.go('settings'); closeDrawer(); }
      if (a === 'mute') { if (NX.call.active()) NX.call.toggleMute(); else NX.toast('You’re not in a call.'); }
      if (a === 'deaf') { if (NX.call.active()) NX.call.toggleDeaf(); else NX.toast('You’re not in a call.'); }
      if (a === 'status') statusMenu(e.target.closest('[data-a]'));
    };
  }
  NX.on('call', paintMe);
  function statusMenu(at) {
    const cur = P().myStatus();
    const opt = (k, label, sub) => ({ label, dot: P().STATUS_COLOR[k], on: cur === k, onClick: () => P().setStatus(k === 'invisible' ? 'offline' : k), kbd: sub });
    NX.menu(at, [
      { header: '@' + NX.me.username },
      opt('online', 'Online'), opt('idle', 'Idle'), opt('dnd', 'Do not disturb', 'no alerts'), opt('invisible', 'Invisible'),
      { sep: true },
      { label: NX.me.custom_status ? 'Edit custom status' : 'Set a custom status', icon: 'fa-face-smile', onClick: setCustomStatus },
      { label: 'Edit profile', icon: 'fa-pen', onClick: () => NX.go('settings/profile') },
      { label: 'Copy username', icon: 'fa-at', onClick: () => NX.copy('@' + NX.me.username, 'Username copied') },
      { sep: true },
      { label: 'Sign out', icon: 'fa-right-from-bracket', danger: true, onClick: signOut },
    ], { side: 'top' });
  }
  async function setCustomStatus() {
    const v = await NX.prompt({ title: 'Custom status', label: 'What’s up?', value: NX.me.custom_status || '', max: 128, allowEmpty: true, ok: 'Save' });
    if (v === null) return;
    const { error } = await window.db.from('profiles').update({ custom_status: v || null }).eq('id', NX.me.id);
    if (error) return NX.fail(error);
    NX.me.custom_status = v || null; P().put({ id: NX.me.id, custom_status: NX.me.custom_status });
    NX.emit('me');
  }
  async function signOut() {
    if (!await NX.confirm({ title: 'Sign out?', body: 'You’ll need your username and password to sign back in.', ok: 'Sign out', danger: true })) return;
    try { await NX.call.leave(); } catch {}
    // this device only: signing out on a school Chromebook shouldn't sign you out on your phone
    await window.db.auth.signOut({ scope: 'local' }).catch(() => {});
    NX.ls.del('nx_rail_cache:' + (NX.me?.id || '')); NX.ls.del('nx_rail_cache');
    NX.reload();
  }
  NX.signOut = signOut;

  function paintVoicePanel() {
    const el = $('#voicePanel');
    if (el) el.innerHTML = NX.call.panelHtml();
  }

  /* ---------- theme: wallpaper + glass + accent ---------- */
  // Glass needs something behind it; without a wallpaper it gets this scene.
  const GLASS_DEFAULT_BG = 'radial-gradient(70% 70% at 85% 10%,#4b2a99,transparent 60%),radial-gradient(60% 60% at 10% 90%,#0e6b74,transparent 60%),radial-gradient(50% 50% at 50% 50%,#2a1546,transparent 70%),#07080c';
  let themeGeneration = 0;
  function applyTheme() {
    const generation = ++themeGeneration;
    const t = NX.me?.theme || {};
    const root = document.documentElement.style;
    const classic = t.ui_layout === 'classic';
    if (document.body.classList.contains('ui-classic') !== classic) {
      document.body.classList.toggle('ui-classic', classic);
      paintRail();
    }
    NX.ls.set('nx_ui_classic', classic);
    // Classic is a complete look of its own: flat panels, no liquid glass
    document.body.classList.toggle('glass', t.ui_style === 'glass' && !classic);
    document.body.classList.toggle('compact', t.density === 'compact');
    document.body.classList.toggle('reduce-motion', !!t.reduce_motion);
    if (t.chat_fs) root.setProperty('--chat-fs', t.chat_fs + 'px'); else root.removeProperty('--chat-fs');
    // The app accent (a server's own accent wins while that server is open).
    NX.userAccent = /^#[0-9a-f]{6}$/i.test(t.ui_accent || '') ? t.ui_accent : null;
    if (!document.documentElement.dataset.srvAccent) {
      if (NX.userAccent) root.setProperty('--accent', NX.userAccent); else root.removeProperty('--accent');
    }
    const key = (() => {
      if (!t.dash_wallpaper_key) return '';
      if (!t.dash_bg) return t.dash_wallpaper_key;
      try { if (/^url\(/i.test(t.dash_bg) && decodeURIComponent(t.dash_bg).includes(t.dash_wallpaper_key)) return t.dash_wallpaper_key; } catch {}
      return '';
    })();
    const set = (bg) => {
      if (generation !== themeGeneration) return;
      if (!bg) { document.body.classList.remove('has-bg'); root.removeProperty('--dash-bg'); return; }
      document.body.classList.add('has-bg');
      root.setProperty('--dash-bg', bg);
      root.setProperty('--dash-dim', (t.dash_dim ?? 0) / 100);
      root.setProperty('--dash-blur', (t.dash_blur ?? 0) + 'px');
      root.setProperty('--dash-bright', (t.dash_bright ?? 100) / 100);
      root.setProperty('--chat-dim', (t.chat_dim ?? 42) / 100);
      root.setProperty('--chat-blur', (t.chat_blur ?? (t.ui_style === 'glass' ? 5 : 12)) + 'px');
    };
    const fallback = t.ui_style === 'glass' && !classic ? GLASS_DEFAULT_BG : null;
    if (key && window.Store) {
      set(fallback);
      window.Store.signKey(key).then((u) => set(`url("${String(u).replace(/"/g, "%22")}")`)).catch(() => set(fallback));
    } else set(key ? fallback : (t.dash_bg || fallback));
  }
  NX.applyTheme = applyTheme;

  /* ---------- routing ---------- */
  function route(r) {
    r = r || NX.route();
    const [a, b, c, d] = r.parts;
    if (a === 'invite' && b) { NX.go('home', { replace: true, silent: true }); inviteFlow(b); return route(NX.route()); }
    // overlay pages keep whatever is underneath alive (calls keep running)
    const pageName = a === 'settings' ? 'settings' : a === 'admin' ? 'admin' : (a === 's' && c === 'settings') ? 'serverSettings' : null;
    // Unsaved changes on the open page (browser Back, a link): it stays, its
    // save bar shakes, and the address goes back to it.
    if (page && page.name !== pageName && page.view.canLeave && !page.view.canLeave()) {
      NX.go(page.raw, { replace: true, silent: true });
      return;
    }
    if (pageName) {
      if (!current) show('home', ['home']);
      if (pageName === 'settings' && current?.name !== 'home' && current?.name !== 'dms') { document.body.classList.remove('ax-in-server'); show('home', ['home']); }
      openPage(pageName, r);
      NX.emit('ax-side');
      paintRail();
      return;
    }
    closePage();
    baseRoute = r.raw || 'home';
    // one sidebar everywhere; the server icon strip only shows inside a server
    document.body.classList.toggle('ax-in-server', a === 's' && !!b);
    if (a === 's' && b) show('server', r.parts, r);
    else if (a === 'dm' && b) show('dms', r.parts, r);
    else if (['feed', 'explore', 'saved', 'u', 'p', 'notifications', 'requests', 'snaps', 'blinks'].includes(a)) show('home', r.parts, r);
    else show('home', r.parts, r);
    paintRail();
    closeDrawer();
    if (NX.isNarrow() && a === 's' && !c) openDrawer();
  }
  function show(name, parts, r = NX.route()) {
    const view = NX.views[name];
    if (!view) return;
    if (current?.name !== name) {
      current?.view.leave?.();
      $('#sideView').innerHTML = '';
      $('#main').innerHTML = '';
      $('#app').classList.toggle('no-side', !!view.noSide);
      current = { name, view };
      view.enter($('#sideView'), $('#main'), parts, r);
    } else view.update?.(parts, r);
  }
  function openPage(name, r) {
    if (page?.name === name) { page.raw = r.raw; page.view.update?.(r.parts, r); return; }
    closePage(true);
    const view = NX.views[name];
    if (!view) return NX.go('home');
    NX.viewing = null;   // messages arriving behind the page aren't being read
    // your own settings open beside the sidebar (it stays usable); admin / server settings cover the screen
    const host = NX.h(`<div class="page${name === 'settings' ? ' ax-beside' : ''}" role="dialog" aria-modal="true"></div>`);
    document.body.appendChild(host);
    page = { name, view, host, raw: r.raw };
    view.enter(host, r.parts, r);
    if (name === 'settings') host.classList.add('ax-beside');   // pageShell resets the class list
  }
  function closePage(swap) {
    if (!page) return;
    page.view.leave?.();
    page.host.remove();
    page = null;
    if (!swap) NX.viewing = current?.view.viewingKey?.() || null;
  }
  NX.closePage = () => NX.go(baseRoute || 'home');
  NX.baseRoute = () => baseRoute;

  function globalKeys(e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); switcher(); return; }
    if (e.defaultPrevented) return;
    // Escape on a page goes through its close button, which checks for unsaved changes.
    if (e.key === 'Escape' && page && !NX.topModal() && !document.querySelector('.menu, .ucard, .emoji-pick, .lightbox')) { page.host.querySelector('.pg-close')?.click(); return; }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { current?.view.step?.(e.key === 'ArrowUp' ? -1 : 1); e.preventDefault(); }
    // typing anywhere goes to the composer
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && !page && !NX.topModal()
      && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && !document.activeElement?.isContentEditable) {
      const ta = $('#main .composer textarea');
      if (ta && !ta.disabled) ta.focus();
    }
  }

  /* ---------- dialogs ---------- */
  function addServerDialog() {
    const m = NX.modal({
      title: 'Add a server', sub: 'Your server is where you and your friends hang out.', center: true,
      body: `<button class="choice" data-k="create"><span class="c-ico"><i class="fa-solid fa-wand-magic-sparkles"></i></span><span><b>Create my own</b><small>Start fresh with text and voice channels.</small></span><i class="fa-solid fa-chevron-right chev"></i></button>
        <button class="choice" data-k="join"><span class="c-ico teal"><i class="fa-solid fa-right-to-bracket"></i></span><span><b>Join with an invite</b><small>Got a code or link from a friend?</small></span><i class="fa-solid fa-chevron-right chev"></i></button>`,
    });
    m.body.onclick = (e) => {
      const k = e.target.closest('[data-k]')?.dataset.k;
      if (!k) return;
      m.close();
      if (k === 'create') createServerDialog(); else joinServerDialog();
    };
  }
  NX.addServerDialog = addServerDialog;
  function createServerDialog() {
    let icon = null;
    const body = NX.h(`<div style="display:flex;flex-direction:column;gap:16px;align-items:center">
      <label class="upload-zone"><span class="uz-prev"><i class="fa-solid fa-camera"></i></span><input type="file" accept="image/*" hidden></label>
      <div class="field" style="width:100%"><label>Server name</label><input class="input" maxlength="100" value="${esc(P().nameOf(NX.me))}’s server"></div>
      <p class="hint">By creating a server you agree to be nice in it.</p></div>`);
    const prev = body.querySelector('.uz-prev');
    body.querySelector('input[type=file]').onchange = (e) => {
      icon = e.target.files[0]; if (!icon) return;
      prev.style.backgroundImage = `url("${URL.createObjectURL(icon)}")`; prev.innerHTML = '';
    };
    const m = NX.modal({
      title: 'Customize your server', sub: 'Give it a name and an icon. You can change both later.', center: true, body,
      foot: [{ label: 'Back', onClick: () => { addServerDialog(); } }, {
        label: 'Create', cls: 'btn-primary', primary: true, onClick: async () => {
          const name = body.querySelector('.input').value.trim();
          if (name.length < 2) { NX.toast('Server names need at least 2 characters.', { err: true }); return false; }
          const id = await NX.data.createServer(name, icon);
          return id ? true : false;
        },
      }],
    });
    body.querySelector('.input').addEventListener('keydown', (e) => { if (e.key === 'Enter') m.primary.click(); });
  }
  function joinServerDialog(prefill = '') {
    const body = NX.h(`<div class="field"><label>Invite code or link</label><input class="input" placeholder="a1b2c3d4 or https://…?invite=a1b2c3d4" value="${esc(prefill)}"><span class="hint">Invites look like <span class="mono">a1b2c3d4</span>.</span></div>`);
    const m = NX.modal({
      title: 'Join a server', sub: 'Enter an invite below to join an existing server.', center: true, body,
      foot: [{ label: 'Back', onClick: () => { addServerDialog(); } }, {
        label: 'Join server', cls: 'btn-primary', primary: true,
        onClick: async () => !!(await NX.data.joinServer(body.querySelector('input').value)),
      }],
    });
    body.querySelector('input').addEventListener('keydown', (e) => { if (e.key === 'Enter') m.primary.click(); });
  }
  NX.joinServerDialog = joinServerDialog;
  async function inviteFlow(code) {
    const { data } = await window.db.from('invites').select('server_id, servers(name,icon_url)').eq('code', code).maybeSingle();
    if (data && NX.data.server(data.server_id)) { NX.go('s/' + data.server_id); return; }
    joinServerDialog(code);
  }

  function newDmDialog() {
    const friends = NX.data.friendIds().map((id) => P().get(id)).filter(Boolean).sort((a, b) => P().nameOf(a).localeCompare(P().nameOf(b)));
    const picked = new Set();
    const body = NX.h(`<div style="display:flex;flex-direction:column;gap:12px">
      <input class="input" placeholder="Type the username of a friend">
      <div class="pick-list">${friends.length ? friends.map((f) => `<label class="pick-row" data-id="${esc(f.id)}" data-n="${esc((P().nameOf(f) + ' ' + f.username).toLowerCase())}">${P().avatar(f, 32, { presence: true })}<span class="grow"><b style="font-weight:600">${P().nameText(f)}</b> <small class="muted">${esc(f.username)}</small></span><input type="checkbox"></label>`).join('')
        : '<div class="empty" style="padding:20px"><p>You don’t have any friends yet. Add some from the Friends tab.</p></div>'}</div>
      <div class="field group-name hidden"><label>Group name (optional)</label><input class="input" maxlength="60" placeholder="The squad"></div></div>`);
    const go = () => {
      const ids = [...picked];
      if (!ids.length) { NX.toast('Pick at least one friend.', { err: true }); return false; }
      if (ids.length === 1) { NX.data.openDm(ids[0]); return true; }
      return NX.data.createGroup(body.querySelector('.group-name input').value.trim(), ids).then((id) => !!id);
    };
    const m = NX.modal({ title: 'New message', sub: 'Pick one friend for a chat, or several for a group chat.', body, foot: [{ label: 'Cancel' }, { label: 'Start chat', cls: 'btn-primary', primary: true, onClick: go }] });
    body.querySelector('input').addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      body.querySelectorAll('.pick-row').forEach((r) => { r.hidden = q && !r.dataset.n.includes(q); });
    });
    body.addEventListener('change', (e) => {
      const r = e.target.closest('.pick-row'); if (!r) return;
      if (e.target.checked) { if (picked.size >= 9) { e.target.checked = false; return NX.toast('Groups can have up to 10 people.', { err: true }); } picked.add(r.dataset.id); }
      else picked.delete(r.dataset.id);
      body.querySelector('.group-name').classList.toggle('hidden', picked.size < 2);
      m.primary.textContent = picked.size > 1 ? 'Create group chat' : 'Start chat';
    });
  }
  NX.newDmDialog = newDmDialog;

  /* Quick switcher: Ctrl/Cmd+K. Conversations, friends, servers, channels. */
  /* Search (Ctrl K, the sidebar search, the Home search button): people,
     chats, servers, channels and quick actions, grouped, with the matching
     letters highlighted. Full screen on phones. */
  function switcher() {
    if (document.querySelector('.sw-ov')) return;
    const D = NX.data;
    const av = (p) => P().avatar(p, 32, { halo: false, deco: false, presence: true });
    const tile = (icon, tint = '') => `<span class="sw-tile${tint ? ' ' + tint : ''}"><i class="fa-solid ${icon}"></i></span>`;
    const all = [];
    D.visibleDms().forEach((c, i) => all.push({
      g: 'People', t: D.dmTitle(c), sub: c.is_group ? NX.fmt.plural(c.people.length + 1, 'member') : '@' + (c.people[0]?.username || ''),
      icon: c.is_group ? tile('fa-user-group', 'acc') : c.people[0] ? av(c.people[0]) : tile('fa-ghost'), go: 'dm/' + c.id, unread: c.unread || 0, rank: i, keys: c.people.map((p) => p.username).join(' '),
    }));
    D.friendIds().forEach((id) => {
      const p = P().get(id);
      if (!p || D.dms.some((c) => !c.is_group && c.people[0]?.id === id)) return;
      all.push({ g: 'People', t: P().nameOf(p), sub: '@' + p.username, icon: av(p), fn: () => D.openDm(id), rank: 500, keys: p.username });
    });
    D.servers.forEach((s, i) => all.push({ g: 'Servers', t: s.name, sub: 'Server', icon: s.icon_url ? `<span class="sw-tile img"><img ${P().imgAttr(s.icon_url)} alt=""></span>` : `<span class="sw-tile srv">${esc(initials(s.name))}</span>`, go: 's/' + s.id, unread: s.unread ? 1 : 0, rank: i }));
    (NX.views.server?.knownChannels?.() || []).forEach((c) => all.push({ g: 'Channels', t: c.name, sub: D.server(c.server_id)?.name || '', icon: tile(c.type === 'voice' ? 'fa-volume-high' : 'fa-hashtag'), go: `s/${c.server_id}/${c.id}`, rank: 0 }));
    const actions = [
      { t: 'Add a friend', icon: tile('fa-user-plus', 'ok'), go: 'home/add', keys: 'friend request' },
      { t: 'Friends', icon: tile('fa-user-group'), go: 'home/online', keys: 'online pending blocked' },
      { t: 'Settings', icon: tile('fa-gear'), go: 'settings', keys: 'profile account appearance' },
      { t: 'Appearance', icon: tile('fa-palette'), go: 'settings/appearance', keys: 'theme classic glass accent' },
      { t: 'Create a server', icon: tile('fa-plus', 'ok'), fn: () => NX.addServerDialog(), keys: 'new' },
      { t: 'Join a server', icon: tile('fa-right-to-bracket'), fn: () => NX.joinServerDialog(), keys: 'invite' },
      { t: 'Weather forecast', icon: tile('fa-cloud-sun'), fn: () => { NX.go('home'); setTimeout(() => NX.weather?.open(), 300); }, keys: 'rain temperature' },
      ...(P().rank(NX.me) > 0 ? [{ t: 'Admin console', icon: tile('fa-shield-halved', 'acc'), go: 'admin', keys: 'staff' }] : []),
    ].map((x) => ({ ...x, g: 'Actions', sub: '' }));

    const ov = NX.h(`<div class="sw-ov" role="dialog" aria-modal="true" aria-label="Search"><div class="sw">
      <div class="sw-in"><i class="fa-solid fa-magnifying-glass"></i><input placeholder="Search people, servers and channels" autocomplete="off" spellcheck="false" enterkeyhint="go" aria-label="Search">
        ${NX.isTouch() ? '<button class="sw-cancel" type="button">Cancel</button>' : '<span class="kbd">Esc</span>'}</div>
      <div class="sw-list" role="listbox"></div>
      ${NX.isTouch() ? '' : '<div class="sw-foot"><span><span class="kbd">↑</span><span class="kbd">↓</span> move</span><span><span class="kbd">Enter</span> open</span><span><span class="kbd">Ctrl</span><span class="kbd">K</span> search anywhere</span></div>'}
    </div></div>`);
    const input = ov.querySelector('input'), list = ov.querySelector('.sw-list');
    let shown = [], sel = 0;
    const norm = (x) => String(x || '').toLowerCase();
    const mark = (text, q) => {
      if (!q) return esc(text);
      const i = norm(text).indexOf(q);
      return i < 0 ? esc(text) : esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length));
    };
    const score = (x, q) => {
      const t = norm(x.t), k = norm(x.sub + ' ' + (x.keys || ''));
      if (t.startsWith(q)) return 0;
      if (t.split(/\s+/).some((w) => w.startsWith(q))) return 1;
      if (t.includes(q)) return 2;
      if (k.includes(q)) return 3;
      return -1;
    };
    function paint() {
      const q = norm(input.value.trim()).replace(/^[@#]/, '');
      let groups;
      if (!q) {
        const unread = all.filter((x) => x.unread && x.g !== 'Channels');
        groups = [
          ['Unread', unread.slice(0, 5)],
          ['Recent', all.filter((x) => x.g === 'People' && !x.unread && x.rank < 500).slice(0, 5)],
          ['Servers', all.filter((x) => x.g === 'Servers' && !x.unread).slice(0, 4)],
          ['Quick actions', actions.slice(0, NX.isNarrow() ? 4 : 6)],
        ];
      } else {
        const hits = all.concat(actions).map((x) => ({ x, s: score(x, q) })).filter((h) => h.s >= 0).sort((a, b) => a.s - b.s || a.x.rank - b.x.rank);
        groups = ['People', 'Servers', 'Channels', 'Actions'].map((g) => [g, hits.filter((h) => h.x.g === g).slice(0, g === 'Channels' ? 6 : 5).map((h) => h.x)]);
      }
      groups = groups.filter(([, xs]) => xs.length);
      shown = groups.flatMap(([, xs]) => xs);
      sel = Math.min(sel, Math.max(0, shown.length - 1));
      let n = 0;
      list.innerHTML = shown.length ? groups.map(([g, xs]) => `<div class="sw-g">${g}</div>` + xs.map((x) => {
        const i = n++;
        return `<button type="button" role="option" class="sw-it${i === sel ? ' on' : ''}" data-i="${i}" aria-selected="${i === sel}">${x.icon}
          <span class="sw-t"><b>${mark(x.t, q)}</b>${x.sub ? `<small>${mark(x.sub, q)}</small>` : ''}</span>
          ${x.unread ? `<span class="sw-badge">${x.unread > 99 ? '99+' : x.unread}</span>` : '<i class="fa-solid fa-arrow-turn-down sw-enter"></i>'}</button>`;
      }).join('')).join('')
        : `<div class="sw-none"><i class="fa-solid fa-magnifying-glass"></i><b>Nothing called “${esc(input.value.trim())}”</b><span>Try a username, a server or a channel name.</span></div>`;
      list.querySelector('.sw-it.on')?.scrollIntoView({ block: 'nearest' });
    }
    const close = () => { document.removeEventListener('keydown', keys, true); ov.classList.remove('open'); setTimeout(() => ov.remove(), 160); };
    const pick = (x) => { if (!x) return; close(); if (x.go) NX.go(x.go); else x.fn(); closeDrawer(); };
    function keys(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (shown.length) { sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length; paint(); } }
      else if (e.key === 'Enter' && document.activeElement === input) { e.preventDefault(); pick(shown[sel]); }
    }
    input.addEventListener('input', () => { sel = 0; paint(); });
    list.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) pick(shown[+b.dataset.i]); });
    list.addEventListener('mousemove', (e) => { const b = e.target.closest('[data-i]'); if (b && +b.dataset.i !== sel) { sel = +b.dataset.i; list.querySelectorAll('.sw-it').forEach((x) => x.classList.toggle('on', +x.dataset.i === sel)); } });
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    ov.querySelector('.sw-cancel')?.addEventListener('click', close);
    document.addEventListener('keydown', keys, true);
    document.body.appendChild(ov);
    paint();
    requestAnimationFrame(() => ov.classList.add('open'));
    setTimeout(() => input.focus(), 30);
  }
  NX.switcher = switcher;

  /* ---------- go ---------- */
  NX.boot = boot;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
