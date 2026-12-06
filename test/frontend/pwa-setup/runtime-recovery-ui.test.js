'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const Session = require('../../../web/shared/session-model');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(r => setImmediate(r));
const sourceOf = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8');
const impl = (source, name) => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0] || (() => { throw Error(name); })();
test('mobile stream failures use bound bilingual warnings and retain their warning glyph in both languages', () => {
  const locale = require('../../../web/shared/game-locale'), source = sourceOf('web/m/m.js');
  for (const key of ['game.streamInterrupted', 'game.streamSilent']) {
    assert.match(locale.dictionary('en-US')[key], /^⚠ /); assert.doesNotMatch(locale.dictionary('en-US')[key], /\p{Script=Han}/u);
    assert.match(locale.dictionary('zh-CN')[key], /^⚠ /); assert.equal(source.includes(`appendSys(() => I18N.t('${key}'))`), true);
  }
});

test('runtime recovery inspection is read-only and offers only a stopped saved match or rotated live session', async () => {
  const handle = { gameId: 'A', playerToken: 'old', ownerProfileId: 'wrong' }, calls = [];
  const base = { gameId: 'A', started: true, resumable: true, inMemory: false, ownerProfileId: 'owner', contentLocale: 'en-US', me: { seat: 1 } };
  for (const [extra, kind] of [[{}, 'disk'], [{ inMemory: true, tokenValid: false }, 'permission'], [{ inMemory: true, tokenValid: true }, null], [{ finished: true }, null], [{ started: false }, null], [{ resumable: false }, null], [{ gameId: 'foreign' }, null]]) {
    const found = await Session.inspectRecovery(async (method, url) => { calls.push(method); assert.match(url, /\/session\?token=old$/); return { ...base, ...extra }; }, handle);
    assert.equal(found?.kind || null, kind);
    if (found) { assert.equal(found.handle.ownerProfileId, 'owner'); assert.equal(found.handle.mySeat, 1); assert.equal(found.handle.contentLocale, 'en-US'); }
  }
  assert.equal(calls.every(method => method === 'GET'), true); assert.equal(handle.ownerProfileId, 'wrong');
});
test('guarded recovery stops after every await or rejected owner confirmation without a later paid write', async () => {
  for (const stopAt of ['session', 'tokens', 'resume', 'owner']) {
    let current = true; const calls = [];
    const api = async (method, url) => { calls.push(method + ' ' + url); if (url.includes(stopAt)) current = false;
      if (url.endsWith('/tokens')) return { player: 'new', god: 'newg' };
      if (method === 'POST') return { gameId: 'A', playerToken: 'rotated', godToken: 'rotatedg' };
      return { started: true, tokenValid: false, ownerProfileId: 'owner', inMemory: false }; };
    const task = Session.prepare(api, { gameId: 'A', playerToken: 'old' }, stopAt === 'owner' ? 'foreign' : 'owner', () => { current = false; return true; }, { isCurrent: () => current });
    if (stopAt === 'owner') assert.equal(await task, null);
    else await assert.rejects(task, { errorCode: 'SESSION_CANCELLED' });
    assert.equal(calls.filter(x => x.startsWith('POST')).length, stopAt === 'resume' ? 1 : 0);
  }
});
test('mobile input availability immediately updates the accessible state without waiting for another server frame', () => {
  let blocked = false; const attrs = {}, button = { classList: { toggle() {} }, setAttribute(key, value) { attrs[key] = value; } };
  const s = { getGameViewSync: () => ({ needsSync: () => blocked }) };
  vm.createContext(s); vm.runInContext(impl(sourceOf('web/m/m.js'), 'setKeyEnabled'), s);
  s.setKeyEnabled(button, false); assert.equal(button.disabled, true); assert.equal(attrs['aria-disabled'], 'true');
  s.setKeyEnabled(button, true); assert.equal(button.disabled, false); assert.equal(attrs['aria-disabled'], 'false');
  blocked = true; s.setKeyEnabled(button, true); assert.equal(attrs['aria-disabled'], 'true');
  blocked = false; s.setKeyEnabled(button, false); assert.equal(attrs['aria-disabled'], 'true');
});

function fixture(file) {
  const mobile = file.includes('/m/'), events = [], handle = { gameId: 'A', playerToken: 'old', godToken: 'oldg', ownerProfileId: 'owner', mySeat: 1 };
  let checking = true, valid = true;
  const s = { state: { game: handle, profileId: 'owner', runtimeRecovery: { handle, kind: 'disk' } },
    window: {}, I18N: { t: key => key, errorMessage: e => e.message }, confirm: () => true,
    sessionStorage: {}, localStorage: {}, captureDraft: () => ({ text: 'Original draft', target: 3 }),
    getGameViewSync: () => ({ capture: () => ({}), current: () => valid, needsSync: () => checking, invalidate: () => events.push('invalidate') }),
    paintRuntimeRecovery: () => events.push('paint'), stopPolling: () => events.push('stop'), startPolling: () => events.push('start'),
    prepareGameRebase: () => { events.push('rebase'); s.state.timelineRecovery = { draft: 'Original draft' }; },
    finishGameRebase: () => { events.push('finish'); s.state.timelineRecovery = null; },
    hint: text => events.push('hint:' + text), flash: text => events.push('flash:' + text), alert: text => events.push('alert:' + text),
    confirmForeignOwner: async () => true, confirmForeignOwnerM: async () => true,
    api: async () => { throw Error('unconfigured'); },
    poll: async options => { assert.deepEqual({ ...options }, { fresh: true, recovery: true }); events.push('read'); s.state.game = { ...s.state.game }; return { ok: true }; },
  };
  s.window.WWPublicHistoryUI = { preserveRecoveredInput(_state, _storage, text) { events.push('backup:' + text); } };
  s.window.WWGameDraft = { writeHandle(_storage, key, h) { assert.equal(key, mobile ? 'mww_current' : 'ww_current'); assert.equal(h.playerToken, 'new'); events.push('write'); } };
  s.window.SessionModel = Session;
  vm.createContext(s); vm.runInContext(['inspectRuntimeRecovery', 'resumeRuntimeGame'].map(name => impl(sourceOf(file), name)).join('\n'), s);
  return { s, events, handle, retire: () => { valid = false; }, synced: () => { checking = false; } };
}
for (const file of ['web/app.js', 'web/m/m.js']) {
  test(`${file}: the recovery button's visible and accessible labels follow disk, permission and busy states`, () => {
    const button = {}, paragraph = {}, bar = { dataset: {}, querySelector: selector => selector === 'p' ? paragraph : button };
    const bindings = [], s = { state: { game: { gameId: 'A' }, runtimeRecovery: { handle: { gameId: 'A' }, kind: 'disk' } },
      $: () => bar, I18N: { bind(node, key, _vars, attr) { bindings.push({ node, key, attr }); } } };
    vm.createContext(s); vm.runInContext(impl(sourceOf(file), 'paintRuntimeRecovery'), s);
    for (const [kind, busy, key] of [['disk', false, 'game.restoreFromSave'], ['permission', false, 'game.refreshSession'], ['permission', true, 'game.resuming']]) {
      bindings.length = 0; s.state.runtimeRecovery.kind = kind; s.state.runtimeRecovering = busy;
      s.paintRuntimeRecovery();
      assert.equal(bindings.find(x => x.node === button && !x.attr)?.key, key);
      assert.equal(bindings.find(x => x.node === button && x.attr === 'aria-label')?.key, key);
      assert.equal(button.disabled, busy); assert.equal(button.hidden, false);
    }
    s.state.runtimeRecovery = null; s.paintRuntimeRecovery(); assert.equal(button.hidden, true);
  });
  test(`${file}: inspection is single-flight, cannot adopt a late candidate, and never resumes automatically`, async () => {
    const f = fixture(file), d = deferred(); let calls = 0;
    f.s.api = async () => { calls++; return d.promise; }; f.s.state.runtimeRecovery = null;
    const first = f.s.inspectRuntimeRecovery(); await f.s.inspectRuntimeRecovery(); assert.equal(calls, 1);
    f.retire(); d.resolve({ gameId: 'A', started: true, resumable: true, ownerProfileId: 'owner' }); await first;
    assert.equal(f.s.state.runtimeRecovery, null); assert.equal(f.events.length, 0); assert.equal(f.s.state.runtimeRecoveryCheck, null);
  });
  test(`${file}: explicit cancellation leaves the handle and draft untouched with no resume request`, async () => {
    const f = fixture(file); f.s.confirm = () => false; f.s.api = () => assert.fail('No requests');
    await f.s.resumeRuntimeGame(); assert.equal(f.s.state.game, f.handle); assert.equal(f.s.state.runtimeRecovering, false);
    assert.equal(f.events.includes('write'), false); assert.equal(f.events.some(x => x.startsWith('backup:')), false);
  });
  test(`${file}: double clicks submit once, backup precedes resume, a normalized handle still finishes and no text is auto-sent`, async () => {
    const f = fixture(file), d = deferred(); let writes = 0;
    f.s.api = async method => { if (method === 'POST') { writes++; assert.equal(f.events.includes('backup:Original draft'), true); return d.promise; }
      return { started: true, ownerProfileId: 'owner', inMemory: false, contentLocale: 'en-US', me: { seat: 1 } }; };
    const first = f.s.resumeRuntimeGame(); await tick(); await f.s.resumeRuntimeGame(); assert.equal(writes, 1);
    d.resolve({ gameId: 'A', playerToken: 'new', godToken: 'newg' }); await first;
    assert.equal(f.s.state.game.playerToken, 'new'); assert.equal(f.s.state.game.ownerProfileId, 'owner');
    assert.equal(f.events.includes('finish'), true, 'Rendering normalizes the handle; object identity must not cancel recovery');
    assert.equal(f.events.includes('start'), true); assert.equal(f.s.state.timelineRecovery, null);
    assert.equal(f.s.state.runtimeRecovering, false); assert.equal(writes, 1);
  });
  test(`${file}: changing profile before the response prevents adoption and leaves the original backup`, async () => {
    const f = fixture(file), d = deferred(); let writes = 0;
    f.s.api = async method => method === 'POST' ? (writes++, d.promise) : { started: true, ownerProfileId: 'owner', inMemory: false };
    const first = f.s.resumeRuntimeGame(); await tick(); f.s.state.profileId = 'other';
    d.resolve({ gameId: 'A', playerToken: 'new', godToken: 'newg' }); await first;
    assert.equal(writes, 1); assert.equal(f.s.state.game, f.handle); assert.equal(f.events.includes('write'), false);
    assert.equal(f.events.includes('backup:Original draft'), true); assert.equal(f.s.state.runtimeRecovering, false);
  });
  test(`${file}: a failed initial view keeps a pending backup recovery rather than claiming completion`, async () => {
    const f = fixture(file); f.s.api = async method => method === 'POST' ? { gameId: 'A', playerToken: 'new', godToken: 'newg' } : { started: true, ownerProfileId: 'owner', inMemory: false };
    f.s.poll = async () => ({ ok: false }); await f.s.resumeRuntimeGame();
    assert.equal(f.s.state.game.playerToken, 'new'); assert.equal(f.s.state.runtimeRecoveryAwaiting, true);
    assert.equal(f.events.includes('finish'), false); assert.equal(f.events.includes('start'), true);
    assert.equal(f.events.includes('backup:Original draft'), true); assert.equal(f.s.state.timelineRecovery.draft, 'Original draft');
  });
}
