/** Public guest reference only. Reading or copying never changes a match or a player profile. */
'use strict';
(function (root) {
  function createSearchState(locale, value = '') {
    let current = locale;
    const saved = { [locale]: value };
    return { input(value) { saved[current] = value; }, change(next, value) {
      saved[current] = value;
      const carry = next === 'en-US' && /\p{Script=Han}/u.test(value) ? '' : value;
      current = next;
      return saved[next] ?? carry;
    } };
  }
  function returnPath(search) { return new URLSearchParams(search).get('from') === 'mobile' ? '/m/' : '/'; }
  function canReturnToPrevious(referrer, origin, target) {
    try { const url = new URL(referrer); return url.origin === origin && url.pathname === target; } catch (_) { return false; }
  }
  function mount(doc = root.document, cast = root.AICast, i18n = root.I18N, env = root) {
    const book = doc.querySelector('.cast-book');
    if (!book || !cast || !i18n) return null;
    const grid = doc.getElementById('cast-grid'), status = doc.getElementById('cast-status');
    const search = doc.getElementById('cast-search'), empty = doc.getElementById('cast-empty');
    const detailRoot = doc.getElementById('cast-detail'), back = doc.getElementById('cast-back');
    const query = new URLSearchParams(env.location.search);
    const target = query.get('lang');
    if (['en-US', 'zh-CN'].includes(target)) i18n.setLang(target, doc, { source: 'reference' });
    if (['sm', 'std', 'lg'].includes(query.get('font'))) doc.documentElement.dataset.prefFont = query.get('font');
    if (['0', '1'].includes(query.get('motion'))) doc.documentElement.dataset.prefMotion = query.get('motion');
    const searchState = createSearchState(i18n.getLocale(), search.value);
    const cards = [], bindings = [];
    const bind = (node, value, attr) => bindings.push(() => {
      const next = value(); if (attr) node.setAttribute(attr, next); else node.textContent = next;
    });
    const text = (key, vars) => i18n.t('cast.' + key, vars);
    let detail = null, copyEpoch = 0, disposed = false;
    const panelToken = query.get('panel');
    const embedded = env.parent && env.parent !== env && /^[A-Za-z0-9-]{8,80}$/.test(panelToken || '');
    const notify = (type, extra = {}) => { if (embedded) env.parent.postMessage({ type, token: panelToken, ...extra }, env.location.origin); };
    if (embedded) book.setAttribute('data-embedded', 'true');
    const path = returnPath(env.location.search);
    back.href = path;
    const goBack = event => {
      if (embedded && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0) {
        event.preventDefault(); if (detail) closeDetail(); else notify('ww-cast-close'); return;
      }
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0
        && env.history.length > 1 && canReturnToPrevious(doc.referrer, env.location.origin, path)) {
        event.preventDefault(); env.history.back();
      }
    };
    back.addEventListener('click', goBack);
    async function copyName(index, profile) {
      const p = cast.displayProfile(profile, i18n.getLocale()), name = [p.name, ...p.aliases][index];
      const ticket = ++copyEpoch;
      status.textContent = '';
      try {
        if (!env.navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await env.navigator.clipboard.writeText(name);
        if (!disposed && ticket === copyEpoch) status.textContent = text('copied', { name });
      } catch (_) {
        if (!disposed && ticket === copyEpoch) status.textContent = text('copyFailed', { name });
      }
    }
    function closeDetail() {
      if (!detail) return;
      const previous = detail;
      detail = null; ++copyEpoch; status.textContent = '';
      notify('ww-cast-detail', { open: false });
      doc.removeEventListener('keydown', previous.onKey); previous.backdrop.remove();
      previous.background.forEach(([node, inert]) => { node.inert = inert; });
      book.style.overflow = previous.overflow;
      doc.body.style.overflow = previous.bodyOverflow;
      if (previous.previousFocus?.isConnected) previous.previousFocus.focus({ preventScroll: true });
    }
    function openDetail(profile) {
      closeDetail();
      const previousFocus = doc.activeElement;
      const background = [...book.children].filter(node => node !== detailRoot).map(node => [node, node.inert]);
      background.forEach(([node]) => { node.inert = true; });
      const overflow = book.style.overflow, bodyOverflow = doc.body.style.overflow;
      doc.body.style.overflow = 'hidden';
      const backdrop = doc.createElement('div'); backdrop.className = 'cast-detail-backdrop';
      const dialog = doc.createElement('section'); dialog.className = 'cast-detail';
      dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'cast-detail-title');
      const header = doc.createElement('header'); header.className = 'cast-detail-header';
      const title = doc.createElement('h2'); title.id = 'cast-detail-title';
      const close = doc.createElement('button'); close.type = 'button'; close.className = 'btn ghost cast-detail-close';
      close.addEventListener('click', closeDetail); header.append(title, close);
      const body = doc.createElement('div'); body.className = 'cast-detail-body';
      const image = doc.createElement('img'); image.src = profile.src; image.width = 384; image.height = 384;
      const copy = doc.createElement('div'); copy.className = 'cast-detail-copy';
      const eyebrow = doc.createElement('p'); eyebrow.className = 'ng-inscription';
      const caption = doc.createElement('p'); caption.className = 'cast-detail-caption';
      const disclaimer = doc.createElement('p'); disclaimer.className = 'cast-detail-note';
      const styleLabel = doc.createElement('h3'), style = doc.createElement('p');
      const aliasesLabel = doc.createElement('h3'), aliases = doc.createElement('div'); aliases.className = 'cast-detail-aliases';
      const buttons = [profile.name, ...profile.aliases].map((_, index) => {
        const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn ghost';
        button.addEventListener('click', () => copyName(index, profile)); aliases.appendChild(button); return button;
      });
      function paint() {
        const p = cast.displayProfile(profile, i18n.getLocale());
        title.textContent = p.name; close.textContent = text('close'); image.alt = text('portrait', { name: p.name });
        eyebrow.textContent = text('register'); caption.textContent = p.caption; disclaimer.textContent = text('disclaimer');
        styleLabel.textContent = p.personaName ? text('style') + ' · ' + p.personaName : text('style'); style.textContent = p.style || p.caption;
        aliasesLabel.textContent = text('aliases');
        [p.name, ...p.aliases].forEach((name, index) => { buttons[index].textContent = name; buttons[index].title = text('copy', { name }); });
      }
      const onKey = event => {
        if (event.key === 'Escape') { event.preventDefault(); closeDetail(); return; }
        if (event.key !== 'Tab') return;
        const focusable = [close, ...buttons];
        if (event.shiftKey && doc.activeElement === close) { event.preventDefault(); focusable.at(-1).focus(); }
        else if (!event.shiftKey && doc.activeElement === focusable.at(-1)) { event.preventDefault(); close.focus(); }
        else if (!dialog.contains(doc.activeElement)) { event.preventDefault(); close.focus(); }
      };
      copy.append(eyebrow, caption, disclaimer, styleLabel, style, aliasesLabel, aliases);
      body.append(image, copy); dialog.append(header, body); backdrop.appendChild(dialog); detailRoot.appendChild(backdrop);
      backdrop.addEventListener('click', event => { if (event.target === backdrop) closeDetail(); });
      detail = { backdrop, dialog, body, paint, onKey, previousFocus, background, overflow, bodyOverflow };
      doc.addEventListener('keydown', onKey); paint(); close.focus({ preventScroll: true });
      notify('ww-cast-detail', { open: true });
    }
    for (const profile of cast.PORTRAITS) {
      const card = doc.createElement('article'); card.className = 'cast-card';
      const image = doc.createElement('img'); image.src = profile.src; image.className = 'cast-photo';
      image.width = 384; image.height = 384; image.loading = 'lazy'; image.decoding = 'async';
      const copy = doc.createElement('div'); copy.className = 'cast-copy';
      const title = doc.createElement('h2'), caption = doc.createElement('p'); caption.className = 'cast-caption';
      const button = doc.createElement('button'); button.className = 'cast-view'; button.type = 'button';
      button.addEventListener('click', () => openDetail(profile));
      const display = () => cast.displayProfile(profile, i18n.getLocale());
      bind(title, () => display().name); bind(caption, () => display().caption);
      bind(image, () => text('portrait', { name: display().name }), 'alt');
      bind(button, () => text('view')); bind(button, () => text('viewAria', { name: display().name }), 'aria-label');
      copy.append(title, caption, button); card.append(image, copy); grid.appendChild(card);
      const en = cast.displayProfile(profile, 'en-US');
      cards.push({ card, haystack: [profile.name, ...profile.aliases, profile.caption, en.name, ...en.aliases, en.caption, en.personaName, en.personaTag, en.style].join(' ').toLocaleLowerCase() });
    }
    function filter() {
      const query = search.value.trim().toLocaleLowerCase();
      let visible = 0;
      for (const entry of cards) { entry.card.hidden = !entry.haystack.includes(query); if (!entry.card.hidden) visible++; }
      empty.hidden = visible !== 0;
    }
    function input() { searchState.input(search.value); filter(); }
    function paint(event) {
      ++copyEpoch; status.textContent = '';
      if (event) search.value = searchState.change(i18n.getLocale(), search.value);
      const position = detail?.body.scrollTop;
      bindings.forEach(apply => apply()); detail?.paint();
      if (detail) detail.body.scrollTop = position;
      i18n.applyI18n(doc); filter();
    }
    search.addEventListener('input', input); doc.addEventListener('ww:languagechange', paint);
    const message = event => {
      if (!embedded || event.origin !== env.location.origin || event.source !== env.parent || event.data?.token !== panelToken) return;
      if (event.data.type === 'ww-cast-dismiss-detail') { closeDetail(); notify('ww-cast-detail', { open: false }); }
    };
    if (embedded) env.addEventListener('message', message);
    paint(); book.hidden = false; notify('ww-cast-ready');
    return { close: closeDetail, dispose() {
      closeDetail(); disposed = true; ++copyEpoch;
      search.removeEventListener('input', input); back.removeEventListener('click', goBack); doc.removeEventListener('ww:languagechange', paint);
      if (embedded) env.removeEventListener('message', message);
    } };
  }
  const api = { createSearchState, returnPath, canReturnToPrevious, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.WWAICastPage = api; if (root.document) api.mount(); }
})(typeof window !== 'undefined' ? window : globalThis);
