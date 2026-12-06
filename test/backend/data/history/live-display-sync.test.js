'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const { mobileNotes, impl } = require('../../../helpers/helpers-mobile-notes');
const Public = require('../../../../src/profiles/display/public-history');
const projectRow = Public.projectPublicHistoryRow;
const D = require('../../../../src/profiles/display/history-displays');
const L = require('../../../../src/profiles/display/live-displays');
const UI = require('../../../../web/shared/public-history-ui');
const Connection = require('../../../../web/shared/connection-state');
const Private = require('../../../../src/profiles/display/private-displays');
const speech = (seq = 1, text = '先听完所有发言，再讨论谁拿警徽。') => ({ seq, day: 1, phase: 'sheriff', type: 'speech', actor: 2, visibleTo: 'all', data: { context: 'sheriff', text }, ts: 10 });
const source = () => ({ players: [{ seat: 1, name: 'Me' }, { seat: 2, name: 'Raven' }], rules: { revealOnDeath: false } });
const record = (event, text = 'Listen to every speech before discussing the badge.', revision = 1) => ({
  seq: event.seq, targetLocale: D.TARGET, viewerScope: D.SCOPE, ...projectRow(event, source(), true).presentation,
  text, revision, editedByUser: true, translatorVersion: D.VERSION, updatedAt: '2026-10-03T01:00:00.000Z' });
const frame = (publicDisplays, epoch = 'epoch-A') => ({ gameId: 'match-A', ownerProfileId: 'owner-A', observation: { epoch, revision: 1 }, publicDisplays, events: [] });
function counted(fn) {
  const original = Public.projectPublicHistoryRow; let calls = 0;
  Public.projectPublicHistoryRow = (...args) => { calls++; return original(...args); };
  try { fn(() => calls); } finally { Public.projectPublicHistoryRow = original; }
}

test('immutable live projections reuse hashes/renders on idle/private updates but invalidate changed/ambiguous source rows', () => counted(calls => {
  const cache = new L.LiveDisplayCache(), s = source(), events = [speech(), speech(2), { ...speech(3), visibleTo: [1] }, { ...speech(4), data: { context: 'wolf', text: 'PRIVATE WOLF' } }];
  const before = JSON.stringify(events), initial = cache.project('owner:match:1', events, s, {});
  assert.equal(calls(), 2); assert.deepEqual(Object.keys(initial), ['1', '2']); assert.equal(Object.isFrozen(initial[1]), true);
  assert.equal(cache.project('owner:match:1', events, s, {}), initial); assert.equal(calls(), 2);
  events.push({ ...speech(5), type: 'ai_reasoning', visibleTo: 'god' });
  assert.equal(cache.project('owner:match:1', events, s, {}), initial); assert.equal(calls(), 2);
  assert.equal(JSON.stringify(events.slice(0, 4)), before); assert.doesNotMatch(JSON.stringify(initial), /PRIVATE WOLF/);
  events[0].day = 2; const changed = cache.project('owner:match:1', events, s, {});
  assert.equal(calls(), 3); assert.notEqual(changed[1].sourceEventHash, initial[1].sourceEventHash); assert.equal(changed[2], initial[2]);
  events.push({ ...events[1] }); const ambiguous = cache.project('owner:match:1', events, s, {}); assert.equal(ambiguous[2], undefined);
  events.pop(); const restored = cache.project('owner:match:1', events, s, {}); assert.equal(calls(), 4); assert.deepEqual(restored[2], initial[2]);
  assert.equal(cache.project('owner:match:1', JSON.parse(JSON.stringify(events)), s, {}), restored);
}));

test('translation versions, removal, render dependencies and owner/viewer namespaces cannot reuse the wrong copy', () => counted(calls => {
  const cache = new L.LiveDisplayCache(), events = [speech()], s = source();
  const first = cache.project('owner:match:1', events, s, { 1: record(events[0]) }); assert.equal(first[1].englishText, record(events[0]).text);
  assert.equal(cache.project('owner:match:1', events, s, { 1: record(events[0]) }), first); assert.equal(calls(), 1);
  const edited = cache.project('owner:match:1', events, s, { 1: record(events[0], 'A manually revised English version.', 2) });
  assert.equal(edited[1].displayRevision, 2); assert.equal(edited[1].englishText, 'A manually revised English version.');
  const removed = cache.project('owner:match:1', events, s, {}); assert.equal(removed[1].displayStatus, 'missing');
  s.rules.revealOnDeath = true; cache.project('owner:match:1', events, s, {}); assert.equal(calls(), 4);
  assert.equal(cache.project('another-owner:match:1', events, s, {})[1].englishText, '');
  assert.equal(cache.project('owner:match:god', [{ ...events[0], visibleTo: 'god' }], s, {})[1], undefined);
}));

test('projection cache evicts by aggregate bytes and entry count; oversized scenes remain readable without being retained', () => {
  const cache = new L.LiveDisplayCache();
  for (let i = 0; i < L.CACHE_ENTRIES + 3; i++) cache.project('fixture-' + i, [speech()], source(), {});
  assert.equal(cache.entries.size, L.CACHE_ENTRIES); assert.equal(cache.entries.has('fixture-0'), false); assert.ok(cache.bytes <= L.CACHE_BYTES);
  const huge = cache.project('oversized', [speech(1, '我'.repeat(Math.ceil(L.CACHE_BYTES / 6)))], source(), {});
  assert.equal(huge[1].needsTranslation, true); assert.equal(cache.entries.has('oversized'), false); assert.ok(cache.bytes <= L.CACHE_BYTES);
});

test('bounded immutable read cache reuses validated files; strict reads, commits, external corruption and TTL force authoritative revalidation', async t => {
  const dir = cleanupAfter(t, fs.mkdtempSync(path.join(os.tmpdir(), 'ww-display-sync-'))), pid = '11111111-2222-3333-4444-555555555555';
  const store = new D.HistoryDisplayStore({ profilesRoot: dir }), e = speech(), resolveRow = () => Public.projectPublicHistoryRow(e, source(), true);
  const request = { ...record(e), expectedRevision: 0 };
  await store.put({ profileId: pid, gameId: 'match', resolveRow, request });
  const file = store.file(pid, 'match'), original = fs.readFileSync; let reads = 0;
  fs.readFileSync = (name, ...args) => { if (String(name) === file) reads++; return original(name, ...args); };
  try {
    const first = store.peek(pid, 'match'); assert.equal(store.peek(pid, 'match'), first); assert.equal(reads, 1);
    assert.equal(Object.isFrozen(first[1]), true); assert.throws(() => { first[1].text = 'Bad overwrite'; }, TypeError);
    const strict = store.get(pid, 'match'); strict[1].text = 'Independent strict read'; assert.equal(reads, 2); assert.notEqual(store.peek(pid, 'match')[1].text, strict[1].text);
    store._readCache.get(file).at -= D.READ_CACHE_MS; store.peek(pid, 'match'); assert.equal(reads, 4);
    await store.put({ profileId: pid, gameId: 'match', resolveRow, request: { ...request, expectedRevision: 1, text: 'A second accepted copy.' } });
    assert.equal(store.peek(pid, 'match')[1].revision, 2);
    const valid = original(file); fs.writeFileSync(file, 'broken');
    assert.throws(() => store.peek(pid, 'match'), err => err.errorCode === 'HISTORY_DISPLAY_STORAGE_FAILED'); assert.equal(store._readCache.has(file), false);
    fs.writeFileSync(file, valid); assert.equal(store.peek(pid, 'match')[1].text, 'A second accepted copy.');
    for (let i = 0; i < D.READ_CACHE_ENTRIES + 2; i++) store.peek(pid, 'empty-' + i);
    assert.equal(store._readCache.size, D.READ_CACHE_ENTRIES); assert.ok(store._readCacheBytes <= D.READ_CACHE_BYTES);
  } finally { fs.readFileSync = original; }
});

test('negotiated patches include only changed public rows; source ambiguity removes a row and re-entry/owner change sends a replacement', () => {
  const cache = new L.LiveDisplayCache(), e = speech(), s = source();
  const initial = L.streamPatch(null, frame(cache.project('owner:match:1', [e], s, {})));
  assert.equal(initial.payload.publicDisplaysMode, 'replace'); assert.deepEqual(Object.keys(initial.payload.publicDisplays), ['1']);
  const idle = L.streamPatch(initial.next, frame(cache.project('owner:match:1', [e], s, {})));
  assert.equal(idle.payload.publicDisplaysMode, 'merge'); assert.deepEqual(idle.payload.publicDisplays, {}); assert.deepEqual(idle.payload.publicDisplaysRemoved, []);
  cache.forget('owner:match:1');
  const evicted = L.streamPatch(idle.next, frame(cache.project('owner:match:1', [e], s, {})));
  assert.deepEqual(evicted.payload.publicDisplays, {}, 'Cache eviction must not repeat semantically unchanged rows');
  const changed = L.streamPatch(idle.next, frame(cache.project('owner:match:1', [e, speech(2)], s, { 1: record(e) })));
  assert.deepEqual(Object.keys(changed.payload.publicDisplays), ['1', '2']);
  const removed = L.streamPatch(changed.next, frame(cache.project('owner:match:1', [e, { ...e }, speech(2)], s, { 1: record(e) })));
  assert.deepEqual(removed.payload.publicDisplaysRemoved, ['1']); assert.deepEqual(removed.payload.publicDisplays, {});
  assert.equal(L.streamPatch(removed.next, frame(changed.next.records, 'epoch-B')).payload.publicDisplaysMode, 'replace');
  assert.equal(L.streamPatch(changed.next, { ...frame(changed.next.records), ownerProfileId: 'owner-B' }).payload.publicDisplaysMode, 'replace');
  assert.equal(Connection.streamUrl('match', 'test-token', 8).includes('displayDelta'), false);
  assert.ok(Connection.streamUrl('match', 'test-token', 8, { displayDelta: true }).endsWith('&displayDelta=1'));
});

test('client merges without mutating the baseline, clears errors, accepts polling replacements and rejects missing/foreign/malformed bases', () => {
  const p = { englishText: 'Existing English' }, baseline = frame({ 1: p, 2: { englishText: 'Neighbor' } });
  const next = { ...frame({}), publicDisplaysMode: 'merge', publicDisplaysRemoved: [], publicDisplaysError: null };
  const idle = UI.mergeGameDisplays(baseline, next); assert.equal(idle.publicDisplays, baseline.publicDisplays); assert.equal(idle.publicDisplaysError, null);
  const merged = UI.mergeGameDisplays(baseline, { ...next, publicDisplays: { 1: { englishText: 'Edited English' } }, publicDisplaysRemoved: ['2'] });
  assert.equal(merged.publicDisplays[1].englishText, 'Edited English'); assert.equal(merged.publicDisplays[2], undefined); assert.equal(baseline.publicDisplays[1], p); assert.ok(baseline.publicDisplays[2]);
  const polling = frame({}); assert.equal(UI.mergeGameDisplays(merged, polling), polling);
  assert.equal(UI.mergeGameDisplays(null, { ...next, publicDisplaysMode: 'replace' }).publicDisplays, next.publicDisplays);
  for (const prior of [null, { ...baseline, gameId: 'match-B' }, { ...baseline, ownerProfileId: 'owner-B' }, frame({}, 'epoch-B')]) assert.throws(() => UI.mergeGameDisplays(prior, next), /PUBLIC_DISPLAY_BASE_MISSING/);
  for (const bad of [{ publicDisplaysMode: 'wrong' }, { publicDisplaysRemoved: null }, { publicDisplays: [] }, { publicDisplays: JSON.parse('{"__proto__":{}}') }, { publicDisplaysRemoved: ['-1'] }]) assert.throws(() => UI.mergeGameDisplays(baseline, { ...next, ...bad }), /PUBLIC_DISPLAY_FRAME_INVALID/);
  assert.equal(Object.prototype.englishText, undefined);
});

test('actual dual-client apply hooks preserve stored display maps and skip full DOM refresh on unrelated ordered frames', () => {
  const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'app.js'), 'utf8'), desktopImpl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(desktop)?.[0];
  for (const platform of ['mobile', 'desktop']) {
    const f = mobileNotes({ locale: 'en-US' }), s = f.scope, p = frame({ 1: { englishText: 'Prior saved copy' } }); let refreshes = 0;
    Object.assign(p, { players: [], events: [], day: 1 }); s.state.view = p; s.state.playerView = p; s.state.playerAfter = 10;
    s.$ = () => ({ classList: { contains: () => true }, innerHTML: '', appendChild() {} });
    s.WWPublicHistoryUI.refreshGameDisplays = () => { refreshes++; }; s.gameDisplayEnv = s.gameDisplayEnvM = () => ({});
    s.appendEvents = s.scheduleGameRender = s.hideNewMsgPill = () => {};
    for (const name of ['updateLive', 'scrollFlow', 'updateHeader', 'updateSeats', 'renderMyCard', 'updateActionbar', 'updatePausedBanner', 'updateMemoryChip', 'updateFinish', 'feedStage', 'paintActionSync']) s[name] = () => {};
    if (platform === 'mobile') {
      // Other applyView hooks are real but out of scope for this display-only no-event scene.
      s.maybeShowRole = s.renderCoach = s.updateResult = s.persistGameHandle = () => {};
      vm.runInContext(impl('applyView'), s);
    } else vm.runInContext(desktopImpl('applyView'), s);
    const idle = { ...p, publicDisplays: {}, publicDisplaysMode: 'merge', publicDisplaysRemoved: [] };
    s.applyView(idle); assert.equal(s.state.view.publicDisplays, p.publicDisplays, platform); assert.equal(refreshes, 0, platform);
    s.applyView({ ...idle, publicDisplays: { 1: { englishText: 'Updated saved copy' } } });
    assert.equal(s.state.view.publicDisplays[1].englishText, 'Updated saved copy', platform); assert.equal(refreshes, 1, platform); assert.equal(s.state.playerAfter, 10, platform);
  }
});

test('reproducible synthetic benchmark validates parity, isolation and lower repeated payloads without a model or data directory', () => {
  const script = path.join(__dirname, '..', '..', '..', '..', 'scripts', 'live-display-bench.js');
  const result = spawnSync(process.execPath, [script, '--events=120', '--frames=3'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); const report = JSON.parse(result.stdout);
  assert.equal(report.scope, 'synthetic-public-display-projection-and-encoding-only'); assert.equal(report.publicEvents, 120);
  assert.equal(report.modelCalls, 0); assert.equal(report.sourceUnchanged, true); assert.equal(report.baseline.projectionCalls, 360);
  assert.equal(report.optimized.projectionCalls, 0); assert.ok(report.optimized.encodedBytes < report.baseline.encodedBytes);
  assert.ok(report.singleEditBytes < report.initialBytes); assert.match(report.limits, /Not whole-view latency/);
  for (const argument of ['--events=0', '--frames=121']) {
    const bad = spawnSync(process.execPath, [script, argument], { encoding: 'utf8' }); assert.notEqual(bad.status, 0); assert.match(bad.stderr, /Invalid --/);
  }
});

test('private projection cache invalidates visibility hashes and never reuses another viewer copy', () => {
  const cache = new L.LiveDisplayCache({ isPublicHistoryEvent: Private.isPrivateDisplayEvent, projectPublicHistoryRow: Private.projectPrivateDisplayRow });
  const e = { ...speech(), visibleTo: [1, 2], type: 'wolf_propose' }, s = source(), project = scope => Private.projectPrivateDisplayRow(e, s, true, scope);
  const r = { ...record(speech()), viewerScope: 'player:1', ...project('player:1').presentation, text: 'A player-only English copy.' };
  const records = { 1: r }, first = cache.project('owner:match:1', [e], s, records, 'player:1');
  assert.equal(first[1].englishText, r.text); assert.equal(cache.project('owner:match:1', [e], s, records, 'player:1'), first);
  e.visibleTo = [1, 2, 3]; const changed = cache.project('owner:match:1', [e], s, records, 'player:1');
  assert.notEqual(first[1].sourceEventHash, changed[1].sourceEventHash); assert.equal(changed[1].displayStatus, 'stale'); assert.equal(changed[1].englishText, '');
  const god = cache.project('owner:match:1', [e], s, {}, 'god'); assert.equal(god[1].viewerScope, 'god'); assert.notEqual(god[1].sourceEventHash, changed[1].sourceEventHash);
  e.visibleTo = [2]; assert.deepEqual(cache.project('owner:match:1', [e], s, {}, 'player:1'), {});
});

test('private SSE copies are scope-specific deltas, removed explicitly and fully replaced on owner/epoch/view changes', () => {
  const privateFrame = (copies, scope = 'player:1', epoch = 'epoch-A') => ({ ...frame({}, epoch), privateDisplayScope: scope, privateDisplays: copies });
  const p = { viewerScope: 'player:1', englishText: 'Player English', sourceHash: 'a' }, first = L.streamPatch(null, privateFrame({ 1: p }));
  assert.equal(first.payload.privateDisplaysMode, 'replace'); const idle = L.streamPatch(first.next, privateFrame({ 1: { ...p } }));
  assert.equal(idle.payload.privateDisplaysMode, 'merge'); assert.deepEqual(idle.payload.privateDisplays, {});
  const updated = L.streamPatch(first.next, privateFrame({ 1: { ...p, englishText: 'An edited copy' } }));
  assert.deepEqual(updated.payload.publicDisplays, {}); assert.equal(updated.payload.privateDisplays[1].englishText, 'An edited copy');
  const removed = L.streamPatch(updated.next, privateFrame({})); assert.deepEqual(removed.payload.privateDisplaysRemoved, ['1']);
  for (const next of [privateFrame({}, 'god'), privateFrame({}, 'player:1', 'epoch-B'), { ...privateFrame({}), ownerProfileId: 'owner-B' }]) {
    assert.equal(L.streamPatch(updated.next, next).payload.privateDisplaysMode, 'replace');
  }
  const replacement = L.streamPatch(null, privateFrame({})).payload; assert.equal(replacement.privateDisplaysError, null);
});

test('private client merges are immutable, isolated by scope and fail closed on poisoned full or delta maps', () => {
  const privateFrame = copies => ({ ...frame({}), privateDisplayScope: 'player:1', privateDisplays: copies });
  const old = privateFrame({ 1: { viewerScope: 'player:1', englishText: 'Private source' }, 2: { viewerScope: 'player:1', englishText: 'Neighbor' } });
  const delta = { ...privateFrame({ 1: { viewerScope: 'player:1', englishText: 'Edited' } }), privateDisplaysMode: 'merge', privateDisplaysRemoved: ['2'] };
  const merged = UI.mergeGameDisplays(old, delta); assert.equal(merged.privateDisplays[1].englishText, 'Edited'); assert.equal(merged.privateDisplays[2], undefined); assert.equal(old.privateDisplays[1].englishText, 'Private source'); assert.ok(old.privateDisplays[2]);
  const idle = UI.mergeGameDisplays(merged, { ...delta, privateDisplays: {}, privateDisplaysRemoved: [] }); assert.equal(idle.privateDisplays, merged.privateDisplays);
  for (const prior of [null, { ...old, privateDisplayScope: 'god' }, { ...old, observation: { epoch: 'other' } }, { ...old, ownerProfileId: 'other' }]) assert.throws(() => UI.mergeGameDisplays(prior, delta), /PRIVATE_DISPLAY_BASE_MISSING/);
  for (const bad of [{ privateDisplays: { 1: { viewerScope: 'god' } } }, { privateDisplayScope: 'player:129' }, { privateDisplaysRemoved: null }, { privateDisplays: JSON.parse('{"__proto__":{"viewerScope":"player:1"}}') }]) assert.throws(() => UI.mergeGameDisplays(old, { ...delta, ...bad }), /PRIVATE_DISPLAY_FRAME_INVALID/);
  assert.throws(() => UI.mergeGameDisplays(old, privateFrame({ 1: { viewerScope: 'god' } })), /PRIVATE_DISPLAY_FRAME_INVALID/);
  assert.throws(() => UI.mergeGameDisplays(old, privateFrame({ '-1': { viewerScope: 'player:1' } })), /PRIVATE_DISPLAY_FRAME_INVALID/);
});
