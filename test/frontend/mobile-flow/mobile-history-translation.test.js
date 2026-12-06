'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../web/shared/request-guard');
const D = require('../../../src/profiles/display/history-displays');
const P = require('../../../src/profiles/display/private-displays');
const { projectPublicHistoryRow } = require('../../../src/profiles/display/public-history');
const tick = () => new Promise(resolve => setImmediate(resolve));
const row = projectPublicHistoryRow({ seq: 5, day: 1, phase: 'sheriff', type: 'speech', actor: 2, visibleTo: 'all', data: { context: 'sheriff', text: '我没有查验信息，只是在猜测。' } }, {}, true);
const record = (text = 'I have no check result; this is only a guess.', revision = 1) => ({
  seq: 5, targetLocale: 'en-US', viewerScope: D.SCOPE, sourceHash: row.presentation.sourceHash, sourceEventHash: row.presentation.sourceEventHash,
  text, revision, editedByUser: true, translatorVersion: D.VERSION, updatedAt: new Date().toISOString() });
const base = (translation = null, status) => ({ ...D.snapshot(row, translation ? { 5: translation } : {}), ...(status ? { status } : {}) });
function fixture(api, options = {}) {
  const f = mobileNotes({ locale: 'en-US', api, ...options }); f.state.profileId = 'owner-A';
  const guard = createRequestGuard({ profileId: 'owner-A' }); f.scope.getRequestGuard = () => guard;
  vm.runInContext(impl('openHistoryTranslationM'), f.scope);
  let alive = true; const saved = [];
  const open = () => f.scope.openHistoryTranslationM({ pid: 'owner-A', gameId: 'archive-A', seq: 5, isAlive: () => alive, onSaved: r => saved.push(r) });
  const input = () => f.nodes.filter(n => n.tag === 'textarea').at(-1);
  return { ...f, guard, saved, open, input, close: () => { f.result.modalOptions.onTeardown(); }, detach: () => { alive = false; },
    enter: text => { input().value = text; input().handlers.input(); },
    draft: () => f.scope.WWDraftStore.readHistoryTranslationDraft(f.scope.sessionStorage, { ownerProfileId: 'owner-A', gameId: 'archive-A', seq: 5 }) };
}
test('actual history editor reads only public source, hides Chinese in English browsing and saves without starting a model', async () => {
  const calls = [];
  const f = fixture(async (method, url, body) => { calls.push({ method, url, body }); return method === 'GET' ? base() : base(record(body.text)); });
  await f.open(); assert.equal(f.input().maxLength, 8000); assert.equal(f.label('translation.save').disabled, true);
  assert.equal(f.nodes.find(n => n.cls === 'note-translation-source').textContent, f.scope.I18N.t('history.displayOriginalHidden'));
  f.enter('I have no confirmed evidence.'); await f.label('translation.save').click();
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT']); assert.ok(calls.every(c => c.url.includes('/history/translations/5')));
  assert.equal(calls[1].body.sourceEventHash, row.presentation.sourceEventHash);
  assert.equal(calls[1].body.targetLocale, 'en-US'); assert.equal(f.saved.length, 1); assert.equal(f.result.modalClosed, true); assert.equal(f.draft(), null);
});
test('draft keys isolate profile/game/event and survive close; Chinese draft is preserved but protected until explicit Chinese editing', async () => {
  const f = fixture(async () => base()); await f.open();
  f.enter('中文草稿'); assert.equal(f.input().value, ''); assert.equal(f.input().readOnly, true); assert.equal(f.label('translation.save').disabled, true);
  assert.equal(f.state.noteDirty(), true, 'History draft must participate in the profile-switch guard');
  assert.equal(f.draft().text, '中文草稿'); assert.equal(f.result.modalOptions.vetoClose(), true);
  f.setLocale('zh-CN'); assert.equal(f.input().value, '中文草稿'); f.enter('My English draft'); f.close();
  assert.equal(f.state.noteDirty, null, 'Closed editors must not leave a phantom dirty form');
  const store = f.scope.WWDraftStore, at = { ownerProfileId: 'owner-A', gameId: 'archive-A', seq: 5 };
  for (const other of [{ ...at, ownerProfileId: 'owner-B' }, { ...at, gameId: 'archive-B' }, { ...at, seq: 6 }]) assert.equal(store.readHistoryTranslationDraft(f.scope.sessionStorage, other), null);
  await f.open(); assert.equal(f.input().value, 'My English draft'); assert.equal(f.draft().text, 'My English draft');
});
test('save conflict preserves draft, disables blind overwrite and loads latest for review without erasing manual edits', async () => {
  const calls = []; let current = base(record());
  const f = fixture(async (method, _url, body) => {
    calls.push(method);
    if (method === 'PUT' && calls.filter(x => x === 'PUT').length === 1) { current = base(record('A newer saved version', 2)); throw Object.assign(Error('conflict'), { status: 409, errorCode: 'HISTORY_DISPLAY_CHANGED' }); }
    return method === 'GET' ? current : base(record(body.text, 3));
  });
  await f.open(); f.enter('My revision'); await f.label('translation.save').click();
  assert.equal(f.input().value, 'My revision'); assert.equal(f.label('translation.save').disabled, true);
  await f.label('translation.loadLatest').click(); await tick();
  assert.equal(f.input().value, 'My revision'); assert.equal(f.label('translation.save').disabled, false); assert.equal(f.draft().expectedRevision, 2);
  assert.ok(f.nodes.some(n => n.textContent === 'A newer saved version'));
  await f.label('translation.save').click(); assert.deepEqual(calls, ['GET', 'PUT', 'GET', 'PUT']);
});
test('stale saved English is reviewed, explicit reuse uses the current hash and restored mismatched drafts cannot auto-save', async () => {
  const stale = base({ ...record(), sourceEventHash: '0'.repeat(64) }, 'stale'); let put;
  const f = fixture(async (method, _url, body) => { if (method === 'PUT') put = body; return method === 'GET' ? stale : base(record(body.text, 2)); }, { confirmResult: true });
  await f.open(); assert.equal(f.label('translation.keep').hidden, false); await f.label('translation.keep').click(); await tick();
  assert.equal(put.sourceEventHash, row.presentation.sourceEventHash); assert.equal(put.expectedRevision, 1);
  const g = fixture(async () => base(record()));
  g.scope.WWDraftStore.writeHistoryTranslationDraft(g.scope.sessionStorage, { ownerProfileId: 'owner-A', gameId: 'archive-A', seq: 5 }, { text: 'Old recovered draft', sourceHash: '0'.repeat(64), sourceEventHash: '0'.repeat(64), expectedRevision: 0 });
  await g.open(); assert.equal(g.input().value, 'Old recovered draft'); assert.equal(g.label('translation.save').disabled, true);
});
test('paid preview is explicitly confirmed, cancels cleanly, updates only draft and never overwrites saved English', async () => {
  const calls = [];
  const f = fixture(async (method, url, body, options) => { calls.push({ method, url, body, options }); return method === 'POST' ? { text: 'A preview for review.' } : base(record()); }, { confirmResult: true });
  await f.open(); await f.label('translation.generate').click();
  assert.equal(f.input().value, 'A preview for review.'); assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
  assert.equal(calls[1].body.confirmPaid, true); assert.ok(calls[1].options.signal); assert.equal(f.saved.length, 0);
  assert.equal(f.result.confirms, 1); assert.ok(f.nodes.some(n => n.textContent === record().text));
  const denied = fixture(async () => base()); await denied.open(); await denied.label('translation.generate').click(); assert.equal(denied.result.confirms, 1); assert.equal(denied.input().value, '');
});
test('closed, detached and A → B → A editors ignore late reads/saves; closing a preview aborts its request', async () => {
  for (const scenario of ['closed', 'detached', 'epoch']) {
    let release; const f = fixture(async () => new Promise(resolve => { release = resolve; }));
    const pending = f.open();
    if (scenario === 'closed') f.close(); else if (scenario === 'detached') f.detach(); else { f.guard.setCurrent('owner-B'); f.guard.setCurrent('owner-A'); }
    release(base(record())); await pending; assert.equal(f.input().value || '', ''); assert.equal(f.saved.length, 0);
  }
  let release, signal;
  const f = fixture(async (method, _url, _body, options) => method === 'POST' ? new Promise(resolve => { release = resolve; signal = options.signal; }) : base(), { confirmResult: true });
  await f.open(); const pending = f.label('translation.generate').click(); f.close(); release({ text: 'A late preview.' }); await pending;
  assert.equal(signal.aborted, true); assert.equal(f.draft().text, ''); assert.equal(f.saved.length, 0);
});
test('initial offline load can retry to saved English; controls and draft remain stable after source and storage failures', async () => {
  let calls = 0;
  const f = fixture(async method => { calls++; if (calls === 1) throw Error('offline'); if (method === 'PUT') throw Object.assign(Error('Disk fault'), { status: 500 }); return base(record()); });
  await f.open(); assert.equal(f.label('translation.save').disabled, true);
  await f.label('translation.loadLatest').click(); await tick(); assert.equal(f.input().value, record().text);
  f.enter('My edited version'); await f.label('translation.save').click(); assert.equal(f.draft().text, 'My edited version'); assert.equal(f.saved.length, 0);
  assert.equal(f.label('translation.save').disabled, false);
});

test('explicit Chinese source inspection has a direct English return without losing draft or creating a request', async () => {
  let calls = 0; const f = fixture(async () => { calls++; return base(); }); await f.open();
  f.enter('My English draft'); await f.label('history.displayReadOriginal').click();
  assert.equal(f.scope.I18N.getLang(), 'zh-CN'); assert.equal(f.label('history.displayBackEnglish').hidden, false);
  assert.equal(f.label('history.displayBackEnglish').getAttribute('aria-label'), f.scope.I18N.t('history.displayBackEnglish'));
  await f.label('history.displayBackEnglish').click();
  assert.equal(f.scope.I18N.getLang(), 'en'); assert.equal(f.input().value, 'My English draft'); assert.equal(calls, 1);
  assert.equal(/\p{Script=Han}/u.test(f.nodes.find(n => n.cls === 'note-translation-source').textContent), false);
});

function privateFixture(api, options = {}) {
  const scope = options.scope || 'player:1', f = fixture(api, options);
  const privateRow = P.projectPrivateDisplayRow({ seq: 5, day: 1, phase: 'night', actor: 2, visibleTo: [1, 2], type: 'wolf_propose', data: { text: '先讨论，不要把猜测当事实。', target: 3 } }, {}, true, scope);
  const at = { ownerProfileId: 'owner-A', gameId: 'archive-A', seq: 5, viewerScope: scope };
  const rec = (text, revision = 1) => ({ ...record(text, revision), viewerScope: scope, sourceHash: privateRow.presentation.sourceHash, sourceEventHash: privateRow.presentation.sourceEventHash });
  const base = translation => D.snapshot(privateRow, translation ? { 5: translation } : {}, scope);
  return { ...f, at, rec, base, open: () => f.scope.openHistoryTranslationM({ pid: at.ownerProfileId, gameId: at.gameId, seq: 5, privateScope: scope, token: 'fake-private-capability', historyPrivate: options.historyPrivate === true, isAlive: options.isAlive || (() => true), onSaved: r => f.saved.push(r) }),
    draft: () => f.scope.WWDraftStore.readPrivateTranslationDraft(f.scope.sessionStorage, at) };
}

test('private editor sends a token only to the scoped API, saves manually and keeps credentials out of drafts', async () => {
  const calls = []; let f;
  f = privateFixture(async (method, url, body) => { calls.push({ method, url, body }); return f.base(method === 'PUT' ? f.rec(body.text) : null); });
  await f.open(); assert.equal(calls[0].url, '/api/games/archive-A/private-displays/5?token=fake-private-capability');
  assert.equal(f.label('history.privateTitle').textContent, f.scope.I18N.t('history.privateTitle', { seq: 5 }));
  assert.doesNotMatch(f.nodes.find(n => n.cls === 'note-translation-source').textContent, /\p{Script=Han}/u);
  f.enter('A private English draft.'); const storage = f.scope.sessionStorage.values;
  assert.doesNotMatch([...storage.values()].join(''), /fake-private-capability|token/);
  await f.label('translation.save').click(); assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT']); assert.equal(calls[1].body.viewerScope, 'player:1'); assert.equal(calls[1].body.token, 'fake-private-capability');
  assert.equal(f.saved[0].viewerScope, 'player:1'); assert.equal(f.draft(), null);
});

test('finished private history editor reads, previews and saves through the history lease route only', async () => {
  const calls = []; let f;
  f = privateFixture(async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'POST') return { viewerScope: 'player:1', text: 'A scoped history preview.' };
    return f.base(method === 'PUT' ? f.rec(body.text) : null);
  }, { historyPrivate: true, confirmResult: true });
  await f.open(); f.enter('A manual history copy.');
  await f.label('translation.generate').click();
  assert.equal(f.input().value, 'A scoped history preview.');
  assert.equal(f.saved.length, 0, 'A preview cannot commit a history copy');
  await f.label('translation.save').click();
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'PUT']);
  assert.equal(calls[0].url, '/api/profiles/owner-A/games/archive-A/history/private/translations/5?token=fake-private-capability');
  assert.equal(calls[1].url, '/api/profiles/owner-A/games/archive-A/history/private/translations/5/preview');
  assert.equal(calls[2].url, '/api/profiles/owner-A/games/archive-A/history/private/translations/5');
  assert.equal(calls[1].body.confirmPaid, true);
  assert.equal(calls[2].body.viewerScope, 'player:1');
  assert.equal(calls[2].body.token, 'fake-private-capability');
  assert.equal(f.saved[0].translation.text, 'A scoped history preview.');
  assert.equal(f.draft(), null);
});

test('actual mobile history wrapper restores its reading anchor only while the same parent scope is alive', async () => {
  for (const stale of [false, 'closed', 'profile', 'scope']) {
    let f, scopeAlive = true; f = privateFixture(async () => f.base(), { historyPrivate: true, isAlive: () => scopeAlive });
    const parent = { isConnected: true, querySelector: () => true }, anchor = { seq: '5', offset: -24, scrollTop: 497 };
    const restored = [];
    f.scope.document.querySelector = () => parent;
    f.scope.WWPublicHistoryUI.timelineAnchor = node => { assert.equal(node, parent); return anchor; };
    f.scope.WWPublicHistoryUI.restoreTimelineAnchor = (node, reading) => restored.push([node, reading]);
    await f.open();
    if (stale === 'closed') parent.isConnected = false;
    if (stale === 'profile') f.state.profileId = 'other-owner';
    if (stale === 'scope') scopeAlive = false;
    f.close();
    assert.equal(restored.length, stale ? 0 : 1);
    if (!stale) { assert.equal(restored[0][0], parent); assert.equal(restored[0][1], anchor); }
    assert.equal(f.state.noteDirty, null, 'Reading restoration must retain the shared editor teardown');
  }
});

test('private drafts isolate player/god/profile/game/seq and preserve Chinese without exposing it in English', async () => {
  let f; f = privateFixture(async () => f.base()); await f.open(); f.enter('私人中文草稿');
  assert.equal(f.input().value, ''); assert.equal(f.input().readOnly, true); assert.equal(f.draft().text, '私人中文草稿');
  const store = f.scope.WWDraftStore;
  for (const other of [{ ...f.at, viewerScope: 'god' }, { ...f.at, viewerScope: 'player:2' }, { ...f.at, ownerProfileId: 'owner-B' }, { ...f.at, gameId: 'B' }, { ...f.at, seq: 6 }]) assert.equal(store.readPrivateTranslationDraft(f.scope.sessionStorage, other), null);
  for (const invalid of ['player:0', 'player:129', '__proto__']) assert.equal(store.writePrivateTranslationDraft(f.scope.sessionStorage, { ...f.at, viewerScope: invalid }, {}), false);
  f.setLocale('zh-CN'); assert.equal(f.input().value, '私人中文草稿'); f.setLocale('en-US'); assert.equal(f.input().value, '');
  assert.equal(store.readHistoryTranslationDraft(f.scope.sessionStorage, f.at), null);
});

test('private conflict requires review, and preview is explicitly consented, scope checked and never auto-saved', async () => {
  const calls = []; let f, revision = 0, conflict = true;
  f = privateFixture(async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'PUT' && conflict) { conflict = false; revision = 2; throw Object.assign(Error('conflict'), { status: 409 }); }
    if (method === 'POST') return { viewerScope: 'player:1', text: 'A private preview for review.' };
    return f.base(revision ? f.rec('Newer private copy.', revision) : null);
  }, { confirmResult: true });
  await f.open(); f.enter('My private revision'); await f.label('translation.save').click(); assert.equal(f.label('translation.save').disabled, true); assert.equal(f.draft().text, 'My private revision');
  await f.label('translation.loadLatest').click(); await tick(); assert.equal(f.input().value, 'My private revision'); assert.equal(f.draft().expectedRevision, 2);
  await f.label('translation.generate').click(); assert.equal(calls.at(-1).url, '/api/games/archive-A/private-displays/5/preview'); assert.equal(calls.at(-1).body.confirmPaid, true); assert.equal(calls.at(-1).body.viewerScope, 'player:1');
  assert.equal(f.input().value, 'A private preview for review.'); assert.equal(f.saved.length, 0);
  let denied; denied = privateFixture(async () => denied.base()); await denied.open(); await denied.label('translation.generate').click(); assert.equal(denied.result.confirms, 1); assert.equal(denied.input().value, '');
});

test('wrong-scope private reads and late preview replies cannot populate a private draft or apply a save', async () => {
  let wrong; wrong = privateFixture(async () => ({ ...wrong.base(), viewerScope: 'god' })); await wrong.open(); assert.equal(wrong.label('translation.save').disabled, true); assert.equal(wrong.draft(), null);
  let f, release, signal; f = privateFixture(async (method, _url, _body, opts) => method === 'POST' ? new Promise(resolve => { release = resolve; signal = opts.signal; }) : f.base(), { confirmResult: true });
  await f.open(); const pending = f.label('translation.generate').click(); f.close(); release({ viewerScope: 'player:1', text: 'Must never apply after close.' }); await pending;
  assert.equal(signal.aborted, true); assert.equal(f.draft().text, ''); assert.equal(f.saved.length, 0);
});
