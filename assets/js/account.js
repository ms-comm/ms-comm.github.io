/* =========================================================================
   MS Comm' — Espace client (phase 2, docs/PLAN_REFONTE.md)

   Browsing is anonymous. Taking bytes out of the gallery is not: any
   download opens the sign-in sheet, and the pending action is replayed
   once the visitor is signed in.

   Loaded on every public page. Injects the account control into the
   existing .topbar-inner and owns a single auth dialog.
   ========================================================================= */
(function () {
  'use strict';

  const API = (
    window.location.protocol === 'file:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === ''
  ) ? 'http://localhost:3000' : 'https://ms-comm-server.fly.dev';

  const state = {
    account: null,
    cachedAccount: null,
    cachedCounts: null,
    counts: null,
    dlTicket: null,
    accountToken: null,
    ticketAt: 0,
    favorites: new Set(),
    ready: false,
    profilePending: false,
    refreshPromise: null,
    pending: null,          /* action to replay after a successful sign-in */
    resetToken: ''
  };

  const listeners = new Set();
  const SESSION_PROFILE_KEY = 'mscomm_account_profile';

  function hydrateSessionProfile() {
    try {
      if (!localStorage.getItem('mscomm_account_token')) {
        localStorage.removeItem(SESSION_PROFILE_KEY);
        return;
      }
      state.profilePending = true;
      const cached = JSON.parse(localStorage.getItem(SESSION_PROFILE_KEY) || 'null');
      if (!cached || !cached.account || !cached.account.id) return;
      state.cachedAccount = cached.account;
      state.cachedCounts = cached.counts || null;
      state.profilePending = false;
    } catch (_) { /* storage disabled or cache malformed: normal refresh */ }
  }

  function saveSessionProfile(account, counts) {
    try {
      if (!account) {
        localStorage.removeItem(SESSION_PROFILE_KEY);
        state.cachedAccount = null;
        state.cachedCounts = null;
        state.profilePending = false;
        return;
      }
      const safeAccount = {
        id: account.id,
        firstName: account.firstName || '',
        lastName: account.lastName || '',
        displayName: account.displayName || '',
        email: account.email || ''
      };
      const safeCounts = counts ? {
        favorites: Number(counts.favorites) || 0,
        albums: Number(counts.albums) || 0,
        photosBought: Number(counts.photosBought) || 0
      } : null;
      state.cachedAccount = safeAccount;
      state.cachedCounts = safeCounts;
      state.profilePending = false;
      localStorage.setItem(SESSION_PROFILE_KEY, JSON.stringify({ account: safeAccount, counts: safeCounts }));
    } catch (_) { /* profile cache is only a visual optimization */ }
  }
  function emit() {
    /* The header shows live counters (favourites), so any state change has to
       repaint it, not just notify page listeners. */
    render();
    listeners.forEach(fn => { try { fn(state); } catch (_) {} });
  }

  /* Shared authenticated request for account-scoped pages. GitHub Pages and
     the API are cross-site, so the session cookie may be omitted; always add
     the persisted bearer token when available. */
  async function request(pathname, options) {
    const opts = Object.assign({ credentials: 'include' }, options || {});
    const storedToken = state.accountToken || (function () {
      try { return localStorage.getItem('mscomm_account_token') || ''; } catch (_) { return ''; }
    })();
    if (storedToken) {
      opts.headers = Object.assign({ Authorization: 'Bearer ' + storedToken }, opts.headers || {});
    }
    /* Visitor id: lets the server tie this account to the anonymous journey
       recorded before sign-in (docs/tracking.md). */
    const vid = (window.MSTrack && window.MSTrack.vid) || (function () { try { return localStorage.getItem('ms_vid'); } catch (_) { return null; } })();
    if (vid) opts.headers = Object.assign({ 'X-MS-Vid': vid }, opts.headers || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    return fetch(API + pathname, opts);
  }

  async function api(pathname, options) {
    const res = await request(pathname, options);
    let data = null;
    try { data = await res.json(); } catch (_) {}
    return { ok: res.ok, status: res.status, data: data || {} };
  }

  /* ── Session ─────────────────────────────────────────────────────────── */

  function applySession(data) {
    state.account  = (data && data.account) || null;
    state.counts   = (data && data.counts) || null;
    state.dlTicket = (data && data.dlTicket) || null;
    if (data && data.accountToken) {
      state.accountToken = data.accountToken;
      try { localStorage.setItem('mscomm_account_token', data.accountToken); } catch (_) {}
    } else if (!state.account) {
      state.accountToken = null;
      try { localStorage.removeItem('mscomm_account_token'); } catch (_) {}
    }
    saveSessionProfile(state.account, state.counts);
    state.ticketAt = state.dlTicket ? Date.now() : 0;
    if (!state.account) state.favorites = new Set();
    if (state.account && window.MSTrack) window.MSTrack.identify(state.account.id);
    render();
    emit();
  }

  async function refresh() {
    const pending = (async () => {
      const r = await api('/api/account/me');
      /* Only a confirmed 401/empty account logs the visitor out. A transient
         5xx or network failure must not erase the 30-day bearer fallback. */
      if (r.ok) applySession(r.data);
      else if (r.status === 401) applySession(null);
      state.ready = true;
      if (state.account) loadFavorites();
      return state.account;
    })();
    state.refreshPromise = pending;
    try { return await pending; }
    finally { if (state.refreshPromise === pending) state.refreshPromise = null; }
  }

  /* The ticket authorises browser-initiated downloads across the
     GitHub Pages / Fly origin boundary. It lives 10 minutes server-side;
     refresh it at 8 so a long gallery session never hands out a dead one. */
  async function downloadTicket() {
    if (!state.account) return null;
    if (state.dlTicket && Date.now() - state.ticketAt < 8 * 60 * 1000) return state.dlTicket;
    const r = await api('/api/account/download-ticket');
    if (r.ok && r.data.dlTicket) {
      state.dlTicket = r.data.dlTicket;
      state.ticketAt = Date.now();
    }
    return state.dlTicket;
  }

  /** Append the ticket to a download URL. Returns null when signed out. */
  async function signDownloadUrl(url) {
    const ticket = await downloadTicket();
    if (!ticket) return null;
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'dlTicket=' + encodeURIComponent(ticket);
  }

  /* ── Favorites ───────────────────────────────────────────────────────── */

  async function loadFavorites() {
    const r = await api('/api/account/favorites');
    if (r.ok) {
      state.favorites = new Set(r.data.ids || []);
      emit();
    }
    return state.favorites;
  }

  function isFavorite(photoId) { return state.favorites.has(photoId); }

  async function toggleFavorite(photoId) {
    const signedIn = await requireAccount({
      eyebrow: 'Favoris',
      title: 'Enregistrer cette photo',
      message: 'Créez votre espace pour retrouver vos photos favorites à chaque visite.',
      replay: () => toggleFavorite(photoId)
    });
    if (!signedIn) return null;

    if (state.favorites.has(photoId)) {
      state.favorites.delete(photoId); emit();
      const r = await api('/api/account/favorites/' + encodeURIComponent(photoId), { method: 'DELETE' });
      if (!r.ok) { state.favorites.add(photoId); emit(); }
      return false;
    }
    state.favorites.add(photoId); emit();
    const r = await api('/api/account/favorites', { method: 'POST', body: { photoId } });
    if (!r.ok) { state.favorites.delete(photoId); emit(); }
    return true;
  }

  function logEvent(type, extra) {
    if (!state.account) return;
    api('/api/account/events', { method: 'POST', body: Object.assign({ type }, extra || {}) })
      .catch(() => {});
  }

  /* ── Auth dialog ─────────────────────────────────────────────────────── */

  let dialog = null;
  let mode = 'login';

  function buildDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('div');
    dialog.className = 'acct-overlay';
    dialog.id = 'acct-overlay';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'acct-title');
    dialog.innerHTML = [
      '<div class="acct-sheet">',
      '  <button class="acct-close" type="button" aria-label="Fermer">',
      '    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
      '  </button>',
      '  <p class="acct-reason" id="acct-reason"></p>',
      '  <h2 class="acct-title" id="acct-title">Mon espace</h2>',
      '  <p class="acct-sub" id="acct-sub">Retrouvez vos favoris, vos téléchargements et vos commandes.</p>',
      '  <div class="acct-tabs" role="tablist">',
      '    <button class="acct-tab is-on" type="button" data-mode="login" role="tab" aria-selected="true">Se connecter</button>',
      '    <button class="acct-tab" type="button" data-mode="register" role="tab" aria-selected="false">Créer un compte</button>',
      '  </div>',
      '  <form class="acct-form" novalidate>',
      '    <div class="acct-row acct-names">',
      '      <label class="acct-field"><span>Prénom</span><input name="firstName" type="text" autocomplete="given-name" /></label>',
      '      <label class="acct-field"><span>Nom</span><input name="lastName" type="text" autocomplete="family-name" /></label>',
      '    </div>',
      '    <label class="acct-field"><span>Adresse e-mail</span>',
      '      <input name="email" type="email" autocomplete="email" required placeholder="vous@exemple.fr" /></label>',
      '    <label class="acct-field"><span>Mot de passe</span>',
      '      <span class="acct-password-wrap"><input name="password" type="password" autocomplete="current-password" required placeholder="••••••••••" />',
      '      <button class="acct-password-toggle" type="button" data-password-toggle aria-label="Afficher le mot de passe" aria-pressed="false">',
      '        <svg class="password-eye password-eye-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/></svg>',
      '        <svg class="password-eye password-eye-closed" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.3A11.6 11.6 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-3.1 3.9M6.2 6.2C3.5 8 2 12 2 12s3.5 7 10 7c1.4 0 2.7-.3 3.8-.8"/></svg>',
      '      </button></span></label>',
      '    <label class="acct-remember"><input type="checkbox" name="remember" checked /> <span>Rester connecté pendant 30 jours</span></label>',
      '    <button type="button" class="acct-link acct-forgot-link" id="acct-forgot-link">Mot de passe oublié ?</button>',
      '    <p class="acct-hint" id="acct-hint">10 caractères minimum.</p>',
      '    <label class="acct-optin" id="acct-optin"><input type="checkbox" name="marketingOptIn" />',
      '      <span>J\'accepte de recevoir les actualités et offres de MS Comm\' par e-mail.</span></label>',
      '    <p class="acct-error" id="acct-error" role="alert"></p>',
      '    <button class="acct-submit" type="submit"><span>Se connecter</span></button>',
      '  </form>',
      '  <p class="acct-switch"><span id="acct-switch-text">Pas encore de compte ?</span> <button type="button" class="acct-link" id="acct-switch-btn">Créer un compte</button></p>',
      '</div>'
    ].join('');
    document.body.appendChild(dialog);

    dialog.querySelector('[data-password-toggle]').addEventListener('click', e => {
      const button = e.currentTarget;
      const input = dialog.querySelector('[name=password]');
      const visible = input.type === 'text';
      input.type = visible ? 'password' : 'text';
      button.setAttribute('aria-pressed', visible ? 'false' : 'true');
      button.setAttribute('aria-label', visible ? 'Afficher le mot de passe' : 'Masquer le mot de passe');
    });

    dialog.addEventListener('click', e => { if (e.target === dialog) closeDialog(); });
    dialog.querySelector('.acct-close').addEventListener('click', closeDialog);
    dialog.querySelectorAll('.acct-tab').forEach(btn => {
      btn.addEventListener('click', () => setMode(btn.dataset.mode));
    });
    dialog.querySelector('#acct-switch-btn').addEventListener('click', () => {
      setMode(mode === 'login' ? 'register' : 'login');
    });
    dialog.querySelector('#acct-forgot-link').addEventListener('click', () => setMode('forgot'));
    dialog.querySelector('.acct-form').addEventListener('submit', onSubmit);
    return dialog;
  }

  function setMode(next) {
    mode = ['register', 'forgot', 'reset'].includes(next) ? next : 'login';
    const d = buildDialog();
    const recovery = mode === 'forgot' || mode === 'reset';
    const reset = mode === 'reset';
    d.querySelectorAll('.acct-tab').forEach(b => {
      const on = b.dataset.mode === mode;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    d.querySelector('.acct-tabs').style.display = recovery ? 'none' : '';
    d.querySelector('.acct-names').style.display = mode === 'register' ? '' : 'none';
    d.querySelector('[name=password]').closest('.acct-field').style.display = (mode === 'login' || mode === 'register' || reset) ? '' : 'none';
    d.querySelector('.acct-remember').style.display = mode === 'login' ? '' : 'none';
    d.querySelector('#acct-forgot-link').style.display = mode === 'login' ? '' : 'none';
    d.querySelector('#acct-hint').style.display  = (mode === 'register' || reset) ? '' : 'none';
    /* Consent is only ever asked at sign-up. Showing it on sign-in would ask
       an existing account to re-consent on every login. */
    d.querySelector('#acct-optin').style.display = mode === 'register' ? '' : 'none';
    d.querySelector('.acct-submit span').textContent = mode === 'register'
      ? 'Créer mon espace'
      : mode === 'forgot' ? 'Recevoir le lien'
      : mode === 'reset' ? 'Enregistrer le nouveau mot de passe'
      : 'Se connecter';
    d.querySelector('[name=password]').setAttribute('autocomplete', mode === 'login' ? 'current-password' : 'new-password');
    d.querySelector('#acct-hint').textContent = reset
      ? '10 caractères minimum. Choisissez un mot de passe inédit.'
      : '10 caractères minimum.';
    d.querySelector('#acct-switch-text').textContent = mode === 'register'
      ? 'Vous avez déjà un compte ?'
      : (mode === 'forgot' || mode === 'reset') ? 'Vous préférez vous connecter ?'
      : 'Pas encore de compte ?';
    d.querySelector('#acct-switch-btn').textContent = mode === 'register' || recovery ? 'Se connecter' : 'Créer un compte';
    if (mode === 'forgot' || mode === 'reset') {
      d.querySelector('#acct-title').textContent = mode === 'forgot'
        ? 'Recevoir un lien sécurisé' : 'Choisir un nouveau mot de passe';
      d.querySelector('#acct-sub').textContent = mode === 'forgot'
        ? 'Saisissez votre e-mail. Si un compte existe, nous vous enverrons un lien de réinitialisation.'
        : 'Ce lien est valable une heure et ne peut être utilisé qu’une seule fois.';
    }
    d.querySelector('#acct-error').textContent = '';
    d.querySelector('#acct-error').classList.remove('is-ok');
  }

  let lastFocus = null;

  function openDialog(opts) {
    const o = opts || {};
    const d = buildDialog();
    lastFocus = document.activeElement;
    if (window.MSTrack) window.MSTrack.event('account_open', { mode: o.mode || 'login', reason: o.eyebrow || '' });
    /* The eyebrow carries the trigger ("Téléchargement"), the title carries
       the ask. Repeating the same sentence twice was pure noise. */
    const reason = d.querySelector('#acct-reason');
    reason.textContent = o.eyebrow || '';
    reason.style.display = o.eyebrow ? '' : 'none';
    d.querySelector('#acct-title').textContent = o.title || 'Mon espace';
    d.querySelector('#acct-sub').textContent = o.message
      || 'Retrouvez vos favoris, vos téléchargements et vos commandes.';
    /* Someone stopped mid-download is trying to come back, not to enrol:
       default to sign-in, with account creation one tap away. */
    setMode(o.mode || 'login');
    d.classList.add('is-open');
    document.body.classList.add('acct-locked');
    setTimeout(() => {
      const f = mode === 'reset' ? d.querySelector('[name=password]') : d.querySelector('[name=email]');
      if (f) f.focus();
    }, 60);
    document.addEventListener('keydown', onKeydown);
  }

  function closeDialog() {
    if (!dialog) return;
    dialog.classList.remove('is-open');
    document.body.classList.remove('acct-locked');
    document.removeEventListener('keydown', onKeydown);
    if (state.pending && state.pending.reject) state.pending.reject();
    state.pending = null;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function onKeydown(e) {
    if (e.key === 'Escape') { closeDialog(); return; }
    if (e.key !== 'Tab' || !dialog) return;
    const focusables = dialog.querySelectorAll('button, input, [href]');
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  async function onSubmit(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const btn  = form.querySelector('.acct-submit');
    const err  = form.querySelector('#acct-error');
    const submitMode = mode;
    const data = {
      email: form.email.value.trim()
    };
    if (submitMode === 'login' || submitMode === 'register') {
      data.password = form.password.value;
      data.remember = !!form.remember.checked;
    }
    if (submitMode === 'register') {
      data.firstName = form.firstName.value.trim();
      data.lastName  = form.lastName.value.trim();
      /* Opt-in: unticked by default, sent explicitly so the stored value is a
         real choice and not an absence of data. */
      data.marketingOptIn = !!form.marketingOptIn.checked;
    }
    if (submitMode === 'reset') {
      data.token = state.resetToken;
      data.newPassword = form.password.value;
    }
    err.textContent = '';
    btn.disabled = true;
    btn.classList.add('is-busy');
    try {
      const endpoint = submitMode === 'forgot' ? '/api/account/forgot-password'
        : submitMode === 'reset' ? '/api/account/reset-password'
        : '/api/account/' + submitMode;
      const r = await api(endpoint, { method: 'POST', body: data });
      if (!r.ok) {
        err.textContent = r.data.error || 'Une erreur est survenue. Réessayez.';
        return;
      }
      if (submitMode === 'forgot') {
        dialog.querySelector('#acct-sub').textContent = r.data.message || 'Si un compte correspond à cette adresse, consultez votre boîte mail.';
        err.classList.add('is-ok');
        err.textContent = 'Vérifiez aussi vos courriers indésirables.';
        return;
      }
      if (submitMode === 'reset') {
        state.resetToken = '';
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('reset');
          window.history.replaceState({}, '', url.href);
        } catch (_) {}
        setMode('login');
        dialog.querySelector('#acct-error').classList.add('is-ok');
        dialog.querySelector('#acct-error').textContent = r.data.message || 'Mot de passe mis à jour. Vous pouvez vous connecter.';
        form.password.value = '';
        return;
      }
      applySession(r.data);
      await loadFavorites();
      const pending = state.pending;
      state.pending = null;
      dialog.classList.remove('is-open');
      document.body.classList.remove('acct-locked');
      document.removeEventListener('keydown', onKeydown);
      form.reset();
      toast(submitMode === 'register' ? 'Espace créé. Bienvenue !' : 'Vous êtes connecté.');
      if (pending && pending.resolve) pending.resolve(true);
    } catch (_) {
      err.textContent = 'Serveur injoignable. Réessayez dans un instant.';
    } finally {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      if (submitMode !== 'forgot' && submitMode !== 'reset') err.classList.remove('is-ok');
    }
  }

  /**
   * Gate an action behind an account.
   * Resolves true when already signed in or after a successful sign-in,
   * false when the visitor closes the sheet.
   */
  function requireAccount(opts) {
    if (state.account) return Promise.resolve(true);
    if (state.cachedAccount && !state.ready && state.refreshPromise) {
      return state.refreshPromise.then(() => state.account ? true : requireAccount(opts));
    }
    return new Promise(resolve => {
      state.pending = { resolve, reject: () => resolve(false) };
      openDialog(opts || {});
    });
  }

  async function logout() {
    await api('/api/account/logout', { method: 'POST' });
    applySession(null);
    toast('Vous êtes déconnecté.');
  }

  /* ── Toast ───────────────────────────────────────────────────────────── */

  let toastEl = null, toastTimer = null;
  function toast(message) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'acct-toast';
      toastEl.setAttribute('role', 'status');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-on'), 3200);
  }

  /* ── Header control ──────────────────────────────────────────────────── */

  const MENU = [
    /* Les trois facettes de l'espace pointent vers le MEME onglet de la
       galerie, ouvert sur la bonne section. */
    { href: 'photos.html?view=favorites', label: 'Mes favoris', key: 'favorites' },
    { href: 'photos.html?view=albums_partages', label: 'Mes albums partagés', key: 'albums' },
    { href: 'photos.html?view=purchased', label: 'Mes achats', key: 'orders' },
    { href: 'compte.html#profil',    label: 'Mes informations' }
  ];

  function mount() {
    const host = document.querySelector('.topbar-inner');
    if (!host || document.getElementById('acct-control')) return;
    const cta = host.querySelector('.nav-cta');
    const actionRow = cta && cta.parentNode;
    if (actionRow) actionRow.classList.add('nav-actions');
    const wrap = document.createElement('div');
    wrap.className = 'acct-control';
    wrap.id = 'acct-control';
    /* Placed right AFTER the quote CTA, at the far right of the row. The
       final order is: Demander un devis, FR/EN, Mon espace — the language
       switcher re-anchors itself just before this control (see i18n.js). */
    if (cta && cta.parentNode) cta.parentNode.insertBefore(wrap, cta.nextSibling);
    else host.appendChild(wrap);
    render();
    /* The FR/EN switcher anchors itself just before this control. It is
       built by i18n.js before we mount, so it must be re-placed now. */
    if (typeof window.msPositionLangSwitch === 'function') {
      window.msPositionLangSwitch();
    }
  }

  function initials(account) {
    const a = (account.firstName || '').trim();
    const b = (account.lastName || '').trim();
    if (a || b) return ((a[0] || '') + (b[0] || '')).toUpperCase();
    return (account.email || '?')[0].toUpperCase();
  }

  function render() {
    const wrap = document.getElementById('acct-control');
    if (!wrap) return;

    const displayAccount = state.account || state.cachedAccount;
    if (!displayAccount) {
      if (state.profilePending) {
        wrap.innerHTML =
          '<span class="acct-trigger is-pending" role="status" aria-live="polite">' +
          '  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">' +
          '    <circle cx="12" cy="12" r="9" stroke-dasharray="42 16" />' +
          '  </svg>' +
          '  <span>Chargement de votre espace…</span></span>';
        return;
      }
      wrap.innerHTML =
        '<button class="acct-trigger" type="button" id="acct-signin">' +
        '  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">' +
        '    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' +
        '  <span>Mon espace</span></button>';
      wrap.querySelector('#acct-signin').addEventListener('click', () => openDialog({}));
      return;
    }

    const name = displayAccount.firstName || displayAccount.displayName || 'Mon espace';
    const c = state.counts || state.cachedCounts || {};
    wrap.innerHTML = [
      '<button class="acct-trigger is-in' + (state.account ? '' : ' is-pending') + '" type="button" id="acct-menu-btn" aria-haspopup="menu" aria-expanded="false">',
      '  <span class="acct-avatar" aria-hidden="true">' + initials(displayAccount) + '</span>',
      '  <span class="acct-name">' + escapeHtml(name) + '</span>',
      '</button>',
      '<div class="acct-menu" id="acct-menu" role="menu" hidden>',
      '  <div class="acct-menu-head">',
      '    <strong>' + escapeHtml(displayAccount.displayName || displayAccount.email) + '</strong>',
      '    <span>' + escapeHtml(displayAccount.email) + '</span>',
      '  </div>',
      '  <div class="acct-menu-stats">',
      '    <a href="photos.html?view=favorites"><b>' + (state.favorites.size || c.favorites || 0) + '</b><span>Favoris</span></a>',
      '    <a href="photos.html?view=albums_partages"><b>' + (c.albums || 0) + '</b><span>Albums</span></a>',
      '    <a href="photos.html?view=purchased"><b>' + (c.photosBought || 0) + '</b><span>Photos</span></a>',
      '  </div>',
      MENU.map(m => '<a role="menuitem" href="' + m.href + '">' + m.label + '</a>').join(''),
      '  <button role="menuitem" type="button" id="acct-logout">Se déconnecter</button>',
      '</div>'
    ].join('');

    const btn  = wrap.querySelector('#acct-menu-btn');
    const menu = wrap.querySelector('#acct-menu');
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const open = !menu.hidden;
      menu.hidden = open;
      btn.setAttribute('aria-expanded', open ? 'false' : 'true');
    });
    wrap.querySelector('#acct-logout').addEventListener('click', () => { menu.hidden = true; logout(); });
    document.addEventListener('click', () => {
      if (menu && !menu.hidden) { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, ch => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    ));
  }

  /* Password visibility is an explicit, labelled control rather than a
     browser-dependent affordance. Static account forms use the same helper. */
  function bindPasswordToggles(root) {
    (root || document).querySelectorAll('[data-password-toggle]').forEach(button => {
      if (button.dataset.bound === 'true') return;
      const input = button.closest('.acct-password-wrap')?.querySelector('input');
      if (!input) return;
      button.dataset.bound = 'true';
      button.addEventListener('click', () => {
        const visible = input.type === 'text';
        input.type = visible ? 'password' : 'text';
        button.setAttribute('aria-pressed', visible ? 'false' : 'true');
        button.setAttribute('aria-label', visible ? 'Afficher le mot de passe' : 'Masquer le mot de passe');
      });
    });
  }

  /* Le serveur revoque les anciens jetons apres un changement de mot de
     passe et renvoie le nouveau : il remplace celui qui est stocke. */
  function setAccountToken(token) {
    if (!token) return;
    state.accountToken = token;
    try { localStorage.setItem('mscomm_account_token', token); } catch (_) {}
  }

  /* ── Verification de l'adresse e-mail ─────────────────────────────────
     Lien recu par e-mail : compte.html?verify=<token>. */
  async function verifyEmail(token) {
    const r = await api('/api/account/verify-email', { method: 'POST', body: { token } });
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('verify');
      window.history.replaceState({}, '', url.href);
    } catch (_) {}
    toast(r.ok
      ? (r.data.message || 'Adresse e-mail confirmée.')
      : (r.data.error || 'Lien de confirmation invalide ou expiré.'));
    if (r.ok) await refresh().catch(() => {});
    return r;
  }

  async function resendVerification() {
    return api('/api/account/resend-verification', { method: 'POST' });
  }

  /* ── Boot ────────────────────────────────────────────────────────────── */

  function boot() {
    bindPasswordToggles(document);
    hydrateSessionProfile();
    mount();
    refresh().catch(() => { state.ready = true; });
    try {
      const token = new URL(window.location.href).searchParams.get('reset');
      if (token) {
        state.resetToken = token;
        openDialog({ mode: 'reset', eyebrow: 'Sécurité du compte' });
      }
    } catch (_) { /* malformed URL: normal sign-in remains available */ }
    try {
      const verify = new URL(window.location.href).searchParams.get('verify');
      if (verify) verifyEmail(verify).catch(() => {});
    } catch (_) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.MSAccount = {
    get account()   { return state.account; },
    get counts()    { return state.counts; },
    get favorites() { return state.favorites; },
    isSignedIn: () => !!state.account,
    refresh, requireAccount, openDialog, logout,
    signDownloadUrl, downloadTicket, request,
    setAccountToken, verifyEmail, resendVerification,
    loadFavorites, isFavorite, toggleFavorite,
    logEvent, toast,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    API
  };
})();
