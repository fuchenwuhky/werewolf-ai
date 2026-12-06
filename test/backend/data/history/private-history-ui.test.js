'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { mobileNotes, impl } = require('../../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../../web/shared/request-guard');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('mobile matches list exposes a usable history entry for each finished match without resuming it', () => {
  const f = mobileNotes({ locale: 'en-US' }), opened = [];
  f.scope.SessionModel = { canResume: () => false, canStart: () => false };
  f.scope.WWContentLocale = require('../../../../web/shared/content-locale');
  f.scope.winnerText = () => 'Good faction won';
  f.scope.openPcHistory = id => opened.push(id);
  f.scope.resumeFromRow = () => assert.fail('Reading history must not resume a match');
  vm.runInContext(impl('buildMyGamesRows'), f.scope);
  f.scope.buildMyGamesRows([{ id: 'finished-A', finished: true, winner: 'good', mock: true, day: 2 }], f.listBox);
  const history = f.nodes.find(n => n.attrs['data-i18n'] === 'profile.history');
  assert.ok(history); assert.equal(history.disabled, undefined); history.click();
  assert.deepEqual(opened, ['finished-A']);
  assert.doesNotMatch(f.nodes.map(n => n.textContent).join(''), /\p{Script=Han}/u);
});
const token = 'P'.repeat(43), godToken = 'G'.repeat(43);
const row = (scope = 'player:1', seq = 2) => ({ seq, day: 1, phase: 'night', type: 'wolf_propose', actor: 2, text: '私人中文原文',
  presentation: { viewerScope: scope, kind: 'private', editable: true, englishLabel: 'Seat 2 · Private wolf chat', englishText: '', needsTranslation: true, targetSeat: 4 } });
const page = (rows, scope, more = false) => ({ rows, viewerScope: scope, total: rows.length + (more ? 1 : 0), hasMore: more, nextAfter: rows.at(-1)?.seq || 0 });
function fixture({ api, confirmResult = true } = {}) {
  const calls = [], f = mobileNotes({ locale: 'en-US', confirmResult }); f.state.profileId = 'owner-A';
  const guard = createRequestGuard({ profileId: 'owner-A' }); f.scope.getRequestGuard = () => guard;
  const controlsBox = f.scope.el('div'), listBox = f.scope.el('div'), moreBox = f.scope.el('div');
  let alive = true, edited;
  const defaultApi = async (method, route, body) => {
    if (method === 'DELETE') return { ok: true };
    if (route.endsWith('/access')) return { token: body.viewerScope === 'god' ? godToken : token,
      viewerScope: body.viewerScope === 'god' ? 'god' : 'player:1', expiresAt: Date.now() + 10000 };
    return route.includes('/private?') ? page([row(route.includes(godToken) ? 'god' : 'player:1')], route.includes(godToken) ? 'god' : 'player:1') : page([], undefined);
  };
  const request = async (...args) => { calls.push(args); return (api || defaultApi)(...args); };
  const open = () => f.scope.WWPublicHistoryUI.reader({ pid: 'owner-A', gameId: 'archive-A', controlsBox, listBox, moreBox, moreId: 'more',
    isAlive: () => alive, openEditor: options => { edited = options; } }, { ...f.scope, api: request });
  return { ...f, guard, calls, controlsBox, listBox, moreBox, open, edited: () => edited, rows: () => listBox.children.filter(n => n.tag === 'article'),
    select: view => f.nodes.find(n => n.dataset.historyView === view).click(), kill: () => { alive = false; } };
}

test('private history selection grants only an explicit scope and uses the history editor with in-memory credentials', async () => {
  const f = fixture(), controller = await f.open(); assert.equal(f.calls.length, 1); assert.ok(!f.calls[0][1].includes('private'));
  f.select('player'); await tick(); assert.equal(f.rows().length, 1);
  assert.ok(f.moreBox.children.some(n => n.attrs['data-i18n'] === 'history.privateEnd'), 'A private folio must not count its rows as public events');
  assert.equal(f.calls[1][0], 'POST'); assert.equal(f.calls[1][2].viewerScope, 'player'); assert.ok(f.calls[2][1].includes(token));
  const article = f.rows()[0]; assert.ok(article.children[0].textContent.includes('Seat 2')); assert.equal(article.children[2].textContent, 'Suggested attack: Seat 4');
  assert.doesNotMatch(article.children.map(n => n.textContent).join(''), /\p{Script=Han}/u);
  article.children.at(-1).click(); const edit = f.edited(); assert.equal(edit.privateScope, 'player:1'); assert.equal(edit.historyPrivate, true); assert.equal(edit.token, token);
  edit.onSaved({ translation: { text: 'A saved private English version.', revision: 1 } }); assert.equal(article.children[1].textContent, 'A saved private English version.');
  assert.equal(f.scope.sessionStorage.values.size, 0); assert.ok(!JSON.stringify([...f.scope.localStorage.values]).includes(token));
  f.select('public'); await tick(); assert.equal(edit.isAlive(), false); assert.equal(f.rows().length, 0);
  assert.equal(f.calls.find(c => c[0] === 'DELETE')[2].token, token); controller.dispose();
});

test('God history requires confirmation before any access request and is independent of the player lease', async () => {
  const cancelled = fixture({ confirmResult: false }); await cancelled.open(); cancelled.select('god'); await tick();
  assert.equal(cancelled.calls.length, 1); assert.equal(cancelled.result.confirms, 1);
  const f = fixture(); const reader = await f.open(); f.select('player'); await tick(); f.select('god'); await tick();
  assert.equal(f.result.confirms, 1); const request = f.calls.find(c => c[2]?.viewerScope === 'god'); assert.equal(request[2].confirmGod, true);
  assert.equal(f.rows()[0].children[0].textContent.includes('Seat 2'), true);
  f.rows()[0].children.at(-1).click(); assert.equal(f.edited().privateScope, 'god'); assert.equal(f.edited().token, godToken);
  reader.dispose(); await tick(); assert.equal(f.calls.at(-1)[2].token, godToken); assert.equal(f.edited().isAlive(), false);
});

test('late leases/pages after view changes, closure or A → B → A cannot display content or leave a usable capability', async () => {
  for (const change of ['public', 'close', 'epoch']) {
    let grant; const f = fixture({ api: async (method, route) => {
      if (method === 'DELETE') return { ok: true };
      if (route.endsWith('/access')) return new Promise(resolve => { grant = resolve; });
      return page([], undefined);
    } });
    const reader = await f.open(); f.select('player'); await tick();
    if (change === 'public') f.select('public');
    else if (change === 'close') { f.kill(); reader.dispose(); }
    else { f.guard.setCurrent('owner-B'); f.guard.setCurrent('owner-A'); }
    grant({ token, viewerScope: 'player:1', expiresAt: Date.now() + 1000 }); await tick();
    assert.equal(f.rows().length, 0, change); assert.equal(f.calls.some(c => c[1].includes('/private?')), false, change);
    assert.equal(f.calls.at(-1)[0], 'DELETE', change);
  }
  let deliver; const f = fixture({ api: async (method, route) => {
    if (method === 'DELETE') return { ok: true };
    if (route.endsWith('/access')) return { token, viewerScope: 'player:1', expiresAt: Date.now() + 1000 };
    if (route.includes('/private?')) return new Promise(resolve => { deliver = resolve; });
    return page([], undefined);
  } });
  await f.open(); f.select('player'); await tick(); f.select('public'); await tick(); deliver(page([row()], 'player:1')); await tick(); assert.equal(f.rows().length, 0);
});

test('expired access clears the private DOM and renews with an explicit new lease, not blind retry of the old token', async () => {
  let privateReads = 0, grants = 0;
  const f = fixture({ api: async (method, route, body) => {
    if (method === 'DELETE') return { ok: true };
    if (route.endsWith('/access')) { grants++; return { token, viewerScope: 'player:1', expiresAt: Date.now() + 1000 }; }
    if (!route.includes('/private?')) return page([], undefined);
    privateReads++; if (privateReads === 2) throw Object.assign(Error('Expired'), { status: 403, errorCode: 'HISTORY_PRIVATE_ACCESS_REQUIRED' });
    return page([row('player:1', privateReads === 1 ? 2 : 3)], 'player:1', privateReads === 1);
  } });
  await f.open(); f.select('player'); await tick(); assert.equal(f.rows().length, 1);
  f.moreBox.children.find(n => n.id === 'more').click(); await tick(); assert.equal(f.rows().length, 0);
  const renew = f.moreBox.children.find(n => n.attrs['data-i18n'] === 'history.renewAccess'); assert.ok(renew); renew.click(); await tick();
  assert.equal(grants, 2); assert.equal(f.rows().length, 1); assert.equal(f.rows()[0].dataset.eventSeq, 3);
});

test('wrong-scope private pages are rejected, missing human access is explained, and damaged typed rows cannot launch translation', async () => {
  const f = fixture({ api: async (method, route) => route.endsWith('/access') ? { token, viewerScope: 'player:1', expiresAt: Date.now() + 1000 }
    : route.includes('/private?') ? page([row('god')], 'god') : method === 'DELETE' ? {} : page([], undefined) });
  await f.open(); f.select('player'); await tick(); assert.equal(f.rows().length, 0);
  const noHuman = fixture({ api: async (method, route) => {
    if (route.endsWith('/access')) throw Object.assign(Error('No seat'), { status: 404, errorCode: 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE' });
    return page([], undefined);
  } });
  await noHuman.open(); noHuman.select('player'); await tick();
  assert.ok(noHuman.nodes.find(n => n.attrs['data-i18n'] === 'history.noPlayerView')); assert.equal(noHuman.rows().length, 0);
  const damaged = row(); damaged.presentation.editable = false; damaged.presentation.invalidPayload = true;
  const article = noHuman.scope.WWPublicHistoryUI.createRow(damaged, { pid: 'owner-A', gameId: 'archive-A', isAlive: () => true, privateScope: 'player:1' }, noHuman.scope);
  assert.equal(article.children.some(n => n.tag === 'button'), false); assert.equal(article.children[1].textContent, noHuman.scope.I18N.t('history.invalidRecord'));
});
