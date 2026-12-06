'use strict';
// Actual shared UI + actual client hooks. Geometry below is behavioral, not visual evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../web/shared/request-guard');
const D = require('../../../src/profiles/display/history-displays');
const P = require('../../../src/profiles/display/private-displays');
const { projectPublicHistoryRow } = require('../../../src/profiles/display/public-history');
const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const desktopImpl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(desktop)?.[0];
const source = () => ({ seq: 5, day: 1, phase: 'sheriff', type: 'speech', actor: 2, visibleTo: 'all', data: { context: 'sheriff', text: '我没有查验信息，只是在猜测。' } });
const row = e => projectPublicHistoryRow(e, {}, true);
const record = (e, text = 'I have no check result; this is only a guess.', revision = 1) => ({
  seq: e.seq, targetLocale: 'en-US', viewerScope: D.SCOPE, sourceHash: row(e).presentation.sourceHash, sourceEventHash: row(e).presentation.sourceEventHash,
  text, revision, editedByUser: true, translatorVersion: D.VERSION, updatedAt: new Date().toISOString() });
const presentation = (e, r) => D.applyDisplay(row(e), r ? { [e.seq]: r } : {}).presentation;
function fixture() {
  const f = mobileNotes({ locale: 'en-US' }), s = f.scope, originalEl = s.el;
  s.el = s.elText = (tag, cls, text = '') => {
    const n = originalEl(tag, cls, text); n.scrollTop = 0; n.scrollHeight = 900; n.clientHeight = 200;
    n.appendChild = child => { child.remove?.(); n.children.push(child); child.parentElement = n; return child; };
    n.append = (...children) => children.forEach(child => n.appendChild(child));
    n.insertBefore = (child, before) => { child.remove?.(); n.children.splice(before ? n.children.indexOf(before) : n.children.length, 0, child); child.parentElement = n; };
    n.remove = () => { if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(child => child !== n); n.parentElement = null; };
    n.querySelectorAll = selector => n.children.flatMap(child => [child, ...child.querySelectorAll('*')]).filter(child => selector === '*'
      || selector.startsWith('.') && child.classList.contains(selector.slice(1)) || selector === '[data-event-seq]' && child.dataset.eventSeq !== undefined
      || selector.startsWith('[data-event-seq="') && child.dataset.eventSeq === selector.slice(17, -2));
    n.querySelector = selector => n.querySelectorAll(selector)[0] || null;
    n.getBoundingClientRect = () => ({ top: 0, bottom: 50, width: 50, height: 50 });
    Object.defineProperty(n, 'firstChild', { get: () => n.children[0] });
    return n;
  };
  s.ln = (tag, cls, key, vars) => s.I18N.bind(s.el(tag, cls), key, vars);
  s.lb = (cls, key) => s.ln('button', cls, key);
  s.state.profileId = 'owner-A'; s.state.roleRevealed = true;
  s.state.view = { ...s.state.view, gameId: 'notes-A', ownerProfileId: 'owner-A', observation: { epoch: 'entry-A' },
    publicDisplays: { 5: presentation(source()) }, players: [{ seat: 2, name: 'Raven', alive: true }] };
  s.state.displayedEvents = new Map();
  const opened = [], env = { state: s.state, I18N: s.I18N, el: s.el, ln: s.ln, lb: s.lb, openEditor: options => opened.push(options),
    eventText: e => s.I18N.getLang() === 'en' ? s.WWGameLocale.event(s.state.view, e, s.I18N.getLocale()) : e.data.text };
  const render = (e = source()) => {
    const node = s.el('div', 'msg'), body = s.el('div', 'game-event-body', env.eventText(e));
    node.dataset.eventSeq = String(e.seq); node.appendChild(body); s.state.displayedEvents.set(e.seq, e);
    s.WWPublicHistoryUI.decorateGameEvent(e, node, env); return { node, body };
  };
  return { ...f, env, opened, render, api: s.WWPublicHistoryUI };
}

test('public game display is source-immutable, explicit, English-only and inaccessible to private/wolf messages', () => {
  const f = fixture(), e = source(), before = JSON.stringify(e), { node, body } = f.render(e);
  assert.equal(body.textContent, f.scope.I18N.t('history.liveMissing'));
  assert.equal(node.querySelector('.game-event-translate').textContent, 'Add English version');
  assert.equal(JSON.stringify(e), before);
  for (const privateEvent of [{ ...e, visibleTo: [1] }, { ...e, data: { ...e.data, context: 'wolf' } }, { ...e, type: 'wolf_propose' }]) {
    const hidden = f.render(privateEvent).node; assert.equal(hidden.querySelector('.game-event-translate'), null);
  }
  f.setLocale('zh-CN'); const zh = f.render(e); assert.equal(zh.node.querySelector('.game-event-display'), null); assert.equal(zh.body.textContent, e.data.text);
});

test('confirmed copy updates the existing body only; original, selection, event cursor and neighboring messages survive', () => {
  const f = fixture(), e = source(), { node, body } = f.render(e), prior = JSON.stringify(e), draft = f.scope.el('textarea');
  draft.value = 'My unfinished speech'; draft.selectionStart = 3; draft.selectionEnd = 7; draft.focus(); f.state.playerAfter = 12;
  const sourceButton = node.querySelector('.game-event-translate'); sourceButton.click(); const options = f.opened[0];
  assert.equal(options.live, true); assert.equal(options.pid, 'owner-A'); assert.equal(options.gameId, 'notes-A'); assert.equal(options.isAlive(), true);
  options.onSaved(D.snapshot(row(e), { 5: record(e) }));
  assert.equal(node.querySelector('.game-event-body'), body); assert.equal(body.textContent, record(e).text);
  assert.equal(node.querySelector('.game-event-translate').textContent, 'Edit English version'); assert.equal(JSON.stringify(e), prior);
  assert.equal(node.querySelector('.game-event-translate'), sourceButton, 'A save must keep its source control for keyboard return');
  assert.equal(f.scope.document.activeElement, draft); assert.equal(draft.value, 'My unfinished speech'); assert.equal(draft.selectionStart, 3); assert.equal(draft.selectionEnd, 7); assert.equal(f.state.playerAfter, 12);
  const action = node.querySelector('.game-event-translate'); f.api.decorateGameEvent(e, node, f.env);
  assert.equal(node.querySelector('.game-event-translate'), action, 'An idle view must not replace a focused control');
});

test('a locale-only row replacement keeps the live editor valid, paints the replacement and returns focus to its current control', () => {
  const f = fixture(), e = source(), first = f.render(e); let currentNode = first.node;
  f.env.getEventNode = () => currentNode; f.env.isGameVisible = () => true;
  first.node._publicDisplaySignature = null; f.api.decorateGameEvent(e, first.node, f.env);
  first.node.querySelector('.game-event-translate').click(); const options = f.opened[0];
  first.node.isConnected = false; f.setLocale('zh-CN'); currentNode = f.render(e).node;
  assert.equal(options.isAlive(), true, 'The match and source survive the locale repaint');
  f.setLocale('en-US'); currentNode = f.render(e).node;
  options.onSaved(D.snapshot(row(e), { 5: record(e) })); assert.equal(currentNode.querySelector('.game-event-body').textContent, record(e).text);
  assert.equal(options.returnFocus(), currentNode.querySelector('.game-event-translate'));
  f.env.isGameVisible = () => false; assert.equal(options.isAlive(), false, 'Leaving the game still invalidates the editor');
});

test('desktop cursor reset discards previous-timeline cache before rendering the authorized replacement', () => {
  const f = fixture(), s = f.scope, stale = { ...source(), seq: 99 }; s.state.displayedEvents.set(99, stale); s.state.playerAfter = 0;
  s.$ = () => ({ classList: { contains: () => true }, innerHTML: '' });
  s.hideNewMsgPill = () => {}; s.scheduleGameRender = () => {};
  s.appendEvents = events => events.forEach(e => s.state.displayedEvents.set(e.seq, e));
  vm.runInContext(desktopImpl('applyView'), s);
  s.applyView({ gameId: 'notes-A', players: [], events: [source()] }, null);
  assert.deepEqual([...s.state.displayedEvents.keys()], [5]);
});

test('foreign player sees confirmed public English but cannot edit; late/wrong/newer replies cannot overwrite the current display', () => {
  for (const change of ['profile', 'entry', 'match', 'viewpoint', 'source', 'newer']) {
    const f = fixture(), e = source(), { node, body } = f.render(e); node.querySelector('.game-event-translate').click(); const options = f.opened[0];
    if (change === 'profile') f.state.profileId = 'owner-B';
    if (change === 'entry') f.state.view.observation.epoch = 'entry-B';
    if (change === 'match') f.state.game.gameId = 'other-match';
    if (change === 'viewpoint') f.state.godMode = true;
    if (change === 'source') f.state.view.publicDisplays[5].sourceEventHash = '0'.repeat(64);
    if (change === 'newer') f.state.view.publicDisplays[5] = presentation(e, record(e, 'A newer confirmed version.', 2));
    options.onSaved(D.snapshot(row(e), { 5: record(e) })); assert.equal(body.textContent, f.scope.I18N.t('history.liveMissing'), change);
  }
  const f = fixture(), e = source(); f.state.profileId = 'owner-B'; f.state.view.publicDisplays[5] = presentation(e, record(e));
  const { node, body } = f.render(e); assert.equal(body.textContent, record(e).text); assert.equal(node.querySelector('.game-event-translate'), null);
});

test('changed/missing/corrupt English removes current presentation without deleting original or showing Chinese', () => {
  const f = fixture(), e = source(); f.state.view.publicDisplays[5] = presentation(e, record(e)); const { node, body } = f.render(e);
  f.state.view.publicDisplays[5] = presentation({ ...e, day: 2 }, record(e)); f.api.decorateGameEvent(e, node, f.env);
  assert.equal(body.textContent, f.scope.I18N.t('history.liveMissing')); assert.equal(node.querySelector('.game-event-translate').textContent, 'Review outdated English');
  f.state.view.publicDisplaysError = 'HISTORY_DISPLAY_STORAGE_FAILED'; f.api.decorateGameEvent(e, node, f.env);
  assert.equal(node.querySelector('.game-event-display-status').textContent, f.scope.I18N.t('history.liveUnavailable'));
  delete f.state.view.publicDisplays[5]; f.api.decorateGameEvent(e, node, f.env);
  assert.equal(node.querySelector('.game-event-display'), null); assert.doesNotMatch(body.textContent, /\p{Script=Han}/u);
});

test('cursor-independent refresh preserves an unpinned reader anchor and follows the bottom only when already pinned', () => {
  const f = fixture(), e = source(), { node, body } = f.render(e), container = f.scope.el('div'), anchor = f.scope.el('div');
  node.getBoundingClientRect = () => ({ top: -20, bottom: -1 }); anchor.dataset.eventSeq = '6';
  anchor.getBoundingClientRect = () => ({ top: 10 + (body.textContent === record(e).text ? 30 : 0), bottom: 90 });
  container.append(node, anchor); container.scrollTop = 200;
  f.state.view.publicDisplays[5] = presentation(e, record(e)); f.api.refreshGameDisplays(container, f.env); assert.equal(container.scrollTop, 230);
  container.scrollTop = 680; f.api.refreshGameDisplays(container, f.env); assert.equal(container.scrollTop, container.scrollHeight);
});

test('actual mobile and desktop render hooks use shared display logic after source rendering, not the imported presentation field', () => {
  for (const platform of ['mobile', 'desktop']) {
    const f = fixture(), s = f.scope, e = { ...source(), presentation: { englishText: 'FORGED IMPORTED DISPLAY' } };
    s.renderEventNode = event => { const node = s.el('div', 'msg'); node.appendChild(s.el('div', 'game-event-body', s.WWGameLocale.event(s.state.view, event, 'en-US'))); return node; };
    if (platform === 'mobile') {
      s.openHistoryTranslationM = f.env.openEditor;
      vm.runInContext([impl('gameDisplayEnvM'), impl('decorateEventReferenceM'), impl('displayGameEventM')].join('\n'), s);
    } else {
      s.openLiveHistoryTranslation = f.env.openEditor;
      vm.runInContext([desktopImpl('gameDisplayEnv'), desktopImpl('displayGameEvent')].join('\n'), s);
    }
    const node = platform === 'mobile' ? s.displayGameEventM(e) : s.displayGameEvent(e);
    assert.equal(node.querySelector('.game-event-body').textContent, s.I18N.t('history.liveMissing')); assert.equal(node.dataset.eventSeq, '5');
    assert.equal(s.state.displayedEvents.get(5), e); assert.equal(node.querySelector('.game-event-translate').textContent, 'Add English version');
  }
});

test('actual live editor keeps the query after the preview path, requires consent and saves only after explicit confirmation', async () => {
  const f = fixture(), s = f.scope, calls = [], e = source();
  const guard = createRequestGuard({ profileId: 'owner-A' }); s.getRequestGuard = () => guard; s.confirm = () => true;
  s.api = async (method, url, request) => { calls.push({ method, url }); return method === 'GET' ? D.snapshot(row(e), {})
    : method === 'POST' ? { text: 'An explicitly requested draft.' } : D.snapshot(row(e), { 5: record(e, request.text) }); };
  vm.runInContext(impl('openHistoryTranslationM'), s);
  await s.openHistoryTranslationM({ pid: 'owner-A', gameId: 'notes-A', seq: 5, live: true, isAlive: () => true, onSaved() {} });
  await f.label('translation.generate').click(); assert.equal(calls[1].url, '/api/profiles/owner-A/games/notes-A/history/translations/5/preview?live=1');
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']); assert.equal(f.label('translation.save').disabled, false);
  await f.label('translation.save').click(); assert.ok(calls[0].url.endsWith('/5?live=1')); assert.equal(calls[2].url, calls[0].url);
});

test('desktop live modal uses the shared draft veto for close/Escape/backdrop and allows only explicit successful forced close', async () => {
  const f = fixture(), s = f.scope; let host, closed = 0, mounted;
  s.getRequestGuard = () => createRequestGuard({ profileId: 'owner-A' });
  s.closeModal = () => { closed++; }; s.openModal = (_inner, opts) => { mounted = opts; return s.el('div'); };
  s.WWPublicHistoryUI.openEditor = async (_options, env) => { host = env; env.openModal(s.el('div'), { vetoClose: () => true, onTeardown() {} }); };
  vm.runInContext(desktopImpl('openLiveHistoryTranslation'), s); await s.openLiveHistoryTranslation({});
  host.closeModalTop(); mounted.onDismiss(); host.closeModalTop({ type: 'click' }); assert.equal(closed, 0);
  host.closeModalTop(true); assert.equal(closed, 1);
});

function privateFixture(scope = 'player:1') {
  const f = fixture(), e = { ...source(), type: scope === 'god' ? 'ai_reasoning' : 'wolf_propose', visibleTo: scope === 'god' ? 'god' : [1, 2],
    data: { text: '先讨论，不要把猜测当事实。', target: 3 } };
  f.state.godMode = scope === 'god'; f.state.view.me = { seat: 1 }; f.state.view.privateDisplayScope = scope;
  f.state.game.godToken = 'fake-god-token'; f.env.getPrivateToken = view => view === scope ? scope === 'god' ? f.state.game.godToken : f.state.game.playerToken : null;
  const row = P.projectPrivateDisplayRow(e, {}, true, scope), r = { ...record(source()), viewerScope: scope, sourceHash: row.presentation.sourceHash,
    sourceEventHash: row.presentation.sourceEventHash, text: 'Discuss first; do not treat guesses as facts.' };
  f.state.view.privateDisplays = { 5: D.applyDisplay(row, {}, scope).presentation };
  return { ...f, e, row, record: r, snapshot: () => D.snapshot(row, { 5: r }, scope) };
}

test('private display uses capability-scoped editor and replaces body only without changing source or action metadata', () => {
  for (const scope of ['player:1', 'god']) {
    const f = privateFixture(scope), before = JSON.stringify(f.e), { node, body } = f.render(f.e), meta = f.scope.el('div', 'meta', 'Seat 2 · Wolf chat'), hint = f.scope.el('div', 'hint', 'Suggested attack: Seat 3');
    node.append(meta, hint); const button = node.querySelector('.game-event-translate');
    assert.equal(node.querySelector('.game-event-display').dataset.displayScope, scope); assert.doesNotMatch(body.textContent, /\p{Script=Han}/u);
    button.click(); const options = f.opened[0]; assert.equal(options.privateScope, scope); assert.equal(options.token, scope === 'god' ? f.state.game.godToken : f.state.game.playerToken);
    options.onSaved(f.snapshot()); assert.equal(body.textContent, f.record.text); assert.equal(node.querySelector('.game-event-translate'), button);
    assert.equal(meta.textContent, 'Seat 2 · Wolf chat'); assert.equal(hint.textContent, 'Suggested attack: Seat 3'); assert.equal(JSON.stringify(f.e), before);
    assert.equal(f.state.view.publicDisplays[5].displayRevision, 0); assert.equal(f.state.view.privateDisplays[5].displayRevision, 1);
  }
});

test('private rows fail closed before reveal, for other seats and on wrong-scope frames; scrubbed controls cannot resurrect', () => {
  for (const change of ['unrevealed', 'seat', 'scope']) {
    const f = privateFixture(), { node } = f.render(f.e), button = node.querySelector('.game-event-translate');
    if (change === 'unrevealed') f.state.roleRevealed = false;
    if (change === 'seat') f.e.visibleTo = [2];
    if (change === 'scope') f.state.view.privateDisplayScope = 'god';
    f.api.decorateGameEvent(f.e, node, f.env); assert.equal(node.hidden, true, change); assert.equal(node.children.length, 0, change);
    button.click(); assert.equal(f.opened.length, 0, change);
    f.state.roleRevealed = true; f.e.visibleTo = [1, 2]; f.state.view.privateDisplayScope = 'player:1'; f.api.decorateGameEvent(f.e, node, f.env);
    assert.equal(node.hidden, true, 'A scrubbed row needs a fresh authorized source render'); assert.equal(f.render(f.e).node.querySelector('.game-event-translate').textContent, 'Add English version');
  }
});

test('private editor guards recheck token, viewpoint, owner, visibility, reveal and source revisions before applying a late save', () => {
  for (const change of ['token', 'view', 'owner', 'visibility', 'reveal', 'resultScope', 'newer']) {
    const f = privateFixture(), { node, body } = f.render(f.e); node.querySelector('.game-event-translate').click(); const options = f.opened[0];
    if (change === 'token') f.state.game.playerToken = 'rotated-token';
    if (change === 'view') f.state.godMode = true;
    if (change === 'owner') f.state.profileId = 'other';
    if (change === 'visibility') f.e.visibleTo = [2];
    if (change === 'reveal') f.state.roleRevealed = false;
    if (change === 'newer') f.state.view.privateDisplays[5].displayRevision = 2;
    const result = f.snapshot(); if (change === 'resultScope') result.viewerScope = 'god';
    options.onSaved(result); assert.notEqual(body.textContent, f.record.text, change);
  }
});

test('private saved copy disappears on map withdrawal or wrong-scope poison, with no Chinese fallback in English', () => {
  const f = privateFixture(); f.state.view.privateDisplays[5] = D.applyDisplay(f.row, { 5: f.record }, 'player:1').presentation;
  const { node, body } = f.render(f.e); assert.equal(body.textContent, f.record.text);
  f.state.view.privateDisplays[5] = { ...f.state.view.privateDisplays[5], viewerScope: 'god', englishText: 'FORGED GOD COPY' };
  f.api.decorateGameEvent(f.e, node, f.env); assert.notEqual(body.textContent, f.record.text); assert.doesNotMatch(body.textContent, /FORGED|\p{Script=Han}/u); assert.equal(node.querySelector('.game-event-display'), null);
  f.state.view.privateDisplays = { 5: D.applyDisplay(f.row, { 5: f.record }, 'player:1').presentation }; f.api.decorateGameEvent(f.e, node, f.env);
  f.state.game.playerToken = 'new-player-token'; f.api.decorateGameEvent(f.e, node, f.env); node.querySelector('.game-event-translate').click();
  assert.equal(f.opened.at(-1).token, 'new-player-token');
});

test('actual mobile and desktop capability selectors cannot lend a god token to the player display editor', () => {
  for (const platform of ['mobile', 'desktop']) {
    const f = privateFixture(), s = f.scope; s.renderEventNode = () => null;
    s.openLiveHistoryTranslation = s.openHistoryTranslationM = () => {};
    vm.runInContext(platform === 'mobile' ? impl('gameDisplayEnvM') : desktopImpl('gameDisplayEnv'), s);
    const env = platform === 'mobile' ? s.gameDisplayEnvM() : s.gameDisplayEnv();
    assert.equal(env.getPrivateToken('player:1'), s.state.game.playerToken); assert.equal(env.getPrivateToken('player:2'), null); assert.equal(env.getPrivateToken('god'), null);
    s.state.godMode = true;
    if (platform === 'desktop') { assert.equal(env.getPrivateToken('god'), s.state.game.godToken); assert.equal(env.getPrivateToken('player:1'), null); }
    else assert.equal(env.getPrivateToken('god'), null);
  }
});

test('actual dual-client private source renders keep reasoning speakers and attack hints separate from translated text', () => {
  for (const platform of ['mobile', 'desktop']) {
    const f = privateFixture(), s = f.scope;
    s.isMine = () => false; s.seatLabel = () => 'Seat 2 · Raven'; s.escapeHtml = x => x;
    if (platform === 'mobile') vm.runInContext(impl('renderEnglishGameEvent'), s); else vm.runInContext(desktopImpl('renderEventNode'), s);
    const render = event => platform === 'mobile' ? s.renderEnglishGameEvent(event, s.state.view) : s.renderEventNode(event, true);
    const wolf = render(f.e); assert.equal(wolf.querySelector('.hint').textContent, 'Suggested attack: Seat 3');
    assert.doesNotMatch(wolf.querySelector('.game-event-body').textContent, /Suggested attack|Seat 2/);
    const reasoning = render({ ...f.e, type: 'ai_reasoning', visibleTo: 'god' }); assert.match(reasoning.querySelector('.meta').textContent, /Seat 2.*Private reasoning/); assert.equal(reasoning.classList.contains('private'), true);
    assert.doesNotMatch(reasoning.querySelector('.game-event-body').textContent, /Seat 2|\p{Script=Han}/u);
    const system = render({ ...f.e, type: 'system', text: '旧的私人记录。', data: {} });
    assert.equal(system.classList.contains('private'), true); assert.equal(system.querySelector('.meta').textContent, 'Private record'); assert.doesNotMatch(system.querySelector('.game-event-body').textContent, /\p{Script=Han}/u);
  }
});
