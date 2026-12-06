'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Sync = require('../../../web/shared/view-sync'), Draft = require('../../../web/shared/draft-store');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const frame = (epoch, revision = 1, fullHistory = false, extra = {}) => ({ gameId: 'A', observation: { epoch, revision, fullHistory }, events: [], ...extra });
function fixture() {
  const context = { gameId: 'A', playerToken: 'fake', profileId: 'owner', profileEpoch: 1 }, painted = [];
  const sync = Sync.create({ getContext: () => context });
  sync.accept(sync.capture(), 'player', frame('old', 12), () => {});
  return { sync, context, painted, apply: (kind, view) => painted.push([kind, view]) };
}
const recovered = f => ({ load: async (_signal, _current, { full }) => ({ player: frame('new', full ? 2 : 1, full) }), apply: f.apply });

test('a changed runtime epoch requires a second complete authorized read; foreign pushes and old actions cannot replace it', async () => {
  const f = fixture(), oldTicket = f.sync.capture(); let loads = 0, prepares = 0;
  assert.equal(f.sync.accept(oldTicket, 'player', frame('new'), () => assert.fail('Push must not rebase')), false);
  const cfg = recovered(f), load = cfg.load;
  const result = await f.sync.read({ ...cfg, fresh: true, load: (...args) => { loads++; return load(...args); }, onRebase: () => prepares++ });
  assert.equal(result.ok, true); assert.deepEqual(result.rebased, ['player']); assert.equal(loads, 2); assert.equal(prepares, 1);
  assert.equal(f.painted.length, 1); assert.equal(f.painted[0][1].observation.epoch, 'new'); assert.equal(f.sync.needsSync(), false);
  assert.equal(f.sync.accept(oldTicket, 'player', frame('old', 99), () => assert.fail('Retired push')), false);
  await assert.rejects(f.sync.action(oldTicket, () => assert.fail('Old action')), { errorCode: 'ACTION_VIEW_CHANGED' });
  await f.sync.action(f.sync.capture(), async () => {});
});

test('full recovery preserves the in-flight write lock and does not clear an unknown write on a push alone', async () => {
  const f = fixture(), old = f.sync.capture(), d = deferred(), write = f.sync.action(old, () => d.promise);
  f.sync.requireEpochSync(old);
  assert.equal((await f.sync.read(recovered(f))).ok, true);
  await assert.rejects(f.sync.action(f.sync.capture(), () => assert.fail('Duplicate')), { errorCode: 'ACTION_BUSY' });
  d.reject(Object.assign(Error('unknown'), { status: 0 })); await assert.rejects(write);
  assert.equal(f.sync.needsSync(), true);
  f.sync.accept(f.sync.capture(), 'player', frame('new', 3), () => {});
  assert.equal(f.sync.needsSync(), true);
  assert.equal((await f.sync.read({ load: async () => ({ player: frame('new', 4) }), apply: f.apply })).ok, true);
  assert.equal(f.sync.needsSync(), false);
});

test('partial/malformed/mixed/unauthorized full recovery never resets the UI or unlocks an uncertain action', async () => {
  for (const full of [null, { player: frame('new') }, { player: frame('new', 2, true, { events: null }) },
    { player: frame('new', 2, true, { gameId: 'other' }) }, { player: frame('new', 2, true, { publicDisplaysMode: 'merge' }) },
    { player: frame('new', 2, true, { privateDisplaysMode: 'merge' }) },
    { player: frame('new', 2, true), god: frame('another', 2, true) }, Error('403')]) {
    const f = fixture(); f.sync.requireSync(f.sync.capture()); let prepares = 0;
    const result = await f.sync.read({ load: async (_s, _c, { full: isFull }) => {
      if (!isFull) return { player: frame('new') }; if (full instanceof Error) throw full; return full;
    }, apply: f.apply, onRebase: () => prepares++ });
    assert.equal(result.ok, false); assert.equal(prepares, 0); assert.equal(f.painted.length, 0); assert.equal(f.sync.needsSync(), true);
  }
});

test('late full reads after a newer push, another profile or a replacement read cannot rebase', async () => {
  for (const change of ['push', 'profile', 'read']) {
    const f = fixture(), d = deferred(); let prepared = 0;
    const result = f.sync.read({ load: async (_s, _c, { full }) => full ? d.promise : { player: frame('new') }, apply: f.apply, onRebase: () => prepared++ });
    await tick();
    if (change === 'push') f.sync.accept(f.sync.capture(), 'player', frame('old', 13), () => {});
    if (change === 'profile') { f.context.profileEpoch++; f.sync.capture(); }
    if (change === 'read') await f.sync.read({ fresh: true, load: async () => ({ player: frame('old', 14) }), apply: f.apply });
    d.resolve({ player: frame('new', 2, true) });
    assert.equal((await result).ok, false); assert.equal(prepared, 0);
  }
});

test('a full-read rendering failure rolls ordering back and still permits a later verified recovery', async () => {
  const f = fixture(); f.sync.accept(f.sync.capture(), 'god', frame('old', 13), () => {});
  const cfg = { load: async (_s, _c, { full }) => ({ player: frame('new', full ? 2 : 1, full), god: frame('new', full ? 3 : 2, full) }) };
  assert.equal((await f.sync.read({ ...cfg, apply: kind => { if (kind === 'god') throw Error('broken renderer'); } })).ok, false);
  assert.equal(f.sync.needsSync(), true);
  const result = await f.sync.read({ ...cfg, apply: f.apply }); assert.equal(result.ok, true); assert.deepEqual(result.rebased, ['player', 'god']);
});

test('a new epoch cannot change the owner of either authorized channel', async () => {
  for (const changed of ['player', 'god']) {
    const f = fixture();
    for (const kind of ['player', 'god']) f.sync.accept(f.sync.capture(), kind, frame('old', 14, false, { ownerProfileId: 'owner' }), () => {});
    let prepared = false;
    const result = await f.sync.read({ load: async (_s, _c, { full }) => full
      ? Object.fromEntries(['player', 'god'].map(kind => [kind, frame('new', 2, true, { ownerProfileId: kind === changed ? 'other' : 'owner' })]))
      : { player: frame('new', 1, false, { ownerProfileId: 'owner' }) },
    apply: f.apply, onRebase: () => { prepared = true; } });
    assert.equal(result.ok, false); assert.equal(result.error.errorCode, 'VIEW_REBASE_INVALID');
    assert.equal(prepared, false); assert.equal(f.painted.length, 0); assert.equal(f.sync.needsSync(), true);
  }
});

test('recovered inputs are scoped, whitelist-only, append-only, bounded and explicit to delete', () => {
  const values = new Map(), s = { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  const at = { ownerProfileId: 'owner', gameId: 'A', seat: 1, token: 'must-not-save' };
  assert.equal(Draft.writeRecoveredInput(s, at, 'First input'), true);
  assert.equal(Draft.writeRecoveredInput(s, at, 'Second input'), true);
  assert.equal(Draft.writeRecoveredInput(s, at, 'First input'), true);
  assert.deepEqual(Draft.readRecoveredInput(s, at).entries.map(x => x.text), ['First input', 'Second input']);
  assert.doesNotMatch([...s.values.values()].join(''), /token|must-not-save/);
  for (const different of [{ ...at, seat: 2 }, { ...at, gameId: 'B' }, { ...at, ownerProfileId: 'other' }]) assert.equal(Draft.readRecoveredInput(s, different), null);
  for (let i = 0; i < 8; i++) assert.equal(Draft.writeRecoveredInput(s, at, `More ${i}`), true);
  assert.equal(Draft.writeRecoveredInput(s, at, 'Eleventh input'), false); assert.equal(Draft.readRecoveredInput(s, at).entries.length, 10);
  assert.equal(Draft.clearRecoveredInput(s, at), true); assert.equal(Draft.readRecoveredInput(s, at), null);
  s.setItem(Draft.recoveredInputKey(at), '{broken'); assert.equal(Draft.writeRecoveredInput(s, at, 'Do not erase damage'), false);
  assert.equal(s.getItem(Draft.recoveredInputKey(at)), '{broken');
});

test('shared backup preservation retains multiple memory-only inputs and refuses to delete input when capacity is exhausted', () => {
  const f = mobileNotes({ locale: 'en-US' }), s = f.scope;
  s.state.view.me = { seat: 1 }; s.state.profileId = 'owner-A';
  const broken = { getItem: () => null, setItem() { throw Error('quota'); } };
  s.WWPublicHistoryUI.preserveRecoveredInput(s.state, broken, 'One'); s.WWPublicHistoryUI.preserveRecoveredInput(s.state, broken, 'Two');
  assert.deepEqual([...s.state.recoveredInput.entries], ['One', 'Two']); assert.equal(s.state.recoveredInput.storageFailed, true);
  assert.throws(() => s.WWPublicHistoryUI.preserveRecoveredInput(s.state, broken, 'X'.repeat(50001)), { errorCode: 'VIEW_INPUT_BACKUP_FULL' });
  assert.deepEqual([...s.state.recoveredInput.entries], ['One', 'Two']);
});

const implementation = (source, name) => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error('Missing actual ' + name); })();
for (const file of ['web/app.js', 'web/m/m.js']) {
  test(`${file}: actual full recovery preserves matching text, clears targets, drops old timeline and freezes fresh action credentials`, async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8'), mobile = file.includes('/m/');
    const f = mobileNotes({ locale: 'en-US' }), s = f.scope, input = { value: 'Unsent speech', focus() {}, dispatchEvent() {} };
    const pending = { task: 'speech', pendingId: 'same' }, old = frame('old', 12, false, { ownerProfileId: 'owner-A', me: { seat: 1 }, pending });
    Object.assign(s.state, { game: { gameId: 'A', playerToken: 'fake', ownerProfileId: 'owner-A' }, view: old, playerView: old, godView: { ...old }, playerAfter: 19, godAfter: 20 });
    s.document.activeElement = input; s.actionState = { target: 3 }; s.captureDraft = () => ({ text: input.value, target: 3 });
    s.$ = sel => sel.includes('textarea') ? input : {};
    const phases = []; s.getAudioUI = () => ({ leave: () => phases.push('leave'), ingest: () => phases.push('prime') });
    s.clearNightWait = s.clearNightWaitM = s.updateActionbar = () => {}; s.showRecoveredInput = () => {};
    s.WWPublicHistoryUI.timelineAnchor = () => ({ seq: '8' }); s.WWPublicHistoryUI.restoreTimelineAnchor = () => phases.push('anchor');
    s.Event = class {};
    const sync = Sync.create({ getContext: () => ({ gameId: 'A', playerToken: 'fake' }) }); sync.accept(sync.capture(), 'player', old, () => {});
    s.getGameViewSync = () => sync;
    for (const name of ['prepareGameRebase', 'finishGameRebase', 'freezePending', 'actionPanelCurrent']) vm.runInContext(implementation(source, name), s);
    const credential = s.freezePending(old, pending); s.prepareGameRebase(); assert.equal(s.state.playerAfter, 0); assert.equal(s.actionState.target, null);
    if (!mobile) assert.equal(s.state.godView, null);
    assert.equal(s.state.recoveredInput.text, 'Unsent speech'); input.value = '';
    const next = frame('new', 2, true, { ...old, observation: { epoch: 'new', revision: 2, fullHistory: true } });
    s.state.view = next; s.state.playerView = next;
    const freshCredential = s.freezePending(next, pending); assert.equal(freshCredential.viewTicket.viewEpoch, 'new'); assert.equal(s.actionPanelCurrent(credential), false);
    s.finishGameRebase(); assert.equal(input.value, 'Unsent speech'); assert.equal(s.state.timelineRecovery, null); assert.deepEqual(phases, ['leave', 'anchor', 'prime']);
    for (const [text, newPending] of [['Old turn draft', { ...pending, pendingId: 'different' }], ['中文原输入', pending]]) {
      s.state.view = old; s.state.playerView = old; input.value = text; s.prepareGameRebase(); input.value = '';
      s.state.view = { ...next, pending: newPending }; s.state.playerView = s.state.view; s.finishGameRebase(); assert.equal(input.value, '', 'Do not insert text into another turn or Chinese into English browsing');
    }
  });

  test(`${file}: a retired night presentation loop cannot consume or alter the new timeline after its delay`, async () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8'), mobile = file.includes('/m/');
    const f = mobileNotes(), s = f.scope, painted = [], waits = [];
    Object.assign(s.state, { nightQueue: [{ data: 'old' }], nightPlaying: false, nightOpen: true, nightBroadcastEpoch: 4 });
    s.clearNightWait = s.clearNightWaitM = s.scrollFlow = s.updateHeader = () => {};
    s.showNightWait = s.showNightWaitM = () => waits.push('wait');
    s.displayGameEvent = s.displayGameEventM = event => { painted.push(event.data); return null; };
    s.pushStream = () => {};
    let resume;
    s.setTimeout = fn => { resume = fn; };
    s.NIGHT_BROADCAST_GAP = s.NIGHT_BROADCAST_GAP_M = 12000;
    const name = mobile ? 'playNightBroadcastM' : 'playNightBroadcast';
    vm.runInContext(implementation(source, name), s);
    const old = s[name](); assert.equal(s.state.nightPlaying, true);
    s.state.nightBroadcastEpoch++; s.state.nightQueue = [{ data: 'new' }]; s.state.nightPlaying = true; s.state.lastNightStep = 'new';
    resume(); await old;
    assert.deepEqual(painted, ['old']); assert.deepEqual(waits, []);
    assert.equal(s.state.nightPlaying, true); assert.equal(s.state.lastNightStep, 'new'); assert.equal(s.state.nightQueue.length, 1);
  });
}
