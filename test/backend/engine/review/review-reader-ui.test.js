'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const Reader = require('../../../../web/shared/review-reader'), L = require('../../../../web/shared/game-locale');
const { impl } = require('../../../helpers/helpers-mobile-notes');
const tick = () => new Promise(resolve => setImmediate(resolve));
const completed = { status: 'done', mode: 'rule', text: 'Header\n\nEvidence', displayTexts: { 'en-US': 'Header\n\nEvidence' } };

test('reader opening, running polling and reopening are GET only; generation is explicit and deduplicated', async () => {
  const requests = [], states = []; let reads = 0;
  const r = Reader.create({ readUrl: '/saved', postUrl: '/generate', postBody: { token: 'fixed' }, isAlive: () => true, pollMs: 1,
    api: async (method, url, body) => { requests.push({ method, url, body }); return { review: reads++ ? completed : { status: 'running' } }; },
    onState: s => states.push(s) });
  const a = r.read(); assert.equal(r.read(), a); await a;
  assert.deepEqual(requests.map(x => x.method), ['GET', 'GET']); assert.deepEqual(states, ['checking', 'running', 'done']);
  const b = r.generate(); assert.equal(r.generate(), b); await b;
  assert.equal(requests.filter(x => x.method === 'POST').length, 1); assert.deepEqual(requests[2].body, { token: 'fixed' });
  await r.read(); assert.equal(requests.filter(x => x.method === 'POST').length, 1); r.dispose();
});

test('closing and profile generation changes discard late replies, abort work and do not poll a different game', async () => {
  for (const cause of ['dispose', 'epoch']) {
    let alive = true, resolve, signal; const states = [], requests = [];
    const r = Reader.create({ readUrl: '/A?token=A', postUrl: '/A', postBody: { token: 'A' }, isAlive: () => alive,
      onState: s => states.push(s), api: async (method, url, body, options) => { signal = options.signal; requests.push({ method, url, body }); return new Promise(r => { resolve = r; }); } });
    const task = r.generate(); if (cause === 'dispose') r.dispose(); else alive = false;
    resolve({ accepted: true }); await task;
    assert.deepEqual(states, ['submitting']); assert.equal(requests.length, 1);
    if (cause === 'dispose') assert.equal(signal.aborted, true); r.dispose();
  }
});

test('unknown submit/read state or a polling timeout never retries POST; explicit status check stays read only', async () => {
  for (const fail of ['submit', 'read', 'timeout', 'invalid']) {
    let calls = 0; const methods = [], phases = [];
    const r = Reader.create({ readUrl: '/saved', postUrl: '/generate', isAlive: () => true, pollMs: 1, maxMs: 2,
      onState: s => phases.push(s), api: async method => {
        methods.push(method); calls++;
        if (fail === 'submit' && calls === 1 || fail === 'read' && method === 'GET') throw Error('offline');
        return fail === 'invalid' ? {} : { review: fail === 'timeout' ? { status: 'running' } : completed };
      } });
    await r.generate(); assert.equal(methods.filter(m => m === 'POST').length, 1);
    assert.equal(phases.at(-1), fail === 'submit' ? 'submit-error' : fail === 'timeout' ? 'timeout' : 'read-error');
    await r.read(); assert.equal(methods.filter(m => m === 'POST').length, 1); r.dispose();
  }
});

test('dispose interrupts a pending polling timer; malformed states do not invent a saved review', async () => {
  let reads = 0; const phases = [];
  const r = Reader.create({ readUrl: '/saved', isAlive: () => true, pollMs: 5000, onState: s => phases.push(s),
    api: async () => { reads++; return { review: { status: 'running' } }; } });
  const task = r.read(); await tick(); r.dispose(); await task;
  assert.equal(reads, 1); assert.deepEqual(phases, ['checking', 'running']);
  for (const result of [false, { review: false }, { review: { status: 'wrong' } }]) {
    const phases = [], bad = Reader.create({ readUrl: '/saved', isAlive: () => true, api: async () => result, onState: s => phases.push(s) });
    await bad.read(); assert.equal(phases.at(-1), 'read-error'); bad.dispose();
  }
});

test('saving status polls read-only until persisted; retry saving uses a separate disk-only route and retains text on reply loss', async () => {
  let pending = true, fail = false; const calls = [], phases = [];
  const r = Reader.create({ readUrl: '/review', postUrl: '/generate', saveUrl: '/review/save', saveBody: { token: 'fixed' },
    isAlive: () => true, pollMs: 1, api: async (method, url, body) => {
      calls.push({ method, url, body });
      if (method === 'POST') { if (fail) throw Error('reply lost'); return { ok: true }; }
      const persistence = pending ? 'pending' : fail ? 'failed' : 'saved'; pending = false;
      return { review: { ...completed, persistence } };
    }, onState: (phase, review) => phases.push({ phase, review }) });
  await r.read(); assert.deepEqual(calls.map(c => c.method), ['GET', 'GET']);
  assert.equal(phases.at(-1).review.persistence, 'saved');
  fail = true; await r.read(); await r.retrySave();
  assert.equal(phases.at(-1).phase, 'submit-error'); assert.equal(phases.at(-1).review.text, completed.text);
  assert.deepEqual(calls.find(c => c.method === 'POST'), { method: 'POST', url: '/review/save', body: { token: 'fixed' } });
  fail = false; await r.retrySave(); assert.equal(phases.at(-1).review.persistence, 'saved');
  assert.equal(calls.some(c => c.url === '/generate'), false); r.dispose();
});

function mobile({ saved = null, api: request } = {}) {
  const nodes = [], calls = []; let teardown, epoch = 0;
  const el = (tag, cls = '') => {
    const classes = new Set((cls || '').split(' '));
    const n = { tag, dataset: {}, children: [], events: {}, isConnected: true,
      get className() { return [...classes].join(' '); }, classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
      append(...xs) { this.children.push(...xs); }, appendChild(x) { this.append(x); },
      addEventListener(type, fn) { this.events[type] = fn; }, setAttribute() {} }; nodes.push(n); return n;
  };
  const I18N = { bind(n, key, vars) { n.key = key; n.vars = vars; return n; }, t: key => key, getLocale: () => 'en-US' };
  const scope = { state: { profileId: 'P', game: { gameId: 'A', playerToken: 'token-A' }, view: { finished: true, mock: true, players: [], review: saved } },
    el, I18N, encodeURIComponent, document: { getElementById: id => nodes.find(n => n.id === id) },
    ln: (tag, cls, key, vars) => I18N.bind(el(tag, cls), key, vars), lb: (cls, key) => I18N.bind(el('button', cls), key),
    getRequestGuard: () => ({ begin: () => epoch, isCurrent: ticket => ticket === epoch }),
    openModal(_body, options) { teardown = options.onTeardown; }, closeModalTop() { nodes.forEach(n => { n.isConnected = false; }); teardown(); },
    api: async (method, url, body, options) => { calls.push({ method, url, body }); if (url === '/api/stats') return { experiences: {} };
      return request ? request(method, url, body, options) : { review: saved }; } };
  scope.window = { WWGameLocale: L, WWReviewReader: Reader }; vm.createContext(scope);
  vm.runInContext(impl('openSummarySheet') + '\n' + impl('requestReview'), scope);
  return { scope, nodes, calls, advanceEpoch() { epoch++; }, node: action => nodes.find(n => n.dataset.reviewAction === action), review: () => nodes.find(n => n.id === 'm-review-box') };
}

test('actual summary opens with an authenticated read, displays saved paragraphs and offers no duplicate generate', async () => {
  for (const saved of [null, completed]) {
    const m = mobile({ saved }); await m.scope.openSummarySheet(); await tick();
    assert.equal(m.calls.filter(c => c.method === 'POST').length, 0);
    assert.equal(m.calls[0].url, '/api/games/A/review?token=token-A');
    assert.equal(m.node('generate').hidden, !!saved); assert.equal(m.node('check').hidden, true);
    assert.equal(m.review().hidden, !saved); assert.equal(m.review().className, 'm-review-body');
    if (saved) { assert.equal(m.review().vars().text, completed.text); assert.ok(m.node('close').className.includes('primary')); }
    else { await m.scope.requestReview(); assert.equal(m.calls.filter(c => c.method === 'POST').length, 1); }
    m.scope.closeModalTop();
  }
});

test('actual summary drops late data after close, match/token switch and A→B→A profile generation changes', async () => {
  for (const change of ['close', 'game', 'token', 'epoch']) {
    let resolve;
    const m = mobile({ api: async () => new Promise(r => { resolve = r; }) }); await m.scope.openSummarySheet();
    const before = m.nodes.find(n => n.className.includes('m-review-status')).key;
    if (change === 'close') m.scope.closeModalTop();
    if (change === 'game') m.scope.state.game.gameId = 'B';
    if (change === 'token') m.scope.state.game.playerToken = 'token-B';
    if (change === 'epoch') m.advanceEpoch();
    resolve({ review: completed }); await m.review()._reviewReader.read();
    assert.equal(m.scope.state.view.review, null); assert.equal(m.nodes.find(n => n.className.includes('m-review-status')).key, before);
    assert.equal(m.calls.filter(c => c.method === 'POST').length, 0); m.scope.closeModalTop();
  }
});

test('actual summary exposes only Check status after an unknown POST response; a second click is GET only', async () => {
  let review = null;
  const m = mobile({ api: async method => { if (method === 'POST') { review = completed; throw Error('response lost'); } return { review }; } });
  await m.scope.openSummarySheet(); await tick(); await m.scope.requestReview();
  assert.equal(m.node('generate').hidden, true); assert.equal(m.node('check').hidden, false);
  m.node('check').events.click(); await tick();
  assert.equal(m.review().vars().text, completed.text); assert.equal(m.calls.filter(c => c.method === 'POST').length, 1); m.scope.closeModalTop();
});

test('actual mobile summary exposes a disk-only retry, preserves visible text and promotes Close only after saving succeeds', async () => {
  let persistence = 'failed';
  const m = mobile({ saved: { ...completed, persistence }, api: async (method, url) => {
    if (method === 'POST') { assert.equal(url, '/api/games/A/review/save'); persistence = 'saved'; return { ok: true }; }
    return { review: { ...completed, persistence } };
  } });
  await m.scope.openSummarySheet(); await tick();
  assert.equal(m.node('retry-save').hidden, false); assert.equal(m.node('generate').hidden, true);
  assert.equal(m.review().vars().text, completed.text); assert.ok(!m.node('close').className.includes('primary'));
  m.node('retry-save').events.click(); await tick(); await m.review()._reviewReader.read();
  assert.equal(m.node('retry-save').hidden, true); assert.ok(m.node('close').className.includes('primary'));
  assert.equal(m.calls.filter(c => c.method === 'POST').length, 1); m.scope.closeModalTop();
});

test('shared saved-history control handles absence and old rule projection without generating; disposal guards late replies', async () => {
  globalThis.WWGameLocale = L;
  try {
    for (const saved of [null, { ...completed, displayOrigin: 'saved-facts' }]) {
      const m = mobile(), host = { appendChild() {} }, env = m.scope, calls = [];
      const reader = Reader.mountSaved({ host, pid: 'P', gameId: 'old match', isAlive: () => true }, { ...env,
        api: async (method, url) => { calls.push({ method, url }); return { review: saved }; } });
      await reader.read();
      assert.deepEqual(calls, [{ method: 'GET', url: '/api/profiles/P/games/old%20match/review' }]);
      assert.ok(m.nodes.some(n => n.key === (saved ? 'review.rebuiltHint' : 'review.noneSaved'))); reader.dispose();
    }
    const m = mobile(); let resolve;
    const reader = Reader.mountSaved({ host: { appendChild() {} }, pid: 'P', gameId: 'A', isAlive: () => true }, { ...m.scope,
      api: () => new Promise(r => { resolve = r; }) });
    const pending = reader.read(); reader.dispose(); resolve({ review: completed }); await pending;
    assert.equal(m.nodes.find(n => n.className === 'saved-review-text').hidden, true);
  } finally { delete globalThis.WWGameLocale; }
});

test('shared module is shipped by both entry pages and mounted inside the real history reader', () => {
  for (const file of ['web/index.html', 'web/m/index.html']) assert.match(fs.readFileSync(file, 'utf8'), /<script src="(?:\.\.\/)?shared\/review-reader\.js"><\/script>/);
  const source = fs.readFileSync('web/shared/public-history-ui.js', 'utf8');
  assert.match(source, /WWReviewReader\?\.mountSaved/); assert.match(source, /savedReview\?\.dispose\(\)/);
});

test('interrupted reader stops after one read; mobile never offers an unconfirmed paid retry', async () => {
  const interrupted = { status: 'interrupted', seat: 1, requestId: 'prior', mayHaveCharged: true };
  const calls = [], phases = [];
  const reader = Reader.create({ readUrl: '/review', isAlive: () => true, pollMs: 1, api: async method => { calls.push(method); return { review: interrupted }; }, onState: phase => phases.push(phase) });
  await reader.read(); assert.deepEqual(calls, ['GET']); assert.deepEqual(phases, ['checking', 'interrupted']); reader.dispose();
  const m = mobile({ saved: interrupted }); await m.scope.openSummarySheet(); await tick();
  assert.equal(m.node('generate').disabled, true); assert.equal(m.calls.filter(c => c.method === 'POST').length, 0);
  assert.ok(m.nodes.some(n => n.key === 'review.interrupted')); m.scope.closeModalTop();
});

test('saved history retries only after consent, freezing expected/new request IDs; reply loss offers read-only status checking', async () => {
  const interrupted = { status: 'interrupted', requestId: 'prior', mayHaveCharged: true };
  const m = mobile(), previous = { locale: globalThis.WWGameLocale, confirm: globalThis.confirm };
  const calls = []; let consent = false;
  globalThis.WWGameLocale = L; globalThis.confirm = () => consent;
  try {
    const reader = Reader.mountSaved({ host: { appendChild() {} }, pid: 'P', gameId: 'A', isAlive: () => true }, { ...m.scope,
      api: async (method, url, body) => { calls.push({ method, url, body }); if (method === 'POST') throw Error('reply lost'); return { review: interrupted }; } });
    await reader.read(); const retry = m.nodes.find(n => n.dataset.savedReview === 'retry');
    retry.events.click(); await tick(); assert.equal(calls.length, 1);
    consent = true; retry.events.click(); await tick(); await tick();
    const post = calls.find(c => c.method === 'POST'); assert.equal(post.url, '/api/profiles/P/games/A/review/retry');
    assert.equal(post.body.confirmRetry, true); assert.equal(post.body.expectedRequestId, 'prior'); assert.match(post.body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(retry.hidden, true); assert.ok(m.nodes.some(n => n.key === 'review.checkStatus'));
    await reader.read(); assert.equal(calls.filter(c => c.method === 'POST').length, 1); reader.dispose();
  } finally { globalThis.WWGameLocale = previous.locale; globalThis.confirm = previous.confirm; }
});

test('actual saved-history sync is separate from generation; reply loss retains text and requires read-only status checking', async () => {
  const m = mobile(), previous = globalThis.WWGameLocale; let loseReply = true, persistence = 'recovery'; const calls = [];
  globalThis.WWGameLocale = L;
  try {
    const reader = Reader.mountSaved({ host: { appendChild() {} }, pid: 'P', gameId: 'A', isAlive: () => true }, { ...m.scope,
      api: async (method, url, body) => { calls.push({ method, url, body });
        if (method === 'POST') { persistence = 'saved'; if (loseReply) throw Error('reply lost'); }
        return { review: { ...completed, persistence } };
      } });
    await reader.read(); const sync = m.nodes.find(n => n.dataset.savedReview === 'sync'), open = m.nodes.find(n => n.dataset.savedReview === 'open');
    assert.equal(sync.hidden, false); assert.equal(sync.key, 'review.syncArchive');
    sync.events.click(); await tick(); await tick();
    assert.equal(sync.hidden, true); assert.equal(open.hidden, false); assert.equal(open.key, 'review.checkStatus');
    assert.equal(m.nodes.find(n => n.className === 'saved-review-text').hidden, false);
    assert.ok(m.nodes.some(n => n.key === 'review.syncUnknown'));
    sync.events.click(); assert.equal(calls.filter(c => c.method === 'POST').length, 1);
    loseReply = false; await reader.read(); assert.equal(sync.hidden, true); assert.equal(open.hidden, true);
    assert.deepEqual(calls.filter(c => c.method === 'POST'), [{ method: 'POST', url: '/api/profiles/P/games/A/review/save', body: {} }]);
    assert.equal(calls.some(c => c.url.endsWith('/retry')), false); reader.dispose();
  } finally { globalThis.WWGameLocale = previous; }
});

test('saved history shows classified issues and a separately labelled archive, then clears it on a successful explicit read', async () => {
  const previous = globalThis.WWGameLocale; globalThis.WWGameLocale = L;
  const m = mobile(); let broken = true; const calls = [];
  try {
    const r = Reader.mountSaved({ host: { appendChild() {} }, pid: 'P', gameId: 'A', isAlive: () => true }, { ...m.scope,
      api: async method => { calls.push(method);
        if (broken) throw Object.assign(Error('hidden details'), { errorCode: 'REVIEW_JOB_CORRUPT', response: {
          reviewIssue: { code: 'REVIEW_JOB_CORRUPT', archivedReview: { ...completed, seat: 1, contentLocale: 'en-US', persistence: 'saved' } } } });
        return { review: completed };
      } });
    await r.read();
    const panel = m.nodes.find(n => n.className === 'review-issue'), archive = m.nodes.find(n => n.className === 'review-issue-archive');
    assert.equal(panel.hidden, false); assert.equal(panel.dataset.reviewIssue, 'REVIEW_JOB_CORRUPT');
    assert.equal(archive.hidden, false); assert.ok(m.nodes.some(n => n.key === 'review.archiveDisclaimer'));
    assert.equal(m.nodes.find(n => n.dataset.savedReview === 'retry').hidden, true);
    assert.equal(m.nodes.find(n => n.dataset.savedReview === 'sync').hidden, true);
    await r.generate(); assert.deepEqual(calls, ['GET']);
    broken = false; await r.read(); assert.equal(panel.hidden, true); assert.equal(archive.hidden, true);
    assert.deepEqual(calls, ['GET', 'GET']); r.dispose();
  } finally { globalThis.WWGameLocale = previous; }
});

test('actual mobile summary shows read diagnostics, hides paid actions and discards a late issue after closure', async () => {
  const problem = Object.assign(Error('private details'), { errorCode: 'REVIEW_JOB_UNAVAILABLE', response: { reviewIssue: { code: 'REVIEW_JOB_UNAVAILABLE' } } });
  const m = mobile({ api: async () => { throw problem; } });
  await m.scope.openSummarySheet(); await tick();
  assert.equal(m.nodes.find(n => n.className === 'review-issue').hidden, false);
  assert.equal(m.nodes.find(n => n.className === 'review-issue').dataset.reviewIssue, 'REVIEW_JOB_UNAVAILABLE');
  assert.ok(m.nodes.some(n => n.key === 'review.issueStorageGuide'));
  assert.equal(m.node('generate').hidden, true); assert.equal(m.node('check').hidden, false);
  await m.scope.requestReview(); assert.equal(m.calls.some(c => c.method === 'POST'), false); m.scope.closeModalTop();
  let reject; const late = mobile({ api: async () => new Promise((_, no) => { reject = no; }) });
  await late.scope.openSummarySheet(); late.scope.closeModalTop(); reject(problem); await tick();
  assert.equal(late.nodes.find(n => n.className === 'review-issue').hidden, true);
});

test('a classified failure cannot leave an earlier live-view result labelled as the current completed task', async () => {
  const m = mobile({ saved: completed, api: async () => { throw Object.assign(Error('changed'), { errorCode: 'REVIEW_SOURCE_CHANGED' }); } });
  await m.scope.openSummarySheet(); await tick();
  assert.equal(m.review().hidden, true);
  assert.equal(m.nodes.find(n => n.className === 'hint m-review-source').hidden, true);
  assert.equal(m.scope.state.view.review, completed); // Preserve the original; do not manufacture or overwrite it.
  assert.equal(m.node('generate').hidden, true); assert.equal(m.node('check').hidden, false);
  assert.equal(m.nodes.find(n => n.className === 'review-issue-archive').hidden, true);
  m.scope.closeModalTop();
});
