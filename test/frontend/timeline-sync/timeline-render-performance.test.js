'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const UI = require('../../../web/shared/public-history-ui');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const frame = maps => ({ gameId: 'qa-match', ownerProfileId: 'qa-owner', observation: { epoch: 'qa-entry' },
  me: { seat: 1 }, privateDisplayScope: 'player:1', publicDisplays: maps || {}, privateDisplays: {} });

test('display diffs compare full snapshots semantically and preserve their source without idle DOM work', () => {
  const before = frame({ 1: { englishText: 'A' }, 2: { englishText: 'B' } }), saved = JSON.stringify(before);
  assert.deepEqual([...UI.changedDisplaySeqs(before, structuredClone(before))], []);
  const next = frame({ 1: { englishText: 'Edited A' }, 3: { englishText: 'C' } });
  assert.deepEqual([...UI.changedDisplaySeqs(before, next)].sort(), [1, 2, 3]);
  assert.equal(JSON.stringify(before), saved);
});

test('delta refresh metadata includes removals and private changes without contaminating views or public records', () => {
  const before = frame({ 1: { englishText: 'A' }, 2: { englishText: 'B' } });
  before.privateDisplays = { 4: { viewerScope: 'player:1', englishText: 'Private A' } };
  const raw = { ...frame({ 1: { englishText: 'A' } }), publicDisplaysMode: 'merge', publicDisplaysRemoved: ['2'],
    privateDisplaysMode: 'merge', privateDisplaysRemoved: [], privateDisplays: { 4: { viewerScope: 'player:1', englishText: 'Private B' } } };
  const saved = JSON.stringify(raw), merged = UI.mergeGameDisplays(before, raw);
  assert.deepEqual([...UI.changedDisplaySeqs(before, merged)].sort(), [2, 4]);
  assert.equal(merged.publicDisplays[1], raw.publicDisplays[1]); assert.equal(JSON.stringify(raw), saved);
  assert.equal(Object.hasOwn(merged, 'changedDisplaySeqs'), false);
});

test('refresh metadata does not retain the previous view and its full event history after the next view stays live', () => {
  const source = `
    const assert = require('node:assert/strict'), UI = require(${JSON.stringify(path.resolve(__dirname, '..', '..', '..', 'web', 'shared', 'public-history-ui'))});
    let current;
    const old = (() => {
      const prior = { gameId: 'A', ownerProfileId: 'P', observation: { epoch: 'E' }, events: Array.from({length: 1000}, (_,i) => ({seq:i+1,text:'Old history'})), publicDisplays: {} };
      const weak = new WeakRef(prior);
      current = UI.mergeGameDisplays(prior, { gameId: 'A', ownerProfileId: 'P', observation: { epoch: 'E' }, events: [], publicDisplays: {}, publicDisplaysMode: 'merge', publicDisplaysRemoved: [] });
      return weak;
    })();
    setImmediate(async () => {
      for (let i=0;i<12;i++) { global.gc(); await new Promise(r=>setImmediate(r)); }
      assert.equal(old.deref(), undefined, 'Previous snapshot is retained by refresh bookkeeping');
      assert.equal(current.gameId, 'A'); assert.equal(current.events.length, 0);
      console.log('previous-view-collected');
    });`;
  const result = spawnSync(process.execPath, ['--expose-gc', '-e', source], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /previous-view-collected/);
});

test('owner, match, epoch, viewer, scope, end and display errors invalidate targeted refresh', () => {
  const before = frame({ 1: { englishText: 'A' } });
  for (const change of [{ ownerProfileId: 'other' }, { gameId: 'other' }, { observation: { epoch: 'other' } },
    { me: { seat: 2 } }, { privateDisplayScope: 'god' }, { finished: true }, { publicDisplaysError: 'IO_FAILED' }, { privateDisplaysError: 'IO_FAILED' }]) {
    assert.equal(UI.changedDisplaySeqs(before, { ...before, ...change }), null);
  }
});

test('unchanged full and empty delta frames never query event DOM or read scroll geometry', () => {
  const previous = frame({ 1: { englishText: 'A' } });
  for (const current of [structuredClone(previous), UI.mergeGameDisplays(previous, { ...frame(), publicDisplaysMode: 'merge', publicDisplaysRemoved: [] })]) {
    const forbidden = () => { throw Error('IDLE_LAYOUT_OR_DOM_SCAN'); };
    UI.refreshGameDisplays({ querySelectorAll: forbidden, querySelector: forbidden, getBoundingClientRect: forbidden },
      { state: { view: current, displayedEvents: new Map([[1, {}]]) } }, previous);
  }
});

test('one changed display resolves only its rendered row, not a thousand untouched rows or the night queue', () => {
  const previous = frame({ 5: { englishText: 'A' } }), view = frame({ 5: { englishText: 'B' } });
  const queried = [], row = { dataset: { eventSeq: '5' }, _publicDisplaySignature: null };
  const container = { scrollTop: 900, scrollHeight: 1000, clientHeight: 100, querySelectorAll() { throw Error('FULL_SCAN'); } };
  // Invalid hashes intentionally exercise the actual safe no-copy branch, not a mock decorator.
  UI.refreshGameDisplays(container, { state: { view, displayedEvents: new Map([[5, { seq: 5, visibleTo: 'all' }]]) },
    getEventNode: seq => { queried.push(seq); return row; } }, previous);
  assert.deepEqual(queried, [5]); assert.equal(container.scrollTop, 1000);
  queried.length = 0;
  UI.refreshGameDisplays(container, { state: { view, displayedEvents: new Map() }, getEventNode: seq => { queried.push(seq); return row; } }, previous);
  assert.deepEqual(queried, []);
});

test('reading anchor uses logarithmic layout reads and ignores scrubbed rows; pinned readers need no row scan', () => {
  let reads = 0, scans = 0;
  const rows = Array.from({ length: 3000 }, (_, i) => ({ dataset: { eventSeq: String(i + 1) }, hidden: i === 1499,
    getBoundingClientRect() { reads++; return { top: (i - 1500) * 40, bottom: (i - 1500) * 40 + 40 }; } }));
  const container = { scrollTop: 60000, scrollHeight: 120000, clientHeight: 500, getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll() { scans++; return rows; } };
  const anchor = UI.timelineAnchor(container);
  assert.equal(anchor.seq, '1501'); assert.equal(anchor.offset, 0); assert.ok(reads <= 14, String(reads)); assert.equal(scans, 1);
  container.scrollTop = 119500; reads = 0; scans = 0;
  assert.equal(UI.timelineAnchor(container).pinned, true); assert.equal(reads, 0); assert.equal(scans, 0);
});

test('actual anchor restoration overrides CSS smooth scrolling during both reading and follow-bottom writes', () => {
  const container = { style: { scrollBehavior: 'smooth' }, scrollHeight: 1200, querySelector: () => ({ getBoundingClientRect: () => ({ top: 70 }) }),
    getBoundingClientRect: () => ({ top: 10 }) };
  let scroll = 500;
  Object.defineProperty(container, 'scrollTop', { get: () => scroll, set(value) { assert.equal(this.style.scrollBehavior, 'auto'); scroll = value; } });
  UI.restoreTimelineAnchor(container, { seq: '2', offset: 20, scrollTop: 400, pinned: false });
  assert.equal(scroll, 540); assert.equal(container.style.scrollBehavior, 'smooth');
  UI.restoreTimelineAnchor(container, { pinned: true }); assert.equal(scroll, 1200); assert.equal(container.style.scrollBehavior, 'smooth');
});

test('anchor scroll failure restores the original style instead of disabling smooth scrolling permanently', () => {
  const container = { style: { scrollBehavior: 'smooth' }, scrollHeight: 500, querySelector() {} };
  Object.defineProperty(container, 'scrollTop', { set() { throw Error('SCROLL_WRITE_FAILED'); } });
  assert.throws(() => UI.restoreTimelineAnchor(container, { pinned: true }), /SCROLL_WRITE_FAILED/);
  assert.equal(container.style.scrollBehavior, 'smooth');
});

test('actual mobile snapshot batches rows, preserves dawn/night ordering, cursor and every source record', () => {
  const f = mobileNotes(), s = f.scope, flow = s.el('div'); let mounts = 0;
  const layoutOrder = [];
  const append = flow.appendChild.bind(flow); flow.appendChild = child => { mounts++; return append(child); };
  s.$ = selector => selector === '#m-flow' ? flow : { classList: { contains: () => true } };
  for (const name of ['feedStage', 'updateLive', 'scrollFlow', 'updateHeader', 'updateSeats', 'renderMyCard', 'updateActionbar',
    'updatePausedBanner', 'updateMemoryChip', 'maybeShowRole', 'persistGameHandle', 'paintActionSync', 'showRecoveredInput', 'clearNightWaitM']) s[name] = () => {};
  for (const name of ['scrollFlow', 'updateHeader', 'updateActionbar', 'maybeShowRole', 'showRecoveredInput']) s[name] = () => layoutOrder.push(name);
  s.displayGameEventM = e => { s.state.displayedEvents.set(e.seq, e); const node = s.el('div'); node.dataset.eventSeq = e.seq; return node; };
  s.flushNightBroadcastM = () => { for (const e of s.state.nightQueue || []) flow.appendChild(s.displayGameEventM(e)); s.state.nightQueue = []; };
  s.playNightBroadcastM = () => { throw Error('DAWN_LEFT_A_NIGHT_QUEUE'); };
  s.WWPhaseLabel = { isNightEvent: () => false }; s.state.playerAfter = 0;
  s.flowPinned = true; s.flowNewCount = 0;
  const events = [{ seq: 1, type: 'speech' }, { seq: 2, type: 'night_step' }, { seq: 3, type: 'phase' }, { seq: 4, type: 'speech' }];
  vm.runInContext(impl('applyView'), s); s.applyView({ ...frame(), players: [], events });
  assert.deepEqual(flow.children.map(n => n.dataset.eventSeq), [1, 2, 3, 4]); assert.equal(mounts, 3);
  assert.equal(s.state.playerAfter, 4); assert.equal(s.state.displayedEvents.size, 4);
  assert.equal(layoutOrder.at(-1), 'scrollFlow', 'Initial following must run after header, action and reveal layouts, not before them');
});

test('actual mobile scroll records the new anchor after its Latest row changes pane height, but ignores external resize scrolling', () => {
  const f = mobileNotes(), s = f.scope, flow = { scrollHeight: 1000, scrollTop: 400, clientHeight: 400 };
  let resizing = false, rememberedHeight = 0, followCalls = [];
  s.$ = () => flow; s.flowSelfScroll = false; s.flowPinned = true; s.flowNewCount = 0;
  s.state.timelineViewport = { isResizing: () => resizing, remember: () => { rememberedHeight = flow.clientHeight; } };
  s.state.timelineReader = { atLatest: () => true, setFollowing: follow => followCalls.push(follow) };
  s.updateToBottomBtn = () => { flow.clientHeight = 348; };
  vm.runInContext(impl('onFlowScroll'), s); s.onFlowScroll();
  assert.equal(s.flowPinned, false); assert.equal(rememberedHeight, 348); assert.deepEqual(followCalls, [false]);
  resizing = true; s.flowPinned = true; s.onFlowScroll();
  assert.equal(s.flowPinned, true); assert.deepEqual(followCalls, [false]);
});

test('actual role reveal captures follow/read intention before expanding actions, including an older segment', () => {
  for (const following of [true, false]) {
    const f = mobileNotes(), s = f.scope, flow = { clientHeight: 313 };
    let restored, remembered, capturedHeight, headerUpdated = false;
    s.$ = () => flow; s.flowPinned = following;
    s.WWPublicHistoryUI.timelineAnchor = () => { capturedHeight = flow.clientHeight; return { seq: '1501', offset: -12, pinned: true }; };
    s.WWPublicHistoryUI.restoreTimelineAnchor = (_flow, anchor) => { restored = { ...anchor }; };
    s.state.timelineReader = { atLatest: () => following, setFollowing: value => { assert.equal(value, following); } };
    s.state.timelineViewport = { remember: () => { remembered = s.flowPinned; } };
    s.renderMyCard = () => {};
    s.updateHeader = view => { assert.equal(view, s.state.view); assert.equal(s.state.roleRevealed, true); headerUpdated = true; };
    s.updateActionbar = () => { flow.clientHeight = 255; };
    s.rerenderGameFlowM = () => { s.flowPinned = false; };
    s.updateToBottomBtn = () => {};
    vm.runInContext(impl('revealGameRoleM'), s); s.revealGameRoleM();
    assert.equal(capturedHeight, 313, 'Anchor must be captured before the action area shrinks the pane');
    assert.equal(s.state.roleRevealed, true);
    assert.equal(headerUpdated, true, 'Reveal must refresh the current action header immediately');
    assert.deepEqual(restored, { seq: '1501', offset: -12, pinned: following });
    assert.equal(s.flowPinned, following); assert.equal(remembered, following);
  }
});

test('reopening an already revealed role does not rebuild the action form or remount a reading segment', () => {
  const f = mobileNotes(), s = f.scope;
  s.state.roleRevealed = true; s.flowPinned = false;
  s.$ = s.renderMyCard = s.updateActionbar = s.rerenderGameFlowM = () => { throw Error('REOPEN_MUST_NOT_REBUILD'); };
  vm.runInContext(impl('revealGameRoleM'), s); s.revealGameRoleM();
  assert.equal(s.flowPinned, false); assert.equal(s.state.roleRevealed, true);
});

test('actual desktop batch flushes earlier rows before phase side effects and mounts a speech batch once', () => {
  const f = mobileNotes(), s = f.scope, flow = s.el('div'); let mounts = 0;
  const append = flow.appendChild.bind(flow); flow.appendChild = child => { mounts++; return append(child); };
  s.$ = () => flow; s.streamNearBottom = () => false; s.showNewMsgPill = () => {};
  s.displayGameEvent = e => {
    if (e.type === 'phase') { for (const queued of s.state.nightQueue || []) { const node = s.el('div'); node.dataset.eventSeq = queued.seq; flow.appendChild(node); } s.state.nightQueue = []; }
    const node = s.el('div'); node.dataset.eventSeq = e.seq; return node;
  };
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
  const fn = /function appendEvents\([^\n]*\) \{[\s\S]*?\r?\n}\r?\n/.exec(source)[0];
  vm.runInContext(fn, s);
  s.appendEvents([{ seq: 1, type: 'speech' }, { seq: 2, type: 'night_step' }, { seq: 3, type: 'phase' }, { seq: 4, type: 'speech' }]);
  assert.deepEqual(flow.children.map(n => n.dataset.eventSeq), [1, 2, 3, 4]); assert.equal(mounts, 3);
  assert.equal(s.state.newMsgCount, 3);
});
