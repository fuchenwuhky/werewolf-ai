/** One recovery surface for both clients. Receipts/tokens never enter DOM or drafts. */
'use strict';
(function (root) {
  function mount(container, deps) {
    const d = deps; const w = d.wizard; const i = d.I18N;
    let busy = false; let disposed = false; let failure = null;
    const current = () => !disposed && container.isConnected && d.isCurrent();
    const node = (tag, cls, key) => {
      const n = document.createElement(tag); if (cls) n.className = cls;
      if (key) i.bind(n, key); return n;
    };
    container.classList.add('creation-recovery');
    const caption = node('p', 'creation-kicker', 'creation.caption');
    const title = node('h3', 'creation-title');
    const status = node('p', 'creation-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    const detail = node('p', 'hint creation-detail');
    const reference = node('p', 'hint creation-reference');
    if (w.frozen?.requestId) i.bind(reference, 'creation.reference', { id: w.frozen.requestId.slice(0, 8) });
    const actions = node('div', 'creation-actions');
    const proceed = node('button', 'btn primary', 'creation.continue'); proceed.type = 'button'; proceed.dataset.creationAction = 'continue';
    const retry = node('button', 'btn primary', 'creation.retry'); retry.type = 'button'; retry.dataset.creationAction = 'retry';
    const lookup = node('button', 'btn ghost', 'setup.lookupAgain'); lookup.type = 'button'; lookup.dataset.creationAction = 'lookup';
    const matches = node('button', 'btn ghost', 'creation.matches'); matches.type = 'button'; matches.dataset.creationAction = 'matches';
    actions.append(proceed, retry, lookup, matches);
    container.replaceChildren(caption, title, status, detail, reference, actions);
    if (d.actionsContainer) d.actionsContainer.replaceChildren(actions);
    function update() {
      if (!current()) return;
      const r = w.lastResult || {}; const state = !r.queryError ? r.existing?.state : null;
      const receipt = state === 'created' ? r.existing.receipt : null;
      const corrupt = r.errorCode === 'CREATE_DRAFT_CORRUPT';
      const key = corrupt ? 'corrupt' : w.legacyUnknown ? 'legacy' : state === 'created' ? (receipt.finished ? 'finished' : 'found')
        : state === 'pending' ? 'pending' : state === 'absent' ? 'absent' : 'unknown';
      container.dataset.creationState = key;
      container.setAttribute('aria-busy', String(busy));
      i.bind(title, `creation.${key}Title`);
      i.bind(detail, `creation.${key}Hint`);
      i.bind(status, busy ? 'creation.working' : 'creation.' + key + 'Status');
      if (!busy && (failure || r.lookupCode || state !== 'created' && r.causeCode)) {
        const problem = failure || (r.lookupCode ? { errorCode: r.lookupCode, params: r.lookupParams }
          : { errorCode: r.causeCode, params: r.causeParams });
        i.bind(status, 'profile.text', () => ({ text: i.errorMessage(problem, 0) }));
      }
      proceed.hidden = !receipt || receipt.finished;
      if (receipt) i.bind(proceed, receipt.started ? 'creation.continue' : 'creation.startOriginal');
      retry.hidden = !['absent', 'pending'].includes(state) || w.legacyUnknown || corrupt;
      reference.hidden = !w.frozen?.requestId;
      [proceed, retry, lookup, matches].forEach(n => { n.disabled = busy; });
    }
    async function run(action) {
      if (busy || !current()) return;
      busy = true; failure = null; update();
      try { await action(); }
      catch (error) { failure = { errorCode: error?.response?.errorCode || error?.errorCode || 'CREATE_UNKNOWN', params: error?.response?.params || error?.params }; }
      finally { busy = false; update(); }
    }
    const refresh = () => run(() => w.checkUnknown(d.query));
    // A submit already looked up its result. Do not hide useful timeout feedback
    // behind an immediate second lookup; restored drafts still need their first lookup.
    const initialize = () => w.lastResult?.queryError === 'lookup_required' ? refresh() : Promise.resolve();
    lookup.addEventListener('click', refresh);
    retry.addEventListener('click', () => run(async () => {
      if (!d.confirmRetry(i.t('creation.retryConfirm'))) return;
      const result = await w.retryUnknown({ create: d.create, queryExisting: d.query, locale: i.getLocale() }, { explicit: true });
      if (current() && result?.allowed) await d.onCreated(result.created, current);
    }));
    proceed.addEventListener('click', () => run(async () => {
      const receipt = w.lastResult?.existing?.receipt;
      if (!receipt || w.lastResult.queryError || receipt.finished) return;
      if (!receipt.started && !receipt.mock && !d.confirmRetry(i.t('creation.startRealConfirm'))) return;
      await d.onContinue(receipt, current);
    }));
    matches.addEventListener('click', () => { if (!busy && current()) d.onMatches(); });
    update();
    return { refresh, initialize, dispose: () => { disposed = true; } };
  }
  const api = { mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WWSetupRecoveryUI = api;
})(typeof window === 'undefined' ? globalThis : window);
