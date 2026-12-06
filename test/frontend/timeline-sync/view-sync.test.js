'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Sync = require('../../../web/shared/view-sync');
const Connection = require('../../../web/shared/connection-state');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function fixture() {
  const context = { gameId: 'A', playerToken: 'p', profileId: 'owner', profileEpoch: 1 };
  const statuses = [], painted = [];
  const sync = Sync.create({ getContext: () => context, onStatus: state => statuses.push(state.kind) });
  const frame = (revision, extra = {}) => ({ gameId: context.gameId, observation: { epoch: 'server-A', revision }, ...extra });
  return { context, sync, statuses, painted, frame, apply: (kind, view) => painted.push([kind, view]) };
}

test('periodic reads share one promise and at most one GET until it settles', async () => {
  const f = fixture(), d = deferred(); let loads = 0;
  const cfg = { load: async () => { loads++; return d.promise; }, apply: f.apply };
  const first = f.sync.read(cfg);
  for (let i = 0; i < 30; i++) assert.equal(f.sync.read(cfg), first);
  await tick(); assert.equal(loads, 1); d.resolve({ player: f.frame(1) });
  assert.equal((await first).ok, true); assert.equal(f.painted.length, 1);
  await f.sync.read({ ...cfg, load: async () => { loads++; return { player: f.frame(2) }; } }); assert.equal(loads, 2);
});

test('fresh reads abort old reads, including ones not dispatched yet; old results never paint', async () => {
  const f = fixture(), old = deferred(); let oldSignal, calls = 0;
  const first = f.sync.read({ load: signal => { oldSignal = signal; return old.promise; }, apply: f.apply });
  await tick();
  const second = f.sync.read({ fresh: true, load: async () => ({ player: f.frame(2) }), apply: f.apply });
  assert.equal(oldSignal.aborted, true); assert.equal((await second).ok, true);
  old.resolve({ player: f.frame(1) }); assert.equal((await first).stale, true); assert.equal(f.painted.length, 1);
  const cancelled = f.sync.read({ load: () => { calls++; }, apply: f.apply }); f.sync.cancelReads();
  assert.equal((await cancelled).stale, true); assert.equal(calls, 0);
});

test('SSE wins over older HTTP; newer HTTP wins over SSE without losing channel independence', async () => {
  const f = fixture(), d = deferred(), ticket = f.sync.capture();
  const read = f.sync.read({ load: () => d.promise, apply: f.apply }); await tick();
  assert.equal(f.sync.accept(ticket, 'player', f.frame(3), v => f.apply('player', v)), true);
  d.resolve({ player: f.frame(2), god: f.frame(1) }); assert.equal((await read).ok, true);
  assert.deepEqual(f.painted.map(p => [p[0], p[1].observation.revision]), [['player', 3], ['god', 1]]);
  assert.equal((await f.sync.read({ load: async () => ({ player: f.frame(4) }), apply: f.apply })).ok, true);
  assert.equal(f.sync.accept(ticket, 'player', f.frame(3), () => assert.fail('old SSE')), false);
});

test('legacy servers cannot let an older HTTP read overwrite a push; malformed/different match/epoch are rejected', async () => {
  const f = fixture(), d = deferred(), ticket = f.sync.capture();
  const read = f.sync.read({ load: () => d.promise, apply: f.apply }); await tick();
  f.sync.accept(ticket, 'player', { gameId: 'A', phase: 'new' }, v => f.apply('player', v));
  d.resolve({ player: { gameId: 'A', phase: 'old' } }); assert.equal((await read).ok, true);
  assert.equal(f.painted[0][1].phase, 'new'); assert.equal(f.painted.length, 1);
  f.sync.accept(ticket, 'player', f.frame(1), v => f.apply('player', v));
  for (const frame of [{ gameId: 'B' }, f.frame(1), f.frame(2, { observation: { epoch: 'other', revision: 2 } }),
    f.frame(2, { observation: { epoch: 'server-A', revision: NaN } }), { gameId: 'A' }]) {
    assert.equal(f.sync.accept(ticket, 'player', frame, () => assert.fail('invalid frame')), false);
  }
});

test('context A → B → A, token changes, and explicit game entry invalidate old callbacks/actions', async () => {
  for (const mutate of [f => { f.context.profileEpoch += 2; }, f => { f.context.playerToken = 'new'; }, f => f.sync.invalidate()]) {
    const f = fixture(), ticket = f.sync.capture(), d = deferred();
    const read = f.sync.read({ load: () => d.promise, apply: f.apply }); await tick(); mutate(f); f.sync.capture();
    d.resolve({ player: f.frame(1) }); assert.equal((await read).stale, true);
    assert.equal(f.sync.accept(ticket, 'player', f.frame(2), () => assert.fail('stale')), false);
    await assert.rejects(f.sync.action(ticket, () => assert.fail('must not POST')), { errorCode: 'ACTION_CONTEXT_CHANGED' });
  }
});

test('reconnecting cancels reads/streams but keeps action lock, credentials and uncertainty', async () => {
  const f = fixture(), ticket = f.sync.capture(), streamTicket = f.sync.captureRead(), d = deferred();
  const write = f.sync.action(ticket, () => d.promise); f.sync.cancelReads();
  assert.equal(f.sync.current(ticket), true); assert.equal(f.sync.currentRead(streamTicket), false);
  await assert.rejects(f.sync.action(ticket, () => assert.fail('duplicate POST')), { errorCode: 'ACTION_BUSY' });
  d.reject(Object.assign(Error('offline'), { status: 0 })); await assert.rejects(write); f.sync.cancelReads();
  assert.equal(f.sync.needsSync(), true);
  await assert.rejects(f.sync.action(ticket, () => assert.fail('unknown POST')), { errorCode: 'ACTION_SYNC_REQUIRED' });
});

test('unknown/409/5xx actions block resubmission until an actual valid read; pushes alone cannot confirm', async () => {
  for (const status of [0, 409, 500]) {
    const f = fixture(), ticket = f.sync.capture(); let posts = 0;
    await assert.rejects(f.sync.action(ticket, () => { posts++; throw Object.assign(Error('unknown'), { status }); }));
    const d = deferred(), read = f.sync.read({ fresh: true, load: () => d.promise, apply: f.apply }); await tick();
    f.sync.accept(ticket, 'player', f.frame(2), v => f.apply('player', v)); assert.equal(f.sync.needsSync(), true);
    d.reject(Error('offline')); assert.equal((await read).ok, false);
    await assert.rejects(f.sync.action(ticket, () => posts++), { errorCode: 'ACTION_SYNC_REQUIRED' }); assert.equal(posts, 1);
    assert.equal((await f.sync.read({ load: async () => ({ player: f.frame(3) }), apply: f.apply })).ok, true);
    await f.sync.action(ticket, async () => { posts++; }); assert.equal(posts, 2);
  }
});

test('an ordered HTTP snapshot older than a newer push still confirms the current task after unknown POST', async () => {
  const f = fixture(), ticket = f.sync.capture(), d = deferred(); f.sync.requireSync(ticket);
  const read = f.sync.read({ fresh: true, load: () => d.promise, apply: f.apply }); await tick();
  f.sync.accept(ticket, 'player', f.frame(3), v => f.apply('player', v));
  d.resolve({ player: f.frame(2) }); assert.equal((await read).ok, true); assert.equal(f.sync.needsSync(), false);
  assert.equal(f.painted.length, 1); assert.equal(f.painted[0][1].observation.revision, 3);
});

test('a pre-submit read completing after the uncertain write cannot clear the action barrier', async () => {
  const f = fixture(), d = deferred();
  const old = f.sync.read({ load: () => d.promise, apply: f.apply }); await tick();
  f.sync.requireSync(f.sync.capture()); d.resolve({ player: f.frame(1) });
  assert.equal((await old).stale, true); assert.equal(f.painted.length, 0); assert.equal(f.sync.needsSync(), true);
});

test('ordinary read failure does not misreport ready; renderer errors never count as successful synchronization', async () => {
  const f = fixture();
  assert.equal((await f.sync.read({ load: () => Promise.reject(Error('offline')), apply: f.apply })).ok, false);
  assert.equal(f.sync.needsSync(), true); assert.equal(f.statuses.at(-1), 'failed');
  assert.equal((await f.sync.read({ load: async () => ({ player: f.frame(1) }), apply: () => { throw Error('render broke'); } })).ok, false);
  assert.equal(f.sync.needsSync(), true);
  assert.equal((await f.sync.read({ load: async () => ({ player: f.frame(1) }), apply: f.apply })).ok, true);
  assert.equal(f.painted.length, 1);
});

test('an old action finishing after game change cannot release a newer action lock', async () => {
  const f = fixture(), old = deferred(), next = deferred();
  const p = f.sync.action(f.sync.capture(), () => old.promise); f.context.gameId = 'B';
  const q = f.sync.action(f.sync.capture(), () => next.promise); old.resolve({}); await p;
  await assert.rejects(f.sync.action(f.sync.capture(), () => assert.fail('duplicate')), { errorCode: 'ACTION_BUSY' });
  next.resolve({}); await q;
});

test('closed EventSources and old connection tickets ignore all queued frame/ping/end/error callbacks', () => {
  class ES { constructor() { this.listeners = {}; this.readyState = 2; } addEventListener(k, fn) { this.listeners[k] = fn; } close() {} }
  for (const close of [true, false]) {
    const f = fixture(), ticket = f.sync.captureRead(); let calls = 0;
    const stream = Connection.openStream({ EventSource: ES, isCurrent: () => f.sync.currentRead(ticket),
      kind: 'player', url: 'fixture', onFrame: () => calls++, onActivity: () => calls++, onEnd: () => calls++, onError: () => calls++ });
    if (close) Connection.stopStreams({ stream }, ['stream']); else f.sync.cancelReads();
    for (const kind of ['view', 'ping', 'end', 'error']) stream.es.listeners[kind]({ data: '{"gameId":"A"}' });
    assert.equal(calls, 0);
  }
});

test('a parseable but render-invalid SSE frame closes the stream and invokes the fallback, without an uncaught error', () => {
  class ES { constructor() { this.listeners = {}; } addEventListener(k, fn) { this.listeners[k] = fn; } close() {} }
  const state = {}; let failures = 0;
  state.stream = Connection.openStream({ EventSource: ES, kind: 'player', url: 'fixture', onActivity() {},
    onFrame: () => { throw Error('missing events'); }, onError: () => { failures++; Connection.stopStreams(state, ['stream']); }, onEnd() {} });
  const old = state.stream;
  assert.doesNotThrow(() => old.es.listeners.view({ data: '{"gameId":"A"}' }));
  assert.equal(failures, 1); assert.equal(state.stream, null); assert.equal(old.closed, true);
  old.es.listeners.view({ data: '{"gameId":"A"}' }); assert.equal(failures, 1);
});

const implementation = (source, name) => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error('Missing actual ' + name); })();
function actual(file) {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8'), mobile = file.includes('/m/');
  const calls = [], hints = [], statuses = [], ta = { value: 'kept input' };
  const controls = { innerHTML: 'existing controls', dataset: { task: 'old' }, querySelector: () => null };
  const state = { profileId: 'owner', game: { gameId: 'A', playerToken: 'p', godToken: 'g' }, playerAfter: 0, godAfter: 0,
    view: { pending: { task: 'speech', pendingId: 'one' } }, submitting: false, godMode: false };
  const guard = require('../../../web/shared/request-guard').createRequestGuard({ profileId: 'owner' });
  const scope = { state, AbortController, navigator: { onLine: true }, actionState: { target: 2 },
    WWViewSync: Sync, WWConnectionState: Connection, getRequestGuard: () => guard,
    paintGameSync: value => statuses.push(value.kind),
    $: () => controls, document: { querySelector: () => ta },
    hint: value => hints.push(value), setHint: value => hints.push(value),
    I18N: { t: key => key, errorMessage: e => e.errorCode || 'network-error' },
    applyView: (player, god) => { calls.push(['paint', player, god]); if (player) state.view = player; },
    api: async (method, url, body, options) => { calls.push([method, url, body, options]); return scope.request(method, url, body, options); },
    request: () => new Promise(() => {}), relocalizeActionbarM() {},
  }; scope.window = scope; vm.createContext(scope); vm.runInContext('let gameViewSync = null;', scope);
  for (const name of ['getGameViewSync', 'poll', 'freezePending', 'submitHumanAction', 'submitAuxiliaryAction', 'actionPanelCurrent',
    'captureDraft', 'restoreDraft', 'afterActionFailure', 'submitSimple', 'wolfTalkAction']) vm.runInContext(implementation(source, name), scope);
  const submit = (payload, pend) => mobile ? scope.submitSimple(payload, pend) : scope.submitSimple(payload, null, pend);
  return { scope, state, guard, calls, hints, statuses, ta, controls, mobile, submit,
    pend: () => scope.freezePending(state.view, state.view.pending) };
}

for (const file of ['web/app.js', 'web/m/m.js']) {
  test(`${file}: actual poll asks after=0 on epoch change, verifies before resetting, and starts fresh streams only once`, async () => {
    const f = actual(file), sync = f.scope.getGameViewSync(); let prepared = 0, finished = 0, restarted = 0;
    f.state.playerAfter = 9; f.state.godAfter = 11; f.state.godMode = !f.mobile;
    const frame = (epoch, revision, fullHistory) => ({ gameId: 'A', observation: { epoch, revision, fullHistory }, events: [] });
    sync.accept(sync.capture(), 'player', frame('old', 12, false), () => {});
    if (!f.mobile) sync.accept(sync.capture(), 'god', frame('old', 13, false), () => {});
    f.scope.request = async (_method, url) => frame('new', 1 + f.calls.length, new URL(url, 'http://qa.invalid').searchParams.get('after') === '0');
    f.scope.prepareGameRebase = () => { prepared++; f.state.playerAfter = f.state.godAfter = 0; };
    f.scope.finishGameRebase = () => finished++; f.scope.startPolling = () => restarted++;
    const result = await f.scope.poll({ fresh: true }); await tick();
    assert.equal(result.ok, true); assert.equal(prepared, 1); assert.equal(finished, 1); assert.equal(restarted, 1);
    assert.deepEqual(f.calls.filter(c => c[0] === 'GET').map(c => new URL(c[1], 'http://qa.invalid').searchParams.get('after')), f.mobile ? ['9', '0'] : ['9', '11', '0', '0']);
  });
  test(`${file}: actual poll shares a single-flight GET, forwards abort and never paints a replaced match`, async () => {
    const f = actual(file), d = deferred(); f.scope.request = () => d.promise;
    const a = f.scope.poll(); assert.equal(f.scope.poll(), a); await tick(); assert.equal(f.calls.length, 1);
    const signal = f.calls[0][3].signal; assert.equal(signal.aborted, false);
    f.state.game = { gameId: 'B', playerToken: 'new' }; f.scope.getGameViewSync().capture(); assert.equal(signal.aborted, true);
    d.resolve({ gameId: 'A' }); assert.equal((await a).stale, true); assert.equal(f.calls.length, 1);
  });
  test(`${file}: unknown POST + failed refresh preserves input and cannot silently POST again`, async () => {
    const f = actual(file), pend = f.pend(); f.scope.request = async () => { throw Object.assign(Error('offline'), { status: 0 }); };
    await f.submit({ text: 'kept input' }, pend);
    assert.equal(f.ta.value, 'kept input'); assert.equal(f.controls.innerHTML, 'existing controls');
    assert.match(f.hints.at(-1), /game.actionUnverified/); assert.doesNotMatch(f.hints.at(-1), /game.actionUnknown/);
    assert.deepEqual(f.calls.map(c => c[0]), ['POST', 'GET']); await f.submit({ text: 'kept input' }, pend);
    assert.equal(f.calls.length, 2); assert.match(f.hints.at(-1), /ACTION_SYNC_REQUIRED/);
    f.scope.request = async () => ({ gameId: 'A', observation: { epoch: 'A', revision: 2 }, pending: pend });
    assert.equal((await f.scope.poll({ fresh: true })).ok, true);
  });
  test(`${file}: same task name with a different pendingId never restores old draft or clears new controls`, async () => {
    const f = actual(file), pend = f.pend(), d = deferred(); f.scope.request = () => d.promise;
    const submitted = f.submit({}, pend); await tick();
    f.state.view.pending = { task: 'speech', pendingId: 'two' }; f.controls.innerHTML = 'new task';
    d.resolve({}); await submitted; assert.equal(f.controls.innerHTML, 'new task');
    assert.equal(f.scope.actionPanelCurrent(pend), false);
    let restored = 0; f.scope.restoreDraft = () => restored++;
    f.scope.request = async () => ({ gameId: 'A', observation: { epoch: 'A', revision: 3 }, pending: { task: 'speech', pendingId: 'two' } });
    await f.scope.afterActionFailure(Object.assign(Error('conflict'), { status: 409 }), pend); assert.equal(restored, 0);
  });
  test(`${file}: late auxiliary result does not clear newer text or update another profile`, async () => {
    const f = actual(file), pend = f.pend(), d = deferred(); f.scope.request = () => d.promise;
    const submitted = f.scope.wolfTalkAction('say', 'kept input', f.ta, pend); await tick();
    f.ta.value = 'new text'; d.resolve({}); await submitted; assert.equal(f.ta.value, 'new text');
    f.guard.setCurrent('other'); f.state.profileId = 'other';
    await f.scope.wolfTalkAction('say', 'new text', f.ta, pend); assert.equal(f.calls.length, 1);
  });
  test(`${file}: paused action styling and accessibility state recover without enabling an invalid input`, async () => {
    const f = actual(file), attrs = {}; const button = { disabled: false, setAttribute: (key, value) => { attrs[key] = value; } };
    f.controls.querySelectorAll = () => [button];
    const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8'); vm.runInContext(implementation(source, 'paintActionSync'), f.scope);
    const sync = f.scope.getGameViewSync(); sync.requireSync(sync.capture()); f.scope.paintActionSync();
    assert.equal(f.controls.dataset.syncBlocked, 'true'); assert.equal(attrs['aria-disabled'], 'true');
    f.scope.request = async () => ({ gameId: 'A', observation: { epoch: 'A', revision: 1 } }); await f.scope.poll(); f.scope.paintActionSync();
    assert.equal(f.controls.dataset.syncBlocked, 'false'); assert.equal(attrs['aria-disabled'], 'false');
    button.disabled = true; f.scope.paintActionSync(); assert.equal(attrs['aria-disabled'], 'true');
  });
}

test('desktop god read is frozen to the initial mode and never starts a second channel after a context switch', async () => {
  const f = actual('web/app.js'), d = deferred(); f.state.godMode = true; f.scope.request = () => d.promise;
  const read = f.scope.poll(); await tick(); f.state.godMode = false;
  d.resolve({ gameId: 'A', observation: { epoch: 'A', revision: 1 } });
  assert.equal((await read).stale, true); assert.equal(f.calls.length, 1);
});

test('desktop god toggle recreates both streams but keeps human input and the in-flight action lock', async () => {
  const f = actual('web/app.js'), sync = f.scope.getGameViewSync(), pend = f.pend(), d = deferred();
  const before = sync.captureRead(); const write = sync.action(pend.viewTicket, () => d.promise); let stopped = 0, started = 0;
  f.state.stream = { es: {} }; f.controls.classList = { toggle() {} };
  f.scope.stopStream = () => { stopped++; f.state.stream = null; };
  f.scope.startStream = () => { started++; f.state.stream = { ticket: sync.captureRead() }; return true; };
  f.scope.startLogPolling = () => {}; f.scope.stopLogPolling = () => {}; f.scope.poll = () => {};
  const toolStates = []; f.scope.setGodToolsOpen = open => { toolStates.push(open); };
  vm.runInContext(implementation(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8'), 'toggleGod'), f.scope);
  f.scope.toggleGod(); assert.equal(stopped, 1); assert.equal(started, 1);
  assert.deepEqual(toolStates, [true]);
  assert.equal(sync.currentRead(before), false); assert.equal(sync.currentRead(f.state.stream.ticket), true);
  assert.equal(sync.current(pend.viewTicket), true); assert.equal(f.ta.value, 'kept input');
  await assert.rejects(sync.action(pend.viewTicket, () => assert.fail('duplicate')), { errorCode: 'ACTION_BUSY' });
  d.resolve({}); await write;
});
