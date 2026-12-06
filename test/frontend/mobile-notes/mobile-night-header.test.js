'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Locale = require('../../../web/shared/game-locale');
const Content = require('../../../web/shared/content-locale');
const I18N = require('../../../web/i18n');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');

function fixture() {
  const nodes = new Map(['#m-day', '#m-phase', '#m-owner'].map(id => [id, { textContent: '' }]));
  const painted = [], events = [], gaps = [];
  const state = { roleRevealed: true, view: { day: 1, phase: 'night', pending: { task: 'night_guard', pendingId: 'same-action' } },
    nightOpen: true, nightQueue: ['guard', 'wolf', 'seer', 'witch'].map((step, i) => ({ data: { step, index: i + 1, total: 4 } })) };
  const context = { state, NIGHT_BROADCAST_GAP_M: 12000, $: id => nodes.get(id), I18N: { t: (k, vars) => {
    const value = I18N.lookup(k, 'en-US'); return value?.replace(/\{(\w+)\}/g, (_, name) => vars?.[name]);
  }, getLocale: () => 'en-US' }, PHASE_LABEL: { night: '夜晚' },
    window: { WWContentLocale: Content, WWGameLocale: Locale },
    document: { getElementById: () => ({ appendChild: node => events.push(node) }), body: { classList: { toggle() {} } } },
    clearNightWaitM() {}, showNightWaitM() {}, displayGameEventM: e => e, scrollFlow() {},
    setTimeout(resolve, gap) { gaps.push(gap); resolve(); } };
  vm.createContext(context);
  for (const name of ['updateHeader', 'flushNightBroadcastM', 'playNightBroadcastM']) {
    vm.runInContext(source.match(new RegExp('(?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}'))[0], context);
  }
  const actualHeader = context.updateHeader;
  context.updateHeader = v => { actualHeader(v); painted.push(nodes.get('#m-phase').textContent); };
  return { context, state, nodes, painted, events, gaps };
}

test('actual mobile night playback preserves the human action header throughout every fixed broadcast cue', async () => {
  const f = fixture(); const pending = f.state.view.pending;
  await f.context.playNightBroadcastM();
  assert.equal(f.painted.length, 4); assert.deepEqual(f.painted, Array(4).fill('Night · Your turn'));
  assert.equal(f.nodes.get('#m-phase').textContent, f.painted[3]);
  assert.deepEqual(f.gaps, [12000, 12000, 12000, 12000]); assert.equal(f.events.length, 4);
  assert.equal(f.state.view.pending, pending); assert.equal(f.state.nightPlaying, false); assert.equal(f.state.nightQueue.length, 0);
});

test('an unrevealed card never exposes pending task or misleading action progress in the mobile header', async () => {
  const f = fixture(); f.state.roleRevealed = false;
  await f.context.playNightBroadcastM();
  assert.deepEqual(f.painted, Array(4).fill('Night')); assert.equal(f.events.length, 4);
  assert.equal(f.state.view.pending.task, 'night_guard'); assert.equal(f.state.view.pending.pendingId, 'same-action');
});

test('flushing a night queue updates the header once and cannot replace a completed/daytime phase with a night label', () => {
  const f = fixture(); f.state.view.phase = 'speech'; f.state.view.finished = true;
  f.context.flushNightBroadcastM();
  assert.equal(f.painted.length, 1); assert.equal(f.nodes.get('#m-phase').textContent, I18N.lookup('game.finished', 'en-US'));
  assert.equal(f.state.lastNightStep.step, 'witch'); assert.equal(f.state.nightQueue.length, 0); assert.equal(f.events.length, 4);
});
