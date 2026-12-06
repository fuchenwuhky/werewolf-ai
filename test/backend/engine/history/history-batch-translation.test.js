'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const UI = require('../../../../web/shared/public-history-ui');

function mockDom() {
  const nodes = [];
  const el = (tag, cls = '') => {
    const classes = new Set((cls || '').split(' ').filter(Boolean));
    const n = {
      tag,
      dataset: {},
      children: [],
      events: {},
      isConnected: true,
      hidden: false,
      disabled: false,
      get className() { return [...classes].join(' '); },
      classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
      append(...xs) { this.children.push(...xs); xs.forEach(x => { if (x && typeof x === 'object') x.parentElement = this; }); },
      appendChild(x) { this.append(x); return x; },
      remove() { this.isConnected = false; if (this.parentElement) { const idx = this.parentElement.children.indexOf(this); if (idx >= 0) this.parentElement.children.splice(idx, 1); } },
      addEventListener(type, fn) { this.events[type] = fn; },
      setAttribute(k, v) { this[k] = v; },
      click() { if (this.events.click && !this.disabled && !this.hidden) return this.events.click(); }
    };
    nodes.push(n);
    return n;
  };
  const I18N = {
    bind(n, key, vars) { n.key = key; n.vars = vars; return n; },
    t: (key, vars) => key + (vars ? JSON.stringify(vars) : ''),
    getLang: () => 'en',
    getLocale: () => 'en-US'
  };
  const ln = (tag, cls, key, vars) => I18N.bind(el(tag, cls), key, vars);
  const lb = (cls, key, icon, vars) => I18N.bind(el('button', cls), key, vars);
  const doc = {
    addEventListener() {},
    removeEventListener() {}
  };
  return { el, ln, lb, I18N, doc, nodes };
}

function makeRowItem(seq, text, { needsTranslation = true, displayRevision = 0, displayStatus = 'missing', editable = true, invalidPayload = false } = {}) {
  const rowEl = { isConnected: true, _paintCalls: 0, _paintRow() { this._paintCalls++; } };
  const event = {
    seq,
    type: 'speech',
    actor: 1,
    text,
    presentation: {
      needsTranslation,
      displayRevision,
      displayStatus,
      editable,
      invalidPayload,
      englishText: displayRevision > 0 ? 'Translated ' + seq : '',
      sourceHash: 'hash-' + seq,
      sourceEventHash: 'event-hash-' + seq
    }
  };
  return { event, element: rowEl, privateScope: null, token: null };
}

test('filterBatchItems correctly selects untranslated items and protects manual revisions', () => {
  const items = [
    makeRowItem(1, '第一句发言', { needsTranslation: true }),
    makeRowItem(2, '第二句发言', { needsTranslation: false, englishText: 'Second speech' }),
    makeRowItem(3, '第三句发言', { needsTranslation: false, displayRevision: 1, displayStatus: 'current' }), // Manual revision: must be excluded!
    makeRowItem(4, '第四句发言', { needsTranslation: true, displayRevision: 1, displayStatus: 'stale' }), // Stale: can be batch translated
    makeRowItem(5, '第五句发言', { needsTranslation: true, editable: false }), // Not editable: excluded
    makeRowItem(6, '第六句发言', { needsTranslation: true, invalidPayload: true }), // Invalid: excluded
    { event: { seq: 7, text: '无 presentation' } }
  ];

  const filtered = UI.filterBatchItems(items);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].event.seq, 1);
  assert.equal(filtered[1].event.seq, 4);
});

test('mountBatchTranslation displays missing count, budget summary, and handles empty state', () => {
  const { el, ln, lb, I18N, doc } = mockDom();
  const host = el('div');
  const env = { I18N, el, ln, lb, document: doc, confirm: () => true, api: async () => ({}) };

  const batchBar = UI.mountBatchTranslation({ host, pid: 'pid-1', gameId: 'game-1', isAlive: () => true }, env);

  // Initially empty: bar should be hidden
  assert.equal(batchBar.bar.hidden, true);

  // Add 3 rows
  batchBar.addRow(makeRowItem(1, '发言1'));
  batchBar.addRow(makeRowItem(2, '发言2'));
  batchBar.addRow(makeRowItem(3, '发言3'));

  assert.equal(batchBar.bar.hidden, false);
  const summary = batchBar.bar.children.find(c => c.className.includes('history-translation-summary'));
  const budget = batchBar.bar.children.find(c => c.className.includes('history-translation-budget'));
  const actions = batchBar.bar.children.find(c => c.className.includes('history-translation-actions'));
  const batchBtn = actions.children.find(c => c.className.includes('history-batch-btn'));

  assert.equal(summary.key, 'history.missingCount');
  assert.deepEqual(summary.vars, { count: 3 });
  assert.equal(budget.key, 'history.budgetSummary');
  assert.equal(batchBtn.hidden, false);
  assert.deepEqual(batchBtn.vars, { count: 3 });

  // Add more rows to test max 10 boundary in button text
  for (let i = 4; i <= 15; i++) {
    batchBar.addRow(makeRowItem(i, '发言' + i));
  }
  assert.deepEqual(summary.vars, { count: 15 });
  assert.deepEqual(batchBtn.vars, { count: 10 }); // bounded to 10
});

test('mountBatchTranslation runs sequential bounded batch with progress, DOM update, and Chinese preservation', async () => {
  const { el, ln, lb, I18N, doc } = mockDom();
  const host = el('div');
  const apiCalls = [];
  let inFlight = 0;
  let maxConcurrency = 0;

  const env = {
    I18N, el, ln, lb, document: doc,
    confirm: () => true,
    api: async (method, url, body, options) => {
      inFlight++;
      if (inFlight > maxConcurrency) maxConcurrency = inFlight;
      apiCalls.push({ method, url, body, options });
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      if (method === 'POST') {
        return { text: 'Translated text for ' + url };
      }
      return { translation: { text: body.text, revision: 1 } };
    }
  };

  const batchBar = UI.mountBatchTranslation({ host, pid: 'pid-1', gameId: 'game-1', isAlive: () => true }, env);
  const row1 = makeRowItem(1, '我是预言家');
  const row2 = makeRowItem(2, '昨晚查了2号');
  batchBar.addRow(row1);
  batchBar.addRow(row2);

  const actions = batchBar.bar.children.find(c => c.className.includes('history-translation-actions'));
  const batchBtn = actions.children.find(c => c.className.includes('history-batch-btn'));

  // Trigger batch
  await batchBtn.click();

  // Concurrency must be strictly 1
  assert.equal(maxConcurrency, 1);
  // 2 items * 2 requests (POST preview + PUT) = 4 calls
  assert.equal(apiCalls.length, 4);
  assert.equal(apiCalls[0].method, 'POST');
  assert.match(apiCalls[0].url, /\/history\/translations\/1\/preview/);
  assert.equal(apiCalls[1].method, 'PUT');
  assert.match(apiCalls[1].url, /\/history\/translations\/1/);
  assert.equal(apiCalls[2].method, 'POST');
  assert.match(apiCalls[2].url, /\/history\/translations\/2\/preview/);
  assert.equal(apiCalls[3].method, 'PUT');
  assert.match(apiCalls[3].url, /\/history\/translations\/2/);

  // Original Chinese must remain intact
  assert.equal(row1.event.text, '我是预言家');
  assert.equal(row2.event.text, '昨晚查了2号');

  // Presentation updated
  assert.equal(row1.event.presentation.needsTranslation, false);
  assert.equal(row1.event.presentation.displayStatus, 'current');
  assert.equal(row1.event.presentation.displayRevision, 1);
  assert.equal(row1.element._paintCalls, 1);
  assert.equal(row2.element._paintCalls, 1);

  // All translated now
  const summary = batchBar.bar.children.find(c => c.className.includes('history-translation-summary'));
  assert.equal(summary.key, 'history.allTranslated');
  assert.equal(batchBtn.hidden, true);
});

test('mountBatchTranslation clean cancellation preserves completed items', async () => {
  const { el, ln, lb, I18N, doc } = mockDom();
  const host = el('div');
  const apiCalls = [];
  let cancelBtnRef = null;

  const env = {
    I18N, el, ln, lb, document: doc,
    confirm: () => true,
    api: async (method, url, body, options) => {
      apiCalls.push({ method, url, body });
      if (url.includes('/translations/2/preview') && cancelBtnRef) {
        cancelBtnRef.click();
      }
      if (options?.signal?.aborted) throw new Error('Aborted');
      if (method === 'POST') return { text: 'Translated ' + url };
      return { translation: { text: body.text, revision: 1 } };
    }
  };

  const batchBar = UI.mountBatchTranslation({ host, pid: 'pid-1', gameId: 'game-1', isAlive: () => true }, env);
  const row1 = makeRowItem(1, '发言1');
  const row2 = makeRowItem(2, '发言2');
  const row3 = makeRowItem(3, '发言3');
  batchBar.addRow(row1);
  batchBar.addRow(row2);
  batchBar.addRow(row3);

  const actions = batchBar.bar.children.find(c => c.className.includes('history-translation-actions'));
  const batchBtn = actions.children.find(c => c.className.includes('history-batch-btn'));
  cancelBtnRef = actions.children.find(c => c.className.includes('history-cancel-btn'));

  await batchBtn.click();

  const progress = batchBar.bar.children.find(c => c.className.includes('history-translation-progress'));
  assert.equal(progress.key, 'history.translateCancelled');

  // First item was completed and preserved
  assert.equal(row1.event.presentation.needsTranslation, false);
  assert.equal(row1.event.presentation.displayStatus, 'current');
  assert.equal(row1.event.text, '发言1'); // Chinese original intact

  // Later item was not translated
  assert.equal(row3.event.presentation.needsTranslation, true);
});

test('mountBatchTranslation error handling stops queue and reports failed seq', async () => {
  const { el, ln, lb, I18N, doc } = mockDom();
  const host = el('div');

  const env = {
    I18N, el, ln, lb, document: doc,
    confirm: () => true,
    api: async (method, url, body) => {
      if (url.includes('/translations/2/preview')) {
        const err = new Error('Rate limit exceeded');
        err.errorCode = 'HISTORY_DISPLAY_RATE_LIMITED';
        throw err;
      }
      if (method === 'POST') return { text: 'Preview text' };
      return { translation: { text: body.text, revision: 1 } };
    }
  };

  const batchBar = UI.mountBatchTranslation({ host, pid: 'pid-1', gameId: 'game-1', isAlive: () => true }, env);
  const row1 = makeRowItem(1, '发言1');
  const row2 = makeRowItem(2, '发言2');
  batchBar.addRow(row1);
  batchBar.addRow(row2);

  const actions = batchBar.bar.children.find(c => c.className.includes('history-translation-actions'));
  const batchBtn = actions.children.find(c => c.className.includes('history-batch-btn'));

  await batchBtn.click();

  const progress = batchBar.bar.children.find(c => c.className.includes('history-translation-progress'));
  assert.equal(progress.key, 'history.translateFailed');
  assert.deepEqual(progress.vars, { seq: 2, error: 'HISTORY_DISPLAY_RATE_LIMITED' });

  // Row 1 succeeded and remains saved
  assert.equal(row1.event.presentation.needsTranslation, false);
  assert.equal(row1.event.presentation.displayStatus, 'current');

  // Row 2 failed and remains untranslated
  assert.equal(row2.event.presentation.needsTranslation, true);
});

test('mountBatchTranslation disposal and reset cleanly abort and clean up', () => {
  const { el, ln, lb, I18N, doc } = mockDom();
  const host = el('div');
  const env = { I18N, el, ln, lb, document: doc, confirm: () => true, api: async () => ({}) };

  const batchBar = UI.mountBatchTranslation({ host, pid: 'pid-1', gameId: 'game-1', isAlive: () => true }, env);
  batchBar.addRow(makeRowItem(1, '发言1'));
  assert.equal(batchBar.bar.hidden, false);

  batchBar.reset();
  assert.equal(batchBar.bar.hidden, true);

  batchBar.addRow(makeRowItem(2, '发言2'));
  assert.equal(batchBar.bar.hidden, false);

  batchBar.dispose();
  assert.equal(batchBar.bar.isConnected, false);
});
