/* Saved-review reads and bounded in-flight recovery. Opening a reader never generates a review. */
(function (root) {
  'use strict';
  const ISSUE_KEYS = Object.freeze({ REVIEW_JOB_CORRUPT: 'review.issueCorrupt', REVIEW_JOB_UNAVAILABLE: 'review.issueUnavailable', REVIEW_SOURCE_CHANGED: 'review.issueChanged' });
  function issueFrom(error) {
    const code = error?.errorCode;
    if (!Object.hasOwn(ISSUE_KEYS, code)) return null;
    const raw = error.response?.reviewIssue, archived = raw?.code === code ? raw.archivedReview : null;
    let archivedReview = null;
    if (archived?.status === 'done' && ['ai', 'rule'].includes(archived.mode) && archived.persistence === 'saved'
      && typeof archived.text === 'string' && archived.text.trim() && archived.text.length <= 32000
      && ['en-US', 'zh-CN'].includes(archived.contentLocale) && Number.isInteger(archived.seat) && archived.seat > 0 && archived.seat <= 128) {
      archivedReview = { status: 'done', mode: archived.mode, persistence: 'saved', text: archived.text,
        contentLocale: archived.contentLocale, seat: archived.seat, displayTexts: null };
      if (archived.displayTexts && typeof archived.displayTexts === 'object') {
        archivedReview.displayTexts = {};
        for (const locale of ['en-US', 'zh-CN']) if (typeof archived.displayTexts[locale] === 'string' && archived.displayTexts[locale].length <= 32000) {
          archivedReview.displayTexts[locale] = archived.displayTexts[locale];
        }
      }
    }
    return { code, archivedReview };
  }
  function mountIssue({ host }, { I18N, el, ln }) {
    const body = el('section', 'review-issue'); body.hidden = true; body.setAttribute('role', 'status');
    const title = ln('h4', null, 'review.issueTitle'), hint = ln('p', null, 'review.issueCorrupt');
    const guidance = ln('p', 'hint', 'review.issueGuidance'), action = ln('p', 'hint', 'review.issueBackupGuide');
    const archived = el('details', 'review-issue-archive'); archived.hidden = true;
    const archiveText = ln('p', 'review-issue-text', 'profile.text', { text: '' });
    archived.append(ln('summary', null, 'review.archiveAction'), ln('p', 'hint', 'review.archiveDisclaimer'), archiveText);
    body.append(title, hint, guidance, action, archived); host.appendChild(body);
    return { show(issue) {
      issue = issueFrom({ errorCode: issue?.code, response: { reviewIssue: issue } });
      body.hidden = !issue || !Object.hasOwn(ISSUE_KEYS, issue.code);
      if (body.hidden) { archived.hidden = true; archived.open = false; I18N.bind(archiveText, 'profile.text', { text: '' }); return; }
      body.dataset.reviewIssue = issue.code; I18N.bind(hint, ISSUE_KEYS[issue.code]);
      I18N.bind(action, issue.code === 'REVIEW_JOB_UNAVAILABLE' ? 'review.issueStorageGuide' : 'review.issueBackupGuide');
      archived.hidden = !issue.archivedReview;
      if (!archived.hidden) I18N.bind(archiveText, 'profile.text', () => ({ text: root.WWGameLocale.reviewText(issue.archivedReview, I18N.getLocale()) }));
      else { archived.open = false; I18N.bind(archiveText, 'profile.text', { text: '' }); }
    } };
  }
  function create({ api, readUrl, postUrl, postBody, saveUrl, saveBody, isAlive, onState, pollMs = 2000, maxMs = 90000 }) {
    let stopped = false, busy = null, controller = null, lastReview = null, lastIssue = null;
    const current = () => !stopped && isAlive();
    const paint = (status, review = lastReview, issue = lastIssue) => { if (current()) { lastIssue = issue; onState(status, review, issue); } };
    const delay = signal => new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, pollMs);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
    const execute = operation => {
      if (!current()) return Promise.resolve();
      if (busy) return busy;
      if (operation !== 'read' && lastIssue) return Promise.resolve(); // A verified blocked intent is not an invitation to regenerate/sync.
      const own = new AbortController(); controller = own;
      busy = (async () => {
        const write = operation !== 'read', generating = operation === 'generate';
        paint(write ? 'submitting' : 'checking');
        if (write) {
          try {
            const url = generating ? postUrl : saveUrl;
            if (!url) throw Error('REVIEW_READ_ONLY');
            const body = generating ? (typeof postBody === 'function' ? postBody() : postBody) : saveBody;
            await api('POST', url, body, { signal: own.signal });
          } catch (error) {
            // The server may have accepted the request. Check status explicitly; never retry POST automatically.
            if (!own.signal.aborted) paint('submit-error', lastReview, issueFrom(error) || lastIssue);
            return;
          }
        }
        const deadline = Date.now() + maxMs;
        while (current() && !own.signal.aborted) {
          const result = await api('GET', readUrl, undefined, { signal: own.signal });
          if (!current() || own.signal.aborted) return;
          if (!result || !Object.prototype.hasOwnProperty.call(result, 'review') || result.review !== null
            && (!result.review || !['running', 'done', 'error', 'interrupted'].includes(result.review.status))) throw Error('REVIEW_RESPONSE_INVALID');
          const review = result.review;
          lastReview = review;
          paint(review?.status || 'empty', review, null);
          if (review?.status !== 'running' && review?.persistence !== 'pending') return;
          if (Date.now() >= deadline) { paint('timeout', review); return; }
          await delay(own.signal);
        }
      })().catch(error => { if (!own.signal.aborted) paint('read-error', lastReview, issueFrom(error) || lastIssue); }).finally(() => {
        if (controller === own) { controller = null; busy = null; }
      });
      return busy;
    };
    return { read: () => execute('read'), generate: () => postUrl ? execute('generate') : Promise.resolve(),
      retrySave: () => saveUrl ? execute('save') : Promise.resolve(),
      dispose() { stopped = true; controller?.abort(); } };
  }

  function mountSaved({ host, pid, gameId, isAlive }, env) {
    const { api, I18N, el, ln, lb } = env;
    const body = el('section', 'saved-review'), open = lb('btn ghost', 'review.savedAction');
    open.type = 'button'; open.dataset.savedReview = 'open';
    const text = ln('p', 'saved-review-text', 'profile.text', { text: '' }); text.hidden = true;
    const status = ln('p', 'hint', 'review.savedHint'); status.setAttribute('role', 'status');
    const source = ln('p', 'hint', 'review.ruleTag'); source.hidden = true;
    const retry = lb('btn', 'review.retryInterrupted'); retry.type = 'button'; retry.hidden = true;
    retry.dataset.savedReview = 'retry';
    const sync = lb('btn', 'review.syncArchive'); sync.type = 'button'; sync.hidden = true; sync.dataset.savedReview = 'sync';
    const earlier = el('details', 'saved-review-earlier'), earlierText = ln('p', 'saved-review-text', 'profile.text', { text: '' }); earlier.hidden = true;
    earlier.append(ln('summary', null, 'review.previousSaved'), earlierText);
    body.append(open, status, text, source, earlier, sync, retry); host.appendChild(body);
    const issuePanel = mountIssue({ host: body }, { I18N, el, ln });
    const display = mountDisplay({ host: body, pid, gameId, isAlive, onSaved: () => reader.read() }, env);
    let currentReview = null, attempt = null;
    const reader = create({ api, readUrl: '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/review',
      postUrl: '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/review/retry', postBody: () => attempt,
      saveUrl: '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/review/save', saveBody: {},
      isAlive: () => isAlive() && body.isConnected, onState: (phase, review, issue) => {
        issuePanel.show(issue);
        body.dataset.reviewState = phase;
        currentReview = review;
        display.update(issue ? null : review);
        const unknown = ['read-error', 'submit-error', 'timeout'].includes(phase);
        open.disabled = ['checking', 'running', 'submitting'].includes(phase);
        retry.hidden = phase !== 'interrupted'; retry.disabled = open.disabled;
        sync.hidden = unknown || review?.status !== 'done' || !['failed', 'recovery'].includes(review.persistence);
        sync.disabled = open.disabled;
        earlier.hidden = !!issue || !review?.previousReview?.text;
        if (!earlier.hidden) I18N.bind(earlierText, 'profile.text', () => ({ text: root.WWGameLocale.reviewText(review.previousReview, I18N.getLocale()) }));
        if (!issue && review?.status === 'done' && review.text) {
          text.hidden = false; open.hidden = !unknown; source.hidden = false;
          I18N.bind(text, 'profile.text', () => ({ text: root.WWGameLocale.reviewText(review, I18N.getLocale()) }));
          I18N.bind(source, review.mode === 'ai' ? 'review.aiTag' : 'review.ruleTag', () => ({ reason: root.WWGameLocale.reviewReason(review, I18N.getLocale()) }));
          if (unknown) { I18N.bind(open, 'review.checkStatus'); I18N.bind(open, 'review.checkStatus', null, 'aria-label'); }
          I18N.bind(status, issue ? 'review.issueStatus' : unknown ? 'review.syncUnknown' : review.persistence === 'failed' ? 'review.memoryOnly' : review.persistence === 'pending' ? 'review.saving' : review.persistence === 'recovery' ? 'review.recoverySaved'
            : review.displayOrigin === 'saved-facts' ? 'review.rebuiltHint' : 'review.savedHint');
        } else {
          open.hidden = false;
          if (unknown || phase === 'interrupted') {
            I18N.bind(open, 'review.checkStatus'); I18N.bind(open, 'review.checkStatus', null, 'aria-label');
          }
          text.hidden = true; source.hidden = true;
          I18N.bind(status, issue ? 'review.issueStatus' : phase === 'interrupted' ? review.mayHaveCharged === false ? 'review.interruptedMock' : 'review.interrupted' : ['checking', 'submitting', 'running'].includes(phase) ? 'game.reviewLoading'
          : phase === 'timeout' ? 'game.reviewTimeout' : phase === 'empty' ? 'review.noneSaved' : 'review.readFailed');
        }
      } });
    open.addEventListener('click', () => { void reader.read(); });
    sync.addEventListener('click', () => {
      if (!isAlive() || !body.isConnected || sync.disabled || sync.hidden) return;
      void reader.retrySave();
    });
    retry.addEventListener('click', () => {
      if (!isAlive() || !body.isConnected || retry.disabled || currentReview?.status !== 'interrupted') return;
      if (!root.confirm?.(I18N.t(currentReview.mayHaveCharged === false ? 'review.retryMockConfirm' : 'review.retryConfirm')) || !isAlive() || !body.isConnected) return;
      if (!root.crypto?.randomUUID) { I18N.bind(status, 'review.readFailed'); return; }
      attempt = { confirmRetry: true, expectedRequestId: currentReview.requestId || null, requestId: root.crypto.randomUUID() };
      void reader.generate();
    });
    return { ...reader, dispose() { display.dispose(); reader.dispose(); } };
  }

  function mountDisplay({ host, pid, gameId, isAlive, onSaved }, { api, I18N, el, ln, lb, state }) {
    const panel = el('section', 'review-display'); panel.hidden = true;
    const entry = lb('btn ghost', 'review.displayEdit'); entry.type = 'button'; entry.dataset.reviewDisplay = 'open';
    const form = el('div', 'review-display-form'); form.hidden = true;
    const note = ln('p', 'hint', 'review.displayHint'), label = el('label'), field = el('textarea');
    field.maxLength = 32000; field.rows = 6; field.dataset.reviewDisplay = 'text'; field.value = '';
    I18N.bind(field, 'review.displayLabel', null, 'aria-label');
    label.append(ln('span', null, 'review.displayLabel'), field);
    const status = ln('p', 'hint', 'review.displayHint'); status.setAttribute('role', 'status');
    const actions = el('div', 'btnrow'), save = lb('btn primary', 'review.displaySave'), preview = lb('btn', 'review.displayPreview'), cancel = lb('btn ghost', 'common.cancel');
    for (const [node, id] of [[save, 'save'], [preview, 'preview'], [cancel, 'cancel']]) { node.type = 'button'; node.dataset.reviewDisplay = id; }
    actions.append(save, preview, cancel); form.append(note, label, status, actions); panel.append(entry, form); host.appendChild(panel);
    const url = '/api/profiles/' + pid + '/games/' + encodeURIComponent(gameId) + '/review/display';
    let review = null, data = null, baseline = '', busy = false, uncertain = false, stopped = false, generation = 0, controller = null;
    const draftKey = 'ww.review-display-draft:' + pid + ':' + gameId;
    const clearDraft = () => { try { root.sessionStorage?.removeItem(draftKey); } catch (_) { /* optional session backup */ } };
    const backup = () => { if (!dirty()) return; try { root.sessionStorage?.setItem(draftKey, JSON.stringify({ text: field.value, sourceHash: data?.sourceHash, uncertain })); } catch (_) { /* live form remains authoritative */ } };
    const current = () => !stopped && isAlive() && panel.isConnected;
    const dirty = () => !form.hidden && field.value !== baseline;
    const guardedDirty = () => current() && dirty();
    const paint = () => {
      entry.disabled = busy; save.disabled = busy || uncertain || !data; preview.disabled = busy || uncertain || !data;
      field.disabled = busy; I18N.bind(entry, uncertain ? 'review.displayCheck' : 'review.displayEdit');
    };
    const valid = value => value && /^[a-f0-9]{64}$/.test(value.sourceHash || '') && value.targetLocale === 'en-US'
      && ['current', 'stale', 'missing'].includes(value.status) && (!value.translation || Number.isSafeInteger(value.translation.revision) && value.translation.revision > 0);
    const request = async kind => {
      if (!current() || busy || kind !== 'read' && (uncertain || !data)) return;
      if (kind === 'preview' && (!root.confirm?.(I18N.t('review.displayPaidConfirm')) || !current())) return;
      if (kind === 'save' && (!field.value.trim() || field.value.length > 32000 || /\p{Script=Han}/u.test(field.value))) { I18N.bind(status, 'review.displayInvalid'); return; }
      const my = ++generation, own = new AbortController(); controller = own; busy = true; paint();
      I18N.bind(status, kind === 'read' ? 'common.loading' : kind === 'save' ? 'review.displaySaving' : 'review.displayTranslating');
      const hadDraft = dirty(), expected = data && { targetLocale: 'en-US', sourceHash: data.sourceHash, expectedRevision: data.translation?.revision || 0 };
      try {
        const result = await api(kind === 'read' ? 'GET' : kind === 'save' ? 'PUT' : 'POST', url + (kind === 'preview' ? '/preview' : ''),
          kind === 'read' ? undefined : { ...expected, ...(kind === 'save' ? { text: field.value } : { confirmPaid: true }) }, { signal: own.signal });
        if (!current() || generation !== my || own.signal.aborted) return;
        if (!valid(result) || kind === 'preview' && (!result.text || /\p{Script=Han}|```/u.test(result.text))) throw Error('REVIEW_DISPLAY_RESPONSE_INVALID');
        if (kind === 'preview') { field.value = result.text; backup(); I18N.bind(status, 'review.displayPreviewReady'); }
        else {
          data = result; uncertain = false;
          if (kind === 'save' || !hadDraft) { field.value = result.translation?.text || ''; baseline = field.value; }
          I18N.bind(status, result.status === 'stale' ? 'review.displayStale' : hadDraft && kind === 'read' ? 'review.displayDraftKept' : 'review.displayReady');
          if (kind === 'save') { clearDraft(); form.hidden = true; entry.hidden = false; await onSaved?.(); if (current()) entry.focus?.(); }
        }
      } catch (error) {
        if (!current() || generation !== my || own.signal.aborted) return;
        if (kind === 'save') uncertain = true;
        backup();
        I18N.bind(status, error.status === 409 ? 'review.displayConflict' : kind === 'save' ? 'review.displayUnknown' : 'review.displayFailed');
        entry.hidden = false;
      } finally { if (generation === my) { busy = false; controller = null; if (current()) paint(); } }
    };
    field.addEventListener('input', backup);
    entry.addEventListener('click', () => { if (!current() || busy) return; form.hidden = false; entry.hidden = true;
      try { const draft = JSON.parse(root.sessionStorage?.getItem(draftKey) || 'null');
        if (draft && typeof draft.text === 'string' && draft.text.length <= 32000 && !dirty()) { field.value = draft.text; uncertain = !!draft.uncertain; }
      } catch (_) { /* malformed session data cannot authorize a write */ }
      void request('read').then(() => { if (current() && !form.hidden) { field.focus?.({ preventScroll: true }); form.scrollIntoView?.({ block: 'start' }); } }); });
    save.addEventListener('click', () => { void request('save'); }); preview.addEventListener('click', () => { void request('preview'); });
    cancel.addEventListener('click', () => {
      if (!current() || dirty() && !root.confirm?.(I18N.t('review.displayDiscard'))) return;
      generation++; controller?.abort(); controller = null; busy = false; field.value = baseline;
      clearDraft();
      form.hidden = true; entry.hidden = false; paint(); entry.focus?.();
    });
    if (state) state.reviewDisplayDirty = guardedDirty;
    return { update(value) {
      if (!current()) return;
      if (review && value && (review.text !== value.text || review.at !== value.at)) {
        backup(); generation++; controller?.abort(); controller = null; busy = false;
        uncertain = true; data = null; I18N.bind(status, 'review.displayConflict');
      }
      review = value;
      panel.hidden = value?.status !== 'done' || value.mode !== 'ai' || !(/\p{Script=Han}/u.test(value.text || '') || value.displayCopy || value.displayCopyError);
      if (panel.hidden) { generation++; controller?.abort(); controller = null; busy = false; } paint();
    }, isDirty: guardedDirty, dispose() { backup(); stopped = true; generation++; controller?.abort(); if (state?.reviewDisplayDirty === guardedDirty) state.reviewDisplayDirty = null; } };
  }
  root.WWReviewReader = { create, mountSaved, mountIssue, issueFrom, mountDisplay };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.WWReviewReader;
})(typeof window !== 'undefined' ? window : globalThis);
