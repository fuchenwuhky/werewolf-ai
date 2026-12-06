/** Authorized display copies only. Source events and AI memory are never changed. */
(function (root) {
  'use strict';
  // View metadata is local only: never add bookkeeping fields to source events or wire payloads.
  const displayChanges = new WeakMap();
  const displayBases = new WeakMap();
  function displayBase(view) {
    if (!view || typeof view !== 'object') return null;
    let identity = displayBases.get(view);
    if (!identity) { identity = {}; displayBases.set(view, identity); }
    return identity;
  }
  function bindButton(I18N, button, key, vars) { I18N.bind(button, key, vars); I18N.bind(button, key, vars, 'aria-label'); }
  async function openEditor({ pid, gameId, seq, isAlive, onSaved, live = false, returnFocus, privateScope = null, token = null, historyPrivate = false }, env) {
    const { state, getRequestGuard, I18N, el, elText, ln, lb, api, closeModalTop, openModal, sessionStorage, document, confirm, WWIcons, DraftStore } = env;
    const window = { WWIcons, WWDraftStore: DraftStore };
    if (state.profileId !== pid || !isAlive()) return;
    const ticket = getRequestGuard().begin(pid), store = window.WWDraftStore;
    const privateCopy = privateScope !== null;
    if (privateCopy && (!validPrivateScope(privateScope) || typeof token !== 'string' || !token)) return;
    const at = { ownerProfileId: pid, gameId, seq, ...(privateCopy ? { viewerScope: privateScope } : {}) };
    const readDraft = privateCopy ? store.readPrivateTranslationDraft : store.readHistoryTranslationDraft;
    const writeDraft = privateCopy ? store.writePrivateTranslationDraft : store.writeHistoryTranslationDraft;
    const clearDraft = privateCopy ? store.clearPrivateTranslationDraft : store.clearHistoryTranslationDraft;
    const restored = readDraft(sessionStorage, at);
    const copyKey = key => privateCopy && ['Title', 'Intro', 'Original', 'PaidConfirm'].includes(key) ? 'history.private' + key : 'history.display' + key;
    const capability = privateCopy ? { token, viewerScope: privateScope } : {};
    let draft = restored && typeof restored.text === 'string' ? { ...restored } : { text: '', sourceHash: null, sourceEventHash: null, expectedRevision: 0 };
    let openedText = draft.text, alive = true, busy = false, generating = false, loaded = false, reviewNeeded = false, base = null, previewAbort;
    const previousFocus = document.activeElement;
    const wrap = el('div'), head = el('div', 'mhead note-translation-head'), body = el('div', 'mbody note-translation-body history-translation-body');
    const title = ln('h2', null, copyKey('Title'), { seq });
    const close = lb('btn ghost small', 'common.close', 'close'); close.addEventListener('click', closeModalTop); head.append(title, close);
    const status = ln('p', 'hint', 'common.loading'); status.setAttribute('role', 'status');
    const source = ln('p', 'note-translation-source', 'profile.text', () => ({ text: base ? I18N.getLang() === 'en' && /\p{Script=Han}/u.test(base.sourceText) ? I18N.t('history.displayOriginalHidden') : base.sourceText : '' }));
    const saved = el('div', 'note-translation-saved'), label = el('label'), input = el('textarea');
    label.appendChild(ln('span', null, 'history.displayLabel')); input.rows = 5; input.maxLength = 8000; label.appendChild(input);
    const protectedDraft = ln('p', 'hint', 'translation.protectedDraft'), chinese = lb('btn ghost', 'translation.editDraftChinese');
    chinese.addEventListener('click', () => { I18N.setLang(I18N.getLang() === 'en' ? 'zh-CN' : 'en-US'); window.WWIcons.mount(document); });
    const originalChinese = lb('btn ghost', 'history.displayReadOriginal');
    originalChinese.addEventListener('click', () => { I18N.setLang('zh-CN'); window.WWIcons.mount(document); });
    const operations = el('div', 'note-translation-ops');
    const generate = lb('btn ghost', 'translation.generate'), review = lb('btn ghost', 'translation.loadLatest'), keep = lb('btn ghost', 'translation.keep');
    operations.append(generate, review, keep);
    const error = el('p', 'hint'); error.setAttribute('role', 'status');
    const reference = el('details', 'history-translation-reference');
    reference.append(ln('summary', null, 'history.displayReference'), ln('p', 'hint', copyKey('Intro')), ln('h4', null, copyKey('Original')), source, originalChinese, saved);
    body.append(label, protectedDraft, chinese, status, operations, error, reference);
    const foot = el('div', 'btnrow note-translation-actions history-translation-actions'), save = lb('btn primary', 'translation.save'), cancel = lb('btn ghost', 'common.cancel');
    cancel.addEventListener('click', closeModalTop); foot.append(save, cancel); wrap.append(head, body, foot);
    const active = () => alive && state.profileId === pid && isAlive() && getRequestGuard().isCurrent(ticket);
    const baseUrl = privateCopy ? historyPrivate ? '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/history/private/translations/' + seq
      : '/api/games/' + encodeURIComponent(gameId) + '/private-displays/' + seq
      : '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/history/translations/' + seq;
    const url = baseUrl + (!privateCopy && live ? '?live=1' : '');
    const persist = () => { if (!writeDraft(sessionStorage, at, draft)) I18N.bind(error, 'notes.storageFailed'); };
    const valid = () => !!draft.text.trim() && draft.text.length <= 8000 && !/\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(draft.text);
    const refresh = () => {
      const hidden = I18N.getLang() === 'en' && /\p{Script=Han}/u.test(draft.text);
      if (input.value !== (hidden ? '' : draft.text)) input.value = hidden ? '' : draft.text;
      input.readOnly = hidden; input.disabled = busy || generating || !loaded;
      protectedDraft.hidden = !hidden; chinese.hidden = I18N.getLang() === 'en' && !hidden;
      bindButton(I18N, chinese, I18N.getLang() === 'en' ? 'translation.editDraftChinese' : 'history.displayBackEnglish');
      originalChinese.hidden = I18N.getLang() !== 'en' || !base || !/\p{Script=Han}/u.test(base.sourceText);
      I18N.bind(input, 'translation.placeholder', null, 'placeholder');
      save.disabled = busy || generating || !loaded || reviewNeeded || !valid() || !base?.sourceText;
      generate.disabled = busy || generating || !loaded || reviewNeeded || !base?.sourceText || base.sourceText.length > 8000;
      review.disabled = busy || generating; review.hidden = loaded && !reviewNeeded;
      keep.hidden = base?.status !== 'stale' || reviewNeeded; keep.disabled = busy || generating || !loaded;
      close.disabled = busy; cancel.disabled = busy;
      bindButton(I18N, save, busy ? 'translation.saving' : 'translation.save');
      bindButton(I18N, generate, generating ? 'translation.generating' : 'translation.generate');
    };
    const paintBase = () => {
      saved.replaceChildren();
      if (base.translation) saved.append(ln('h4', null, 'translation.saved'), elText('p', null, base.translation.text));
      I18N.bind(source, 'profile.text', () => ({ text: I18N.getLang() === 'en' && /\p{Script=Han}/u.test(base.sourceText) ? I18N.t('history.displayOriginalHidden') : base.sourceText }));
      I18N.bind(status, 'history.displayStatus' + base.status);
    };
    const report = e => {
      if (e.status === 409) reviewNeeded = true;
      const key = e.status === 409 ? 'translation.conflict'
        : ['HISTORY_DISPLAY_MODEL_REQUIRED', 'MODEL_BINDING_INVALID'].includes(e.errorCode) ? 'translation.modelRequired'
          : e.errorCode === 'HISTORY_DISPLAY_OUTPUT_INVALID' ? 'translation.outputInvalid'
            : e.errorCode === 'HISTORY_DISPLAY_TIMEOUT' ? 'translation.timeout' : 'history.displayFailed';
      I18N.bind(error, key); refresh();
    };
    const load = async (first = false) => {
      busy = true; refresh();
      try {
        const latest = await api('GET', url + (privateCopy ? '?token=' + encodeURIComponent(token) : '')); if (!active()) return;
        if (privateCopy && latest.viewerScope !== privateScope) throw Error('PRIVATE_DISPLAY_SCOPE_CHANGED');
        base = latest;
        if (!loaded && !restored) draft.text = base.translation?.text || '';
        reviewNeeded = first && !!restored && (draft.sourceHash !== base.sourceHash || draft.sourceEventHash !== base.sourceEventHash || draft.expectedRevision !== (base.translation?.revision || 0));
        if (!reviewNeeded) { draft.sourceHash = base.sourceHash; draft.sourceEventHash = base.sourceEventHash; draft.expectedRevision = base.translation?.revision || 0; }
        if (!loaded) openedText = draft.text; loaded = true;
        paintBase(); persist(); I18N.bind(error, reviewNeeded ? 'translation.conflict' : first ? 'history.displayReady' : 'translation.reviewed');
      } catch (e) { if (active()) report(e); }
      finally { busy = false; if (active()) refresh(); }
    };
    const commit = async (value = draft.text) => {
      if (!active() || busy || generating || !loaded || reviewNeeded || !value.trim()) return;
      busy = true; refresh();
      try {
        const result = await api('PUT', url, { ...draft, text: value, targetLocale: 'en-US', ...capability }); if (!active()) return;
        if (privateCopy && (result.viewerScope !== privateScope || result.translation?.viewerScope !== privateScope)) throw Error('PRIVATE_DISPLAY_SCOPE_CHANGED');
        onSaved(result);
        if (!clearDraft(sessionStorage, at)) { draft.text = result.translation.text; draft.expectedRevision = result.translation.revision; persist(); I18N.bind(error, 'notes.storageFailed'); return; }
        openedText = draft.text; busy = false; closeModalTop(true);
      } catch (e) { if (active()) report(e); }
      finally { busy = false; if (active()) refresh(); }
    };
    input.addEventListener('input', () => { draft.text = input.value; persist(); refresh(); });
    save.addEventListener('click', () => commit());
    review.addEventListener('click', () => { if (active() && !busy && !generating) void load(); });
    keep.addEventListener('click', () => { if (active() && base?.translation && confirm(I18N.t('translation.keepConfirm'))) void commit(base.translation.text); });
    generate.addEventListener('click', async () => {
      if (!active() || busy || generating || !loaded || reviewNeeded || !base?.sourceText || base.sourceText.length > 8000) return;
      if (draft.text && draft.text !== (base.translation?.text || '') && !confirm(I18N.t('translation.replaceDraft'))) return;
      if (!confirm(I18N.t(copyKey('PaidConfirm')))) return;
      generating = true; previewAbort = new AbortController(); refresh();
      try {
        const result = await api('POST', baseUrl + '/preview' + (!privateCopy && live ? '?live=1' : ''), { sourceHash: draft.sourceHash, sourceEventHash: draft.sourceEventHash, expectedRevision: draft.expectedRevision, targetLocale: 'en-US', confirmPaid: true, ...capability }, { signal: previewAbort.signal });
        if (!active()) return;
        if (privateCopy && result.viewerScope !== privateScope) throw Error('PRIVATE_DISPLAY_SCOPE_CHANGED');
        draft.text = result.text; persist(); I18N.bind(error, 'translation.previewReady');
      } catch (e) { if (active() && !previewAbort.signal.aborted) report(e); }
      finally { generating = false; if (active()) refresh(); }
    });
    const languageChanged = () => { if (active()) refresh(); };
    document.addEventListener('ww:languagechange', languageChanged);
    const isDirty = () => draft.text !== openedText;
    openModal(wrap, { isDirty, vetoClose: () => busy || isDirty() && !confirm(I18N.t('translation.closeDraft')),
      onTeardown: () => { alive = false; previewAbort?.abort(); document.removeEventListener('ww:languagechange', languageChanged);
        if (state.noteDirty === isDirty) state.noteDirty = null;
        Promise.resolve().then(() => { const target = returnFocus?.() || previousFocus; if (target?.isConnected) target.focus({ preventScroll: true }); }); } });
    state.noteDirty = isDirty;
    refresh(); await load(true);
  }

  async function paginate({ pid, gameId, listBox, moreBox, mkRow, moreId, isAlive = () => listBox.isConnected, requestPage = null, privateScope = null, onAccessExpired = null }, env) {
    const { state, getRequestGuard, I18N, ln, lb, api } = env;
    const PAGE = 100;
    const seen = new Set();
    let cursor = 0;   // 下一页的 after（取自服务端 nextAfter）
    let loaded = 0;   // 已渲染条数（去重后）
    let gen = 0;      // 世代号：只有最新一次请求有权改页面
    let pending = false;
    let initialized = false;
    const ticket = getRequestGuard().begin(pid);
    const stale = (my) => my !== gen || state.profileId !== pid || !isAlive() || !getRequestGuard().isCurrent(ticket);
    const setMore = (hasMore, remaining, err) => {
      moreBox.textContent = '';
      if (err) moreBox.appendChild(ln('p', 'hint', 'history.moreFailed', () => ({ error: I18N.displayText(err) })));
      if (hasMore || err) {
        const b = lb('btn ghost', err ? 'offline.retry' : 'history.more', null, { loaded, remaining });
        b.id = moreId;
        b.addEventListener('click', () => { b.disabled = true; void page(); });
        moreBox.appendChild(b);
      } else if (loaded) {
        moreBox.appendChild(ln('p', 'hint', privateScope ? 'history.privateEnd' : 'history.end', { n: loaded }));
      }
    };
    const page = async () => {
      if (pending || stale(gen)) return;
      pending = true;
      const my = ++gen;
      const url = `/api/profiles/${pid}/games/${encodeURIComponent(gameId)}/history?limit=${PAGE}&displayLocale=en-US${cursor ? `&after=${cursor}` : ''}`;
      try {
        const r = requestPage ? await requestPage(cursor, PAGE) : await api('GET', url);
        if (stale(my)) return; // 档案已切走 / 已发起新一轮：这份响应作废，绝不动页面
        if (r.usageStats && typeof env.onUsage === 'function') env.onUsage(r.usageStats);
        if (privateScope && (r.viewerScope !== privateScope || !Array.isArray(r.rows) || r.rows.some(e => e.presentation?.viewerScope !== privateScope))) throw Error('PRIVATE_HISTORY_SCOPE_CHANGED');
        if (!initialized) { I18N.clear(listBox); listBox.textContent = ''; }
        for (const e of (r.rows || [])) {
          const seq = Number(e.seq);
          if (!Number.isFinite(seq) || seen.has(seq)) continue; // 以 seq 去重
          seen.add(seq); loaded++;
          listBox.appendChild(mkRow(e));
        }
        if (Number.isFinite(Number(r.nextAfter))) cursor = Number(r.nextAfter);
        if (!initialized && !loaded) listBox.appendChild(ln('p', 'hint', privateScope ? 'history.privateEmpty' : 'history.empty'));
        initialized = true;
        // 服务端 total = 该游标之后的**全部**公开事件数（含本页）⇒ 真正"还没读到"的要减掉本页条数，
        // 否则按钮上"已读 N 条，还有 M 条"会自相矛盾（N+M 大于总数）。
        setMore(!!r.hasMore, Math.max(0, (Number(r.total) || 0) - (r.rows || []).length), null);
      } catch (e) {
        if (stale(my)) return;
        if (privateScope && [401, 403, 404].includes(e.status) && onAccessExpired) { onAccessExpired(); return; }
        if (!initialized) {
          I18N.clear(listBox); listBox.textContent = '';
          listBox.appendChild(ln('p', 'hint', 'history.loadFailed', () => ({ error: I18N.displayText(e.message) })));
        }
        setMore(true, 0, e.message); // 失败：已读内容保留，按钮变「重试」
      } finally { pending = false; }
    };
    await page();
  }

  function filterBatchItems(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.filter(item => {
      const p = item?.event?.presentation;
      if (!p || p.editable === false || p.invalidPayload) return false;
      if (p.displayRevision > 0 && p.displayStatus === 'current') return false;
      return !!p.needsTranslation && !!p.sourceHash && !!p.sourceEventHash;
    });
  }

  function mountBatchTranslation({ host, pid, gameId, isAlive }, env) {
    const { I18N, el, ln, lb, api, confirm } = env;
    const bar = el('section', 'history-translation-bar');
    bar.hidden = true;
    const summary = ln('p', 'history-translation-summary', 'history.allTranslated');
    const budget = ln('p', 'hint history-translation-budget', 'history.budgetSummary');
    const progress = ln('p', 'hint history-translation-progress', 'common.loading');
    progress.setAttribute('role', 'status');
    progress.hidden = true;
    const actions = el('div', 'btnrow history-translation-actions');
    const batchBtn = lb('btn ghost history-batch-btn', 'history.translateBatch', 'translate', { count: 0 });
    batchBtn.type = 'button';
    const cancelBtn = lb('btn ghost history-cancel-btn', 'common.cancel');
    cancelBtn.type = 'button';
    cancelBtn.hidden = true;
    actions.append(batchBtn, cancelBtn);
    bar.append(summary, budget, progress, actions);
    host.appendChild(bar);

    let rows = [];
    let scopeInfo = { privateScope: null, token: null, isAlive };
    let running = false;
    let abortController = null;

    const getUntranslated = () => filterBatchItems(rows);

    const updateUI = () => {
      if (!isAlive()) return;
      if (typeof bar?.isConnected === 'boolean' && !bar.isConnected) return;
      if (rows.length === 0) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      const untranslated = getUntranslated();
      if (running) {
        batchBtn.hidden = true;
        cancelBtn.hidden = false;
        cancelBtn.disabled = false;
      } else {
        cancelBtn.hidden = true;
        if (untranslated.length === 0) {
          I18N.bind(summary, 'history.allTranslated');
          batchBtn.hidden = true;
        } else {
          I18N.bind(summary, 'history.missingCount', { count: untranslated.length });
          batchBtn.hidden = false;
          batchBtn.disabled = false;
          bindButton(I18N, batchBtn, 'history.translateBatch', { count: Math.min(10, untranslated.length) });
        }
      }
    };

    batchBtn.addEventListener('click', async () => {
      if (running || !isAlive()) return;
      const untranslated = getUntranslated();
      if (!untranslated.length) return;
      const batch = untranslated.slice(0, 10);
      if (!confirm(I18N.t('history.batchConfirm', { count: batch.length }))) return;

      running = true;
      abortController = new AbortController();
      updateUI();

      let failed = null;
      let cancelled = false;

      for (let i = 0; i < batch.length; i++) {
        if (abortController.signal.aborted || !scopeInfo.isAlive()) {
          cancelled = true;
          break;
        }
        const item = batch[i];
        I18N.bind(progress, 'history.translatingProgress', { current: i + 1, total: batch.length });
        progress.hidden = false;

        const seq = item.event.seq;
        const isPrivate = !!item.privateScope;
        const baseUrl = isPrivate
          ? '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/history/private/translations/' + seq
          : '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/history/translations/' + seq;
        const capability = isPrivate && item.token ? { token: item.token, viewerScope: item.privateScope } : {};
        const draft = {
          sourceHash: item.event.presentation.sourceHash,
          sourceEventHash: item.event.presentation.sourceEventHash,
          expectedRevision: item.event.presentation.displayRevision || 0,
        };

        try {
          const previewRes = await api('POST', baseUrl + '/preview', {
            ...draft,
            targetLocale: 'en-US',
            confirmPaid: true,
            ...capability,
          }, { signal: abortController.signal });

          if (abortController.signal.aborted || !scopeInfo.isAlive()) {
            cancelled = true;
            break;
          }

          const putRes = await api('PUT', baseUrl, {
            ...draft,
            text: previewRes.text,
            targetLocale: 'en-US',
            ...capability,
          }, { signal: abortController.signal });

          if (abortController.signal.aborted || !scopeInfo.isAlive()) {
            cancelled = true;
            break;
          }

          item.event.presentation.englishText = putRes.translation.text;
          item.event.presentation.needsTranslation = false;
          item.event.presentation.displayStatus = 'current';
          item.event.presentation.displayRevision = putRes.translation.revision;
          item.element?._paintRow?.();
        } catch (err) {
          if (abortController.signal.aborted || !scopeInfo.isAlive()) {
            cancelled = true;
          } else {
            failed = { seq, error: err.errorCode || err.message || 'FAILED' };
          }
          break;
        }
      }

      running = false;
      const wasAborted = abortController ? abortController.signal.aborted : false;
      abortController = null;

      if (cancelled || wasAborted) {
        I18N.bind(progress, 'history.translateCancelled');
        progress.hidden = false;
      } else if (failed) {
        I18N.bind(progress, 'history.translateFailed', { seq: failed.seq, error: failed.error });
        progress.hidden = false;
      } else {
        progress.hidden = true;
      }
      updateUI();
    });

    cancelBtn.addEventListener('click', () => {
      if (running && abortController) {
        abortController.abort();
      }
    });

    const onLangChange = () => updateUI();
    if (typeof env.document !== 'undefined' && typeof env.document.addEventListener === 'function') {
      env.document.addEventListener('ww:languagechange', onLangChange);
    }

    return {
      bar,
      reset() {
        if (abortController) abortController.abort();
        abortController = null;
        running = false;
        rows = [];
        progress.hidden = true;
        updateUI();
      },
      setScope(info) {
        scopeInfo = { ...info };
      },
      addRow(rowItem) {
        rows.push(rowItem);
        updateUI();
      },
      sync() {
        updateUI();
      },
      dispose() {
        if (abortController) abortController.abort();
        abortController = null;
        running = false;
        rows = [];
        if (typeof env.document !== 'undefined' && typeof env.document.removeEventListener === 'function') {
          env.document.removeEventListener('ww:languagechange', onLangChange);
        }
        if (typeof bar?.remove === 'function') bar.remove();
        else if (bar?.parentElement && typeof bar.parentElement.removeChild === 'function') bar.parentElement.removeChild(bar);
      }
    };
  }

  /** A folio view is chosen explicitly. Leases stay in this mounted reader, never storage or the game handle. */
  async function reader({ pid, gameId, controlsBox, listBox, moreBox, moreId, isAlive, openEditor: editEvent }, env) {
    const { state, getRequestGuard, I18N, el, ln, lb, api, confirm } = env;
    const ticket = getRequestGuard().begin(pid), rootUrl = '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/history/private';
    const paging = env.pager || (options => paginate(options, env));
    const viewKeys = { public: 'history.publicView', player: 'history.playerView', god: 'history.godView' };
    const hintKeys = { public: 'history.publicHint', player: 'history.playerHint', god: 'history.godHint' };
    let alive = true, generation = 0, selected = 'public', lease = null;
    const current = () => alive && isAlive() && state.profileId === pid && getRequestGuard().isCurrent(ticket);
    const release = value => { if (value?.token) void api('DELETE', rootUrl + '/access', { token: value.token }).catch(() => {}); };
    const group = el('div', 'history-views'); group.setAttribute('role', 'group'); I18N.bind(group, 'history.viewsAria', null, 'aria-label');
    const buttons = ['public', 'player', 'god'].map(view => {
      const button = lb('btn ghost', viewKeys[view]); button.type = 'button'; button.dataset.historyView = view;
      button.addEventListener('click', () => { void select(view); }); group.appendChild(button); return button;
    });
    const hint = ln('p', 'hint history-view-hint', 'history.publicHint'); hint.setAttribute('role', 'status');
    controlsBox.append(group, hint);
    const savedReview = root.WWReviewReader?.mountSaved({ host: controlsBox, pid, gameId, isAlive: current }, env);
    const batchBar = mountBatchTranslation({ host: controlsBox, pid, gameId, isAlive: current }, env);
    const paint = loading => {
      for (const button of buttons) { button.setAttribute('aria-pressed', String(button.dataset.historyView === selected)); button.disabled = loading && button.dataset.historyView === selected; }
      I18N.bind(hint, loading ? 'common.loading' : hintKeys[selected]);
    };
    const select = async view => {
      if (!current() || !['public', 'player', 'god'].includes(view)) return;
      if (view === 'god' && !confirm(I18N.t('history.godHistoryConfirm'))) return;
      const my = ++generation; selected = view; release(lease); lease = null;
      I18N.clear(listBox); listBox.textContent = ''; I18N.clear(moreBox); moreBox.textContent = ''; paint(true);
      batchBar.reset();
      const viewAlive = () => current() && my === generation;
      try {
        if (view !== 'public') {
          const next = await api('POST', rootUrl + '/access', { viewerScope: view, ...(view === 'god' ? { confirmGod: true } : {}) });
          if (!viewAlive()) { release(next); return; }
          if (!validPrivateScope(next.viewerScope) || view === 'god' && next.viewerScope !== 'god' || view === 'player' && next.viewerScope === 'god'
            || typeof next.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(next.token) || !Number.isFinite(next.expiresAt) || next.expiresAt <= Date.now()) {
            release(next); throw Error('PRIVATE_HISTORY_ACCESS_INVALID');
          }
          lease = next;
        }
        const granted = lease, privateScope = granted?.viewerScope || null;
        const scopeAlive = () => viewAlive() && (!granted || lease === granted);
        batchBar.setScope({ privateScope, token: granted?.token, isAlive: scopeAlive });
        const mkRow = e => {
          const row = createRow(e, { pid, gameId, isAlive: scopeAlive, openEditor: editEvent,
            ...(granted ? { privateScope, token: granted.token, historyPrivate: true } : {}),
            onSaved: () => batchBar.sync() }, env);
          batchBar.addRow({ event: e, element: row, privateScope, token: granted?.token });
          return row;
        };
        const requestPage = granted ? (cursor, count) => api('GET', rootUrl + '?token=' + encodeURIComponent(granted.token)
          + '&limit=' + count + '&displayLocale=en-US' + (cursor ? '&after=' + cursor : '')) : null;
        const onAccessExpired = () => {
          if (!scopeAlive()) return;
          generation++; release(lease); lease = null; I18N.clear(listBox); listBox.textContent = ''; I18N.clear(moreBox); moreBox.textContent = '';
          paint(false); I18N.bind(hint, 'history.accessExpired');
          const retry = lb('btn ghost', 'history.renewAccess'); retry.addEventListener('click', () => { void select(view); }); moreBox.appendChild(retry);
        };
        paint(false); await paging({ pid, gameId, listBox, moreBox, moreId, isAlive: scopeAlive, mkRow, privateScope, requestPage, onAccessExpired });
      } catch (e) {
        if (!viewAlive()) return;
        paint(false); I18N.bind(hint, e.errorCode === 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE' ? 'history.noPlayerView' : 'history.accessFailed');
        const retry = lb('btn ghost', 'history.renewAccess'); retry.addEventListener('click', () => { void select(view); }); moreBox.appendChild(retry);
      }
    };
    await select('public');
    return { dispose() { alive = false; generation++; release(lease); lease = null; savedReview?.dispose(); batchBar.dispose(); } };
  }

  function createRow(e, { pid, gameId, isAlive, openEditor: editEvent, privateScope = null, token = null, historyPrivate = false, onSaved = null }, env) {
    const { I18N, el, ln, lb, rowClass = '' } = env;
    const line = el('article', rowClass + 'pc-hist-row history-' + (e.presentation?.kind || 'system'));
    line.dataset.eventSeq = e.seq;
    const label = ln('p', 'history-event-label', 'profile.text', () => ({ text: [I18N.t('profile.day', { day: e.day || 0 }),
      I18N.lookup('phase.' + e.phase, I18N.getLocale()) || I18N.displayText(e.phase),
      privateScope ? I18N.getLang() === 'en' ? e.presentation?.englishLabel || I18N.t('history.privateRecord') : [e.actor ? I18N.t('game.seatOnly', { seat: e.actor }) : '', I18N.t('history.privateRecord')].filter(Boolean).join(' · ')
        : e.type === 'speech' ? I18N.getLang() === 'en' ? e.presentation?.englishLabel || `Seat ${e.actor}` : `${e.actor}号发言` : ''].filter(Boolean).join(' · ') }));
    line.appendChild(label);
    const content = ln('p', 'pc-hist-txt', 'profile.text', () => ({ text: I18N.getLang() === 'en'
      ? e.presentation?.englishText || I18N.t(e.presentation?.invalidPayload ? 'history.invalidRecord' : e.presentation?.needsTranslation ? 'history.needsTranslation' : 'history.noText') : e.text || I18N.t('history.noText') }));
    line.appendChild(content);
    if (privateScope && e.presentation?.targetSeat) line.appendChild(ln('p', 'hint history-action-hint', 'history.suggestedAttack', { seat: e.presentation.targetSeat }));
    if (e.presentation?.editable !== false && (e.presentation?.needsTranslation || e.presentation?.displayRevision)) {
      const edit = lb('btn ghost history-translate', 'history.displayAdd', 'edit');
      edit.dataset.historyTranslation = e.seq;
      const paint = () => {
        line.dataset.translationNeeded = String(!!e.presentation.needsTranslation);
        I18N.bind(content, 'profile.text', () => ({ text: I18N.getLang() === 'en'
          ? e.presentation.englishText || I18N.t('history.needsTranslation') : e.text || I18N.t('history.noText') }));
        bindButton(I18N, edit, e.presentation.displayStatus === 'stale' ? 'history.displayReview' : e.presentation.displayRevision ? 'history.displayEdit' : 'history.displayAdd');
      };
      paint();
      edit.addEventListener('click', () => editEvent({ pid, gameId, seq: e.seq, isAlive: () => isAlive() && line.isConnected,
        ...(privateScope ? { privateScope, token, historyPrivate } : {}), onSaved: result => {
        e.presentation.englishText = result.translation.text; e.presentation.needsTranslation = false;
        e.presentation.displayStatus = 'current'; e.presentation.displayRevision = result.translation.revision; paint();
        onSaved?.(result);
      } }));
      line.appendChild(edit);
      line._paintRow = paint;
    }
    return line;
  }

  /** Authorized public/private display only; reuse body without changing source, speaker or action hints. */
  function decorateGameEvent(e, node, env) {
    const { state, I18N, el, ln, lb, openEditor: editEvent } = env;
    if (!node) return node;
    const view = state.view, privateCopy = e.visibleTo !== 'all';
    const scope = view?.privateDisplayScope;
    const viewerScope = state.godMode ? 'god' : Number.isInteger(view?.me?.seat) ? 'player:' + view.me.seat : null;
    if (privateCopy && (!validPrivateScope(scope) || scope !== viewerScope || scope !== 'god' && (!Array.isArray(e.visibleTo) || !e.visibleTo.includes(view.me.seat))
      || scope !== 'god' && state.roleRevealed === false && !view.finished)) {
      I18N.clear(node); node.replaceChildren(); node.hidden = true; node._privateDisplayRedacted = true; node._publicDisplayOpen = null; return node;
    }
    if (node._privateDisplayRedacted) {
      const fresh = env.renderEventNode?.(e);
      if (!fresh) return node; // Never resurrect the scrubbed source or its old editor closure.
      fresh.dataset.eventSeq = String(e.seq); node.replaceWith(fresh); node = fresh;
    }
    if (!privateCopy && (e.type === 'wolf_propose' || e.data?.context === 'wolf')) return node;
    const mapKey = privateCopy ? 'privateDisplays' : 'publicDisplays', errorKey = privateCopy ? 'privateDisplaysError' : 'publicDisplaysError';
    const candidate = view?.[mapKey]?.[e.seq], p = privateCopy && candidate?.viewerScope !== scope ? null : candidate;
    const removeFoot = () => { const foot = node.querySelector('.game-event-display'); if (foot) { I18N.clear(foot); foot.remove(); } };
    if (!p || !/^[a-f0-9]{64}$/.test(p.sourceHash || '') || !/^[a-f0-9]{64}$/.test(p.sourceEventHash || '')) {
      if (node._publicDisplaySignature) {
        removeFoot(); node._publicDisplaySignature = null;
        const body = node.querySelector('.game-event-body'), fallback = env.eventText?.(e);
        if (body && typeof fallback === 'string') body.textContent = fallback;
        delete node.dataset.translationNeeded;
      }
      return node;
    }
    const pid = view.ownerProfileId, gameId = view.gameId, epoch = view.observation?.epoch, godMode = !!state.godMode;
    const token = privateCopy ? env.getPrivateToken?.(scope) : null;
    const editable = !!pid && state.profileId === pid && (!privateCopy || typeof token === 'string' && !!token);
    const signature = JSON.stringify([I18N.getLang(), editable, pid, gameId, epoch, godMode, privateCopy ? scope : null, p, view[errorKey] || '']);
    if (node._publicDisplaySignature === signature && (!privateCopy || node._privateDisplayToken === token)) return node;
    node._publicDisplaySignature = signature;
    node._privateDisplayToken = privateCopy ? token : null;
    if (I18N.getLang() !== 'en') { removeFoot(); return node; }
    let body = node.querySelector('.game-event-body');
    if (!body) {
      body = el('div', 'game-event-body');
      while (node.firstChild) body.appendChild(node.firstChild);
      node.appendChild(body);
    }
    const current = p.displayStatus === 'current' && typeof p.englishText === 'string' && p.englishText.trim() && p.englishText.length <= 8000
      && !/\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(p.englishText);
    if (current) body.textContent = p.englishText;
    else {
      const fallback = env.eventText?.(e);
      body.textContent = p.needsTranslation ? I18N.t(privateCopy ? 'history.privateMissing' : 'history.liveMissing') : typeof fallback === 'string' ? fallback : I18N.t('history.liveMissing');
    }
    const foot = node.querySelector('.game-event-display') || el('div', 'game-event-display');
    if (privateCopy) foot.dataset.displayScope = scope;
    const status = foot.querySelector('.game-event-display-status');
    if (privateCopy || current || view[errorKey]) {
      const key = view[errorKey] ? 'history.liveUnavailable' : privateCopy ? scope === 'god' ? 'history.godCopy' : 'history.privateCopy' : 'history.liveCopy';
      if (status) I18N.bind(status, key); else foot.insertBefore(ln('span', 'game-event-display-status', key), foot.firstChild);
    } else if (status) { I18N.clear(status); status.remove(); }
    let button = foot.querySelector('.game-event-translate');
    if (editable) {
      const key = p.displayStatus === 'stale' ? 'history.displayReview' : p.displayRevision ? 'history.displayEdit' : 'history.displayAdd';
      if (!button) {
        button = lb('btn ghost game-event-translate', key, 'edit');
        button.addEventListener('click', () => node._publicDisplayOpen?.());
        foot.appendChild(button);
      } else bindButton(I18N, button, key);
      button.dataset.gameTranslation = String(e.seq);
      const currentNode = () => env.getEventNode?.(e.seq) || node;
      const isAlive = () => currentNode().isConnected && state.displayedEvents?.get(e.seq) === e && env.isGameVisible?.() !== false
        && state.profileId === pid && state.game?.gameId === gameId
        && state.view?.gameId === gameId && state.view.ownerProfileId === pid && state.view.observation?.epoch === epoch && !!state.godMode === godMode
        && (!privateCopy || state.view.privateDisplayScope === scope && env.getPrivateToken?.(scope) === token
          && (scope === 'god' || (state.roleRevealed !== false || state.view.finished) && Array.isArray(e.visibleTo) && e.visibleTo.includes(state.view.me?.seat)));
      node._publicDisplayOpen = () => {
        if (!isAlive()) return;
        return editEvent({ pid, gameId, seq: e.seq, live: true, isAlive, ...(privateCopy ? { privateScope: scope, token } : {}),
          returnFocus: () => { const line = currentNode(), target = line.querySelector('.game-event-translate') || line; if (target === line) line.tabIndex = -1; return target; },
          onSaved: result => {
          if (!isAlive() || result.status !== 'current' || result.sourceHash !== p.sourceHash || result.sourceEventHash !== p.sourceEventHash) return;
          if (privateCopy && (result.viewerScope !== scope || result.translation?.viewerScope !== scope)) return;
          const latest = state.view[mapKey]?.[e.seq];
          if (!latest || latest.sourceHash !== p.sourceHash || latest.sourceEventHash !== p.sourceEventHash) return;
          // A late editor response must not overwrite a newer display pushed by another window.
          if ((latest.displayRevision || 0) > result.translation.revision) return;
          state.view[mapKey][e.seq] = { ...latest, englishText: result.translation.text, needsTranslation: false,
            displayStatus: 'current', displayRevision: result.translation.revision };
          const line = currentNode(); line._publicDisplaySignature = null;
          decorateGameEvent(e, line, env);
        } });
      };
    } else if (button) { I18N.clear(button); button.remove(); node._publicDisplayOpen = null; }
    if (foot.children.length && !foot.parentElement) node.appendChild(foot);
    node.dataset.translationNeeded = String(!!p.needsTranslation);
    return node;
  }

  function refreshGameDisplays(container, env, previous) {
    if (!container || !env.state.displayedEvents) return;
    const changes = previous === undefined ? null : changedDisplaySeqs(previous, env.state.view);
    let nodes;
    if (changes && changes.size <= 64) {
      nodes = [...changes].filter(seq => env.state.displayedEvents.has(seq))
        .map(seq => env.getEventNode?.(seq) || container.querySelector('[data-event-seq="' + seq + '"]')).filter(Boolean);
    } else nodes = [...container.querySelectorAll('[data-event-seq]')].filter(node => !changes || changes.has(Number(node.dataset.eventSeq)));
    if (!nodes.length) return; // Idle frames must not force layout or move the reader.
    const anchor = timelineAnchor(container);
    for (const node of nodes) {
      const event = env.state.displayedEvents.get(Number(node.dataset.eventSeq));
      if (event) decorateGameEvent(event, node, env);
    }
    // Saved translations can change message height; keep the same line in the reader's viewport.
    restoreTimelineAnchor(container, anchor);
  }
  /** Run only after the existing view-order/context guard. Missing delta bases trigger a full read. */
  function mergeGameDisplays(previous, next) {
    const merged = mergeDisplayMap(previous, next, 'publicDisplays');
    const result = mergeDisplayMap(previous, merged, 'privateDisplays');
    if (result.privateDisplays !== undefined) {
      if (!validPrivateScope(result.privateDisplayScope) || !result.privateDisplays || Array.isArray(result.privateDisplays) || typeof result.privateDisplays !== 'object'
        || Object.keys(result.privateDisplays).some(seq => !/^[1-9][0-9]*$/.test(seq) || !Number.isSafeInteger(+seq))
        || Object.values(result.privateDisplays).some(p => p?.viewerScope !== result.privateDisplayScope)) throw Error('PRIVATE_DISPLAY_FRAME_INVALID');
    }
    // A strong previous-view reference would form a chain retaining every old history snapshot.
    displayChanges.set(result, { base: displayBase(previous), seqs: computeDisplayChanges(previous, result, next) });
    return result;
  }
  function changedDisplaySeqs(previous, next) {
    const cached = next && displayChanges.get(next);
    return cached && cached.base === displayBase(previous) ? cached.seqs : computeDisplayChanges(previous, next);
  }
  function computeDisplayChanges(previous, next, incoming) {
    if (!previous || !next || previous.gameId !== next.gameId || previous.ownerProfileId !== next.ownerProfileId
      || previous.observation?.epoch !== next.observation?.epoch || previous.me?.seat !== next.me?.seat
      || previous.privateDisplayScope !== next.privateDisplayScope || previous.finished !== next.finished
      || previous.publicDisplaysError !== next.publicDisplaysError || previous.privateDisplaysError !== next.privateDisplaysError) return null;
    const seqs = new Set();
    for (const key of ['publicDisplays', 'privateDisplays']) {
      const before = previous[key] || {}, after = next[key] || {};
      if (before === after) continue;
      const keys = incoming?.[key + 'Mode'] === 'merge'
        ? new Set([...Object.keys(incoming[key]), ...incoming[key + 'Removed'].map(String)])
        : new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const seq of keys) if (JSON.stringify(before[seq]) !== JSON.stringify(after[seq])) seqs.add(Number(seq));
    }
    return seqs;
  }
  const validPrivateScope = scope => scope === 'god' || typeof scope === 'string' && /^player:([1-9][0-9]{0,2})$/.test(scope) && +scope.slice(7) <= 128;
  function mergeDisplayMap(previous, next, key) {
    if (key === 'publicDisplays') return mergePublicDisplays(previous, next);
    if (!next.privateDisplaysMode) return next;
    if (!['replace', 'merge'].includes(next.privateDisplaysMode) || !next.privateDisplays || Array.isArray(next.privateDisplays)
      || typeof next.privateDisplays !== 'object' || !Array.isArray(next.privateDisplaysRemoved) || !validPrivateScope(next.privateDisplayScope)
      || Object.keys(next.privateDisplays).some(seq => !/^[1-9][0-9]*$/.test(seq) || !Number.isSafeInteger(+seq))
      || next.privateDisplaysRemoved.some(seq => !/^[1-9][0-9]*$/.test(String(seq)) || !Number.isSafeInteger(+seq))) throw Error('PRIVATE_DISPLAY_FRAME_INVALID');
    if (next.privateDisplaysMode === 'replace') return next;
    if (!previous || previous.gameId !== next.gameId || previous.ownerProfileId !== next.ownerProfileId
      || !previous.observation?.epoch || previous.observation.epoch !== next.observation?.epoch
      || previous.privateDisplayScope !== next.privateDisplayScope || !previous.privateDisplays) throw Error('PRIVATE_DISPLAY_BASE_MISSING');
    const changed = Object.keys(next.privateDisplays).length || next.privateDisplaysRemoved.some(seq => Object.hasOwn(previous.privateDisplays, seq));
    const records = changed ? { ...previous.privateDisplays, ...next.privateDisplays } : previous.privateDisplays;
    if (changed) for (const seq of next.privateDisplaysRemoved) delete records[seq];
    return { ...next, privateDisplays: records };
  }
  function mergePublicDisplays(previous, next) {
    if (!next.publicDisplaysMode) return next; // Polling and legacy servers still send full snapshots.
    if (!['replace', 'merge'].includes(next.publicDisplaysMode) || !next.publicDisplays || typeof next.publicDisplays !== 'object'
      || Array.isArray(next.publicDisplays) || !Array.isArray(next.publicDisplaysRemoved)) throw Error('PUBLIC_DISPLAY_FRAME_INVALID');
    const seqOk = seq => /^[1-9][0-9]*$/.test(String(seq)) && Number.isSafeInteger(Number(seq));
    if (Object.keys(next.publicDisplays).some(seq => !seqOk(seq)) || next.publicDisplaysRemoved.some(seq => !seqOk(seq))) throw Error('PUBLIC_DISPLAY_FRAME_INVALID');
    if (next.publicDisplaysMode === 'replace') return next;
    if (!previous || previous.gameId !== next.gameId || previous.ownerProfileId !== next.ownerProfileId
      || !previous.observation?.epoch || previous.observation.epoch !== next.observation?.epoch || !previous.publicDisplays) throw Error('PUBLIC_DISPLAY_BASE_MISSING');
    const changed = Object.keys(next.publicDisplays).length || next.publicDisplaysRemoved.some(seq => Object.hasOwn(previous.publicDisplays, seq));
    const records = changed ? { ...previous.publicDisplays, ...next.publicDisplays } : previous.publicDisplays;
    if (changed) for (const seq of next.publicDisplaysRemoved) delete records[seq];
    return { ...next, publicDisplays: records };
  }
  function timelineAnchor(container) {
    if (!container) return null;
    const scrollTop = container.scrollTop, pinned = container.scrollHeight - container.clientHeight - scrollTop <= 48
      && root.WWTimelineReader?.get(container)?.atLatest() !== false;
    if (pinned) return { pinned: true, scrollTop };
    const top = container.getBoundingClientRect().top;
    const nodes = [...container.querySelectorAll('[data-event-seq]')].filter(node => !node.hidden);
    // Event rows are in normal-flow order. Find the first visible row in O(log N) layout reads.
    let lo = 0, hi = nodes.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (nodes[mid].getBoundingClientRect().bottom > top) hi = mid; else lo = mid + 1; }
    const node = nodes[lo];
    return { pinned,
      seq: node?.dataset.eventSeq, offset: node ? node.getBoundingClientRect().top - top : 0, scrollTop: container.scrollTop };
  }
  function restoreTimelineAnchor(container, anchor) {
    if (!container || !anchor) return;
    if (!anchor.pinned && anchor.seq) root.WWTimelineReader?.get(container)?.reveal(anchor.seq);
    const node = anchor.seq && container.querySelector('[data-event-seq="' + anchor.seq + '"]');
    const target = anchor.pinned ? container.scrollHeight : node
      ? container.scrollTop + node.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset : anchor.scrollTop;
    // CSS smooth scrolling delays anchor restoration and lets the next frame see the wrong line.
    const behavior = container.style?.scrollBehavior;
    try {
      if (container.style) container.style.scrollBehavior = 'auto';
      container.scrollTop = target;
    } finally { if (container.style) container.style.scrollBehavior = behavior; }
  }
  function recoveredInputScope(state) {
    const view = state.playerView || state.view;
    return { ownerProfileId: view?.ownerProfileId || state.game?.ownerProfileId || state.profileId,
      gameId: state.game?.gameId, seat: view?.me?.seat ?? state.game?.mySeat };
  }
  function preserveRecoveredInput(state, sessionStorage, text) {
    if (!text) return;
    const at = recoveredInputScope(state), store = root.WWDraftStore, key = store.recoveredInputKey(at);
    const entries = store.readRecoveredInput(sessionStorage, at)?.entries.map(r => r.text) || [];
    if (state.recoveredInput?.key === key) for (const prior of state.recoveredInput.entries || []) if (!entries.includes(prior)) entries.push(prior);
    if (!entries.includes(text)) entries.push(text);
    if (!key || entries.length > 10 || entries.some(x => x.length > 50000) || entries.reduce((n, x) => n + x.length, 0) > 200000) {
      throw Object.assign(Error('VIEW_INPUT_BACKUP_FULL'), { errorCode: 'VIEW_INPUT_BACKUP_FULL', local: true });
    }
    let saved = true;
    for (const entry of entries) if (!store.writeRecoveredInput(sessionStorage, at, entry)) saved = false;
    state.recoveredInput = { key, text, entries, storageFailed: !saved };
  }
  function showRecoveredInput(container, { state, I18N, ln, lb, sessionStorage, confirm }) {
    if (!container) return;
    const at = recoveredInputScope(state), store = root.WWDraftStore;
    const key = store.recoveredInputKey(at);
    const memory = state.recoveredInput?.key === key ? state.recoveredInput : null;
    const saved = store.readRecoveredInput(sessionStorage, at);
    const record = memory || saved;
    const old = container.querySelector('.recovered-input');
    if (!record) { old?.remove(); return; }
    const entries = saved?.entries || [], texts = [...entries.map(r => r.text)];
    if (memory) for (const text of memory.entries || [memory.text]) if (!texts.includes(text)) texts.push(text);
    const signature = JSON.stringify(texts);
    if (old?.dataset.backup === key && old._backupText === signature) return;
    old?.remove();
    const box = document.createElement('details'); box.className = 'recovered-input'; box.dataset.backup = key; box._backupText = signature;
    box.append(ln('summary', null, 'game.recoveredInput'), ln('p', 'hint', 'game.recoveredInputHint'));
    for (const text of texts.reverse()) box.appendChild(ln('pre', 'recovered-input-text', 'profile.text', () => ({ text: root.WWGameLocale.sourceText(text, I18N.getLocale()) })));
    if (memory?.storageFailed) box.appendChild(ln('p', 'hint', 'game.recoveredMemoryOnly'));
    const discard = lb('btn ghost', 'game.discardRecoveredInput'); discard.type = 'button';
    discard.addEventListener('click', () => {
      if (store.recoveredInputKey(recoveredInputScope(state)) !== key || !confirm(I18N.t('game.discardRecoveredConfirm'))) return;
      if (!store.clearRecoveredInput(sessionStorage, at)) { box.appendChild(ln('p', 'hint', 'notes.storageFailed')); return; }
      if (state.recoveredInput?.key === key) state.recoveredInput = null;
      box.remove();
    });
    box.appendChild(discard); container.prepend(box);
  }
  function getActionDraftStorage(primaryStorage, fallbackStorage) {
    try {
      if (primaryStorage && typeof primaryStorage.getItem === 'function') {
        const testKey = '__ww_action_draft_probe__';
        primaryStorage.setItem(testKey, '1');
        primaryStorage.removeItem(testKey);
        return primaryStorage;
      }
    } catch (_) {}
    return fallbackStorage || null;
  }
  function saveActiveActionDraft(state, storage, { text, target, pending, runVersion, savedAt } = {}) {
    const at = recoveredInputScope(state), store = root.WWDraftStore;
    if (!at || !pending?.task || !store) return { saved: false, at: null };
    const draft = {
      task: pending.task,
      pendingId: pending.pendingId ?? null,
      runVersion: runVersion ?? pending.viewTicket ?? null,
      target: target ?? null,
      text: text || '',
      savedAt: savedAt || new Date().toISOString(),
    };
    const saved = store.writeActionDraft(storage, at, draft);
    return { saved, at, draft };
  }
  function resolveActiveActionDraft(state, storage, pending, options = {}) {
    const at = recoveredInputScope(state), store = root.WWDraftStore;
    if (!at || !store) return null;
    const existing = store.readActionDraft(storage, at);
    if (!existing) return null;
    const sameTask = !!(pending && existing.task === pending.task && String(existing.pendingId) === String(pending.pendingId));
    if (sameTask) {
      return { status: 'current', draft: existing, at };
    }
    if (existing.text && existing.text.trim()) {
      try {
        preserveRecoveredInput(state, options.sessionStorage || storage, existing.text);
      } catch (_) {}
    }
    store.clearActionDraft(storage, at);
    return { status: 'retired', draft: existing, at };
  }
  function clearActiveActionDraft(state, storage, matchingVersion = null) {
    const at = recoveredInputScope(state), store = root.WWDraftStore;
    if (!at || !store) return false;
    return store.clearActionDraft(storage, at, matchingVersion);
  }
  function mountMatchId({ host, gameId, isAlive }, { el, ln, lb, I18N }) {
    const details = el('details', 'history-match-id');
    details.appendChild(ln('summary', null, 'history.idDetails'));
    const row = el('div', 'history-match-id-row'), value = el('code');
    value.tabIndex = 0; value.textContent = gameId;
    I18N.bind(value, 'history.idDetails', null, 'aria-label');
    const copy = lb('btn ghost', 'history.copyId'), status = el('p', 'hint');
    copy.type = 'button'; status.setAttribute('role', 'status'); status.hidden = true;
    row.append(value, copy); details.append(row, status); host.appendChild(details);
    copy.addEventListener('click', async () => {
      if (copy.disabled || !details.isConnected || !isAlive()) return;
      copy.disabled = true;
      try {
        if (!root.navigator?.clipboard?.writeText) throw Error('CLIPBOARD_UNAVAILABLE');
        await root.navigator.clipboard.writeText(gameId);
        if (details.isConnected && isAlive()) { status.hidden = false; I18N.bind(status, 'history.idCopied'); }
      } catch (_) {
        if (details.isConnected && isAlive()) {
          value.focus();
          const selection = root.getSelection?.();
          if (selection && document.createRange) {
            const range = document.createRange(); range.selectNodeContents(value); selection.removeAllRanges(); selection.addRange(range);
          }
          status.hidden = false; I18N.bind(status, 'history.copyFailed');
        }
      } finally { if (details.isConnected && isAlive()) copy.disabled = false; }
    });
    return details;
  }
  const api = { openEditor, paginate, reader, createRow, mountMatchId, decorateGameEvent, refreshGameDisplays, mergeGameDisplays, changedDisplaySeqs,
    timelineAnchor, restoreTimelineAnchor, recoveredInputScope, preserveRecoveredInput, showRecoveredInput,
    getActionDraftStorage, saveActiveActionDraft, resolveActiveActionDraft, clearActiveActionDraft,
    filterBatchItems, mountBatchTranslation };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WWPublicHistoryUI = api;
})(typeof window !== 'undefined' ? window : globalThis);
