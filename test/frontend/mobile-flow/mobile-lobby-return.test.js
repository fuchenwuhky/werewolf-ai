'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');

function fixture(view = {}) {
  const f = mobileNotes({ locale: 'en-US' }), { scope, state, result } = f;
  Object.assign(state.view, view); state.leaveAskOpen = false;
  state.view.me = { seat: 1 };
  let reloads = 0, stops = 0, persists = 0;
  scope.location = { reload() { reloads++; } };
  scope.stopPolling = () => { stops++; };
  scope.captureDraft = () => ({ text: state.draft?.text || '', target: state.draft?.target ?? null });
  scope.persistGameHandle = immediate => { assert.equal(immediate, true); persists++; };
  scope.closeModalTop = () => {
    const options = result.modalOptions; result.modal = null; result.modalOptions = null;
    options?.onTeardown?.();
  };
  scope.$ = selector => f.nodes.find(n => '#' + n.id === selector) || null;
  for (const name of ['makeDecisionPromptM', 'returnToLobbyM', 'syncLeaveGamePromptM', 'askLeaveGame']) {
    if (source.includes(`function ${name}(`)) vm.runInContext(impl(name), scope);
  }
  scope.WWGameDraft.writeHandle(scope.localStorage, 'mww_current', state.game);
  return { ...f, get reloads() { return reloads; }, get stops() { return stops; }, get persists() { return persists; },
    click(key) { const b = f.nodes.find(n => n.attrs['data-i18n'] === key); assert.ok(b, key); return b.click(); } };
}

for (const terminated of [false, true]) test(`finished mobile return goes straight to lobby (terminated=${terminated})`, () => {
  const f = fixture({ finished: true, terminated }); f.scope.askLeaveGame();
  assert.equal(f.result.modal, undefined); assert.equal(f.state.leaveAskOpen, false);
  assert.equal(f.reloads, 1); assert.equal(f.stops, 1); assert.equal(f.persists, 0);
  assert.equal(f.scope.localStorage.getItem('mww_current'), null);
});

for (const paused of [null, { kind: 'network' }]) test(`unfinished return keeps the confirmation and a neutral stay action (paused=${!!paused})`, () => {
  const f = fixture({ finished: false, paused }), draft = { text: 'Unsent reasoning', target: 4 };
  f.state.draft = draft; const handle = f.scope.localStorage.getItem('mww_current');
  f.scope.askLeaveGame(); assert.ok(f.result.modal); assert.equal(f.reloads, 0); assert.equal(f.stops, 0);
  assert.equal(f.label('game.leaveHint').textContent, f.scope.I18N.t('game.leaveHint'));
  assert.equal(f.label('game.stayInMatch').textContent, 'Stay in match');
  f.click('game.stayInMatch'); assert.equal(f.state.leaveAskOpen, false); assert.equal(f.reloads, 0);
  assert.equal(f.state.draft, draft); assert.equal(draft.text, 'Unsent reasoning');
  assert.equal(f.scope.localStorage.getItem('mww_current'), handle);
});

test('confirmed unfinished return persists once, stops observation once and does not terminate the match', () => {
  const f = fixture({ finished: false }); f.scope.askLeaveGame();
  const leave = f.label('game.lobby'); leave.click(); leave.click();
  assert.equal(f.reloads, 1); assert.equal(f.stops, 1); assert.equal(f.persists, 1);
  assert.equal(f.state.view.finished, false); assert.ok(f.scope.localStorage.getItem('mww_current'));
});

test('ending while confirmation is open refreshes its copy without forcing a return or claiming resumability', () => {
  const f = fixture({ finished: false }); f.scope.askLeaveGame();
  f.state.view.finished = true; f.scope.syncLeaveGamePromptM();
  assert.equal(f.label('game.endedLeaveHint').textContent, 'This match has ended. Return to the lobby or keep viewing it.');
  assert.equal(f.label('game.stayInMatch').textContent, 'Stay in match'); assert.equal(f.reloads, 0);
  f.click('game.stayInMatch'); assert.equal(f.state.leaveAskOpen, false); assert.equal(f.reloads, 0);
  assert.match(impl('applyView'), /if \(state\.leaveAskOpen\) syncLeaveGamePromptM\(\)/);
});

test('replacement/close tears down leave confirmation flags so the next return remains usable', () => {
  const f = fixture({ finished: false }); f.scope.askLeaveGame();
  f.result.modalOptions.onTeardown(); assert.equal(f.state.leaveAskOpen, false);
  f.scope.askLeaveGame(); assert.ok(f.result.modal); assert.equal(f.state.leaveAskOpen, true);
});

test('finished return cannot erase another window match handle or desktop keys', () => {
  const f = fixture({ finished: true }); f.scope.WWGameDraft.writeHandle(f.scope.localStorage, 'mww_current', { gameId: 'other-match' });
  f.scope.localStorage.setItem('ww_current', 'desktop handle'); f.scope.askLeaveGame();
  assert.equal(f.scope.WWGameDraft.readHandle(f.scope.localStorage, 'mww_current').gameId, 'other-match');
  assert.equal(f.scope.localStorage.getItem('ww_current'), 'desktop handle'); assert.equal(f.reloads, 1);
});

test('storage rejection or malformed handles cannot block finished navigation', () => {
  for (const broken of ['bad-json', 'blocked-read']) {
    const f = fixture({ finished: true });
    if (broken === 'bad-json') f.scope.localStorage.setItem('mww_current', '{');
    else f.scope.localStorage.getItem = () => { throw Error('storage blocked'); };
    f.scope.askLeaveGame(); assert.equal(f.reloads, 1); assert.equal(f.stops, 1);
  }
});

test('confirmed return backs up unsent speech by owner, match and seat without submitting or restoring a target', () => {
  const f = fixture({ finished: false }), draft = { text: 'Compare only earlier speeches.', target: 4 };
  f.state.draft = draft; f.scope.askLeaveGame(); f.click('game.lobby');
  const at = f.scope.WWPublicHistoryUI.recoveredInputScope(f.state);
  const saved = f.scope.WWDraftStore.readRecoveredInput(f.scope.sessionStorage, at);
  assert.equal(saved.entries.length, 1); assert.equal(saved.entries[0].text, draft.text);
  assert.equal(f.reloads, 1); assert.equal(f.persists, 1); assert.equal(f.state.draft, draft);
  assert.equal(f.scope.WWDraftStore.readRecoveredInput(f.scope.sessionStorage, { ...at, seat: 2 }), null);
  assert.equal(f.scope.WWDraftStore.readRecoveredInput(f.scope.sessionStorage, { ...at, gameId: 'other' }), null);
});

test('failed draft storage or full backup prevents navigation rather than silently losing unsent speech', () => {
  for (const kind of ['storage-blocked', 'backup-full']) {
    const f = fixture({ finished: false }); f.state.draft = { text: 'Keep this unsent speech.' };
    if (kind === 'storage-blocked') f.scope.sessionStorage.setItem = () => { throw Error('blocked'); };
    else for (let n = 0; n < 10; n++) f.scope.WWPublicHistoryUI.preserveRecoveredInput(f.state, f.scope.sessionStorage, `Old draft ${n}`);
    f.scope.askLeaveGame(); f.click('game.lobby');
    assert.equal(f.reloads, 0); assert.equal(f.stops, 0); assert.equal(f.persists, 0);
    assert.notEqual(f.state.returningToLobby, true); assert.equal(f.state.draft.text, 'Keep this unsent speech.');
    assert.equal(f.result.flashes.at(-1), f.scope.I18N.t('game.leaveDraftFailed'));
  }
});

test('mobile navigation synchronizes visual active and exactly one aria-current across all main pages', () => {
  const f = mobileNotes({ locale: 'en-US' }), ids = ['m-tab-start', 'm-tab-game', 'm-tab-codex', 'm-tab-me'];
  const nodes = Object.fromEntries(['m-tabbar', 'm-player', ...ids].map(id => {
    const n = f.scope.el('button'); n.id = id;
    // This fixture's generic toggle lacks its optional force argument; implement actual DOM semantics here.
    const classes = new Set(); n.classList.toggle = (key, force) => { if (force) classes.add(key); else classes.delete(key); };
    n.classList.contains = key => classes.has(key); return [id, n];
  }));
  f.scope.$ = selector => nodes[selector.slice(1)] || null;
  vm.runInContext(source.match(/const TAB_OF_SCREEN = .*\r?\nconst TAB_BTN_IDS = .*;/)[0] + '\n' + impl('syncTabbar'), f.scope);
  for (const [screen, active] of [['m-boards', ids[0]], ['m-games', ids[1]], ['m-codex', ids[2]], ['m-player', ids[3]], ['m-boards', ids[0]]]) {
    f.scope.syncTabbar(screen); assert.equal(nodes['m-tabbar'].classList.contains('hidden'), false);
    for (const id of ids) { assert.equal(nodes[id].classList.contains('active'), id === active); assert.equal(nodes[id].attrs['aria-current'], id === active ? 'page' : undefined); }
  }
  nodes['m-player'].dataset.section = 'profiles'; f.scope.syncTabbar('m-player');
  assert.equal(nodes['m-tabbar'].classList.contains('hidden'), true); assert.ok(ids.every(id => !nodes[id].attrs['aria-current']));
  for (const screen of ['m-setup', 'm-game', 'm-settings']) {
    f.scope.syncTabbar(screen); assert.equal(nodes['m-tabbar'].classList.contains('hidden'), true);
    assert.ok(ids.every(id => !nodes[id].attrs['aria-current']));
  }
});
