'use strict';
// Execute the production stack and browser handler; DOM visibility remains browser evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { impl } = require('../../helpers/helpers-mobile-notes');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');

function fixture() {
  const entries = [null], log = []; let index = 0;
  const scope = { state: { gameTab: 'speech', view: { finished: false } },
    history: { get state() { return entries[index]; }, pushState(value) { entries.splice(index + 1); entries.push(value); index++; }, replaceState(value) { entries[index] = value; } },
    overlayAlive: () => true, syncLayerScrollLock() {},
    setGameTab(tab) { scope.state.gameTab = tab; log.push('tab:' + tab); },
  };
  scope.window = scope;
  scope.askLeaveGame = () => {
    if (scope.state.view.finished) { log.push('finished-lobby'); scope.state.returningToLobby = true; return; }
    log.push('ask-leave'); scope.state.leaveAskOpen = true;
    scope.trackOverlay('modal', () => { log.push('close-leave'); scope.state.leaveAskOpen = false; });
  };
  vm.createContext(scope);
  const bridge = source.match(/window\.__mwwBack = function \(\) \{[\s\S]*?\n};/)[0];
  vm.runInContext('const backStack=[]; let overlayReplaceNext=false;\n' +
    ['writeMobileHistory', 'trackOverlay', 'dropTopOverlay', 'closeTopOverlayLayer', 'handleMobilePopState'].map(impl).join('\n') + '\n' + bridge +
    '\nfunction depth(){return backStack.length;} function uiClose(){const top=dropTopOverlay();top?.closeDom();}', scope);
  scope.trackOverlay('game', () => log.push('close-game'));
  return { scope, entries, log, get index() { return index; },
    back() { assert.ok(index > 0); index--; scope.handleMobilePopState({ state: entries[index] }); },
    forward() { assert.ok(index < entries.length - 1); index++; scope.handleMobilePopState({ state: entries[index] }); } };
}

test('closed overlays leave equal-depth history entries but the next real Back still asks to leave', () => {
  const f = fixture(); f.scope.trackOverlay('flip', () => f.log.push('close-flip')); f.scope.uiClose();
  assert.equal(f.entries[1].mww, 1); assert.equal(f.entries[2].mww, 1);
  assert.notEqual(f.entries[1].mwwPosition, f.entries[2].mwwPosition);
  f.back(); assert.equal(f.scope.depth(), 2); assert.equal(f.log.at(-1), 'ask-leave');
  f.back(); assert.equal(f.scope.depth(), 1); assert.equal(f.scope.state.leaveAskOpen, false);
  assert.deepEqual(f.log.slice(-2), ['ask-leave', 'close-leave']);
  f.back(); assert.equal(f.scope.depth(), 2); assert.equal(f.log.at(-1), 'ask-leave');
});

test('Back closes one live editor only, then returns to Speech before asking to leave', () => {
  const f = fixture(); f.scope.state.gameTab = 'notes';
  f.scope.trackOverlay('sheet', () => f.log.push('close-editor'));
  f.back(); assert.equal(f.scope.depth(), 1); assert.deepEqual(f.log, ['close-editor']);
  f.back(); assert.equal(f.scope.state.gameTab, 'speech'); assert.equal(f.scope.depth(), 1);
  assert.deepEqual(f.log, ['close-editor', 'tab:speech']);
  f.back(); assert.equal(f.log.at(-1), 'ask-leave');
});

test('dirty veto retains its editor and history guard without closing or leaving the match', () => {
  const f = fixture(); let dirty = true;
  f.scope.trackOverlay('sheet', () => f.log.push('close-editor'), { veto: () => dirty });
  f.back(); assert.equal(f.scope.depth(), 2); assert.deepEqual(f.log, []);
  assert.equal(f.scope.history.state.mww, 2);
  dirty = false; f.back(); assert.equal(f.scope.depth(), 1); assert.deepEqual(f.log, ['close-editor']);
});

test('Forward does not revive dismissed overlays or turn into a leave action', () => {
  const f = fixture(); f.scope.trackOverlay('sheet', () => f.log.push('close-editor'));
  f.back(); const before = f.log.slice(); assert.equal(f.scope.depth(), 1);
  f.forward(); assert.equal(f.scope.depth(), 1); assert.deepEqual(f.log, before);
});

test('finished Back requests lobby navigation without adding a dead sentinel', () => {
  const f = fixture(); f.scope.trackOverlay('flip', () => {}); f.scope.uiClose(); f.scope.state.view.finished = true;
  const count = f.entries.length; f.back();
  assert.deepEqual(f.log, ['finished-lobby']); assert.equal(f.scope.state.returningToLobby, true); assert.equal(f.entries.length, count);
});

test('unavailable browser history does not break the Android in-memory return bridge', () => {
  const f = fixture(); f.scope.history.pushState = f.scope.history.replaceState = () => { throw Error('history blocked'); };
  f.scope.trackOverlay('sheet', () => f.log.push('close-editor'));
  assert.equal(f.scope.__mwwBack(), true); assert.equal(f.scope.depth(), 1); assert.deepEqual(f.log, ['close-editor']);
  assert.equal(f.scope.__mwwBack(), true); assert.equal(f.scope.depth(), 2); assert.equal(f.log.at(-1), 'ask-leave');
});
