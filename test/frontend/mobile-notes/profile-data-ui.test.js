'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function fixture(options = {}) {
  const host = mobileNotes({ locale: 'en-US' }), { scope } = host;
  for (const file of ['request-guard', 'switch-guard', 'export-status', 'profile-data-ui']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', file + '.js'), 'utf8'), scope);
  }
  const state = { profileId: 'player-a', profiles: [{ id: 'player-a', nickname: '甲', revision: 4 }, { id: 'player-b', nickname: '乙', revision: 2 }], pageEpoch: 0 };
  const guard = scope.WWRequestGuard.createRequestGuard({ profileId: state.profileId });
  const calls = [], alerts = [], confirmations = [];
  let reloads = 0, completions = 0;
  scope.document.createElement = tag => scope.el(tag);
  const ui = scope.WWProfileDataUI.create({ state, I18N: scope.I18N, el: scope.el, ln: scope.ln, lb: scope.lb, document: scope.document,
    api: async (...args) => { calls.push(args); return options.api ? options.api(...args) : {}; },
    confirm: text => { confirmations.push(text); return options.confirm !== false; }, alert: text => alerts.push(text),
    archiveBlockReason: scope.WWSwitchGuard.archiveBlockReason, getRequestGuard: () => guard, pageEpoch: () => state.pageEpoch,
    reloadProfiles: async () => { reloads++; return options.reload ? options.reload(state, guard) : true; }, afterImport: () => { completions++; } });
  const button = scope.lb('btn', 'profile.archive'), list = scope.el('div'), message = scope.el('p');
  const file = (text = '{}', size = 20) => ({ size, text: async () => text });
  const choose = (input, value = file()) => { input.files = [value]; return input.handlers.change(); };
  const move = pid => { state.profileId = pid; guard.setCurrent(pid); };
  return { ...host, ui, state, guard, button, list, message, calls, alerts, confirmations, file, choose, move,
    reloads: () => reloads, completions: () => completions };
}

test('archive checks actual unfinished count, blocks last usable player and never writes on read failure', async () => {
  for (const scenario of ['unfinished', 'last', 'read-failed']) {
    const f = fixture({ api: async () => { if (scenario === 'read-failed') throw Object.assign(Error('中文错误'), { status: 503 }); return { total: scenario === 'unfinished' ? 1 : 0 }; } });
    if (scenario === 'last') f.state.profiles.pop();
    await f.ui.mutate(f.state.profiles[0], 'archive', f.button);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], 'GET'); assert.equal(f.alerts.length, 1);
    assert.doesNotMatch(f.alerts[0], /\p{Script=Han}/u); assert.equal(f.button.disabled, false);
  }
});

test('archive cancellation sends no write and confirmation uses localized safe player name', async () => {
  const f = fixture({ confirm: false, api: async () => ({ total: 0 }) });
  await f.ui.mutate(f.state.profiles[0], 'archive', f.button);
  assert.equal(f.calls.length, 1); assert.equal(f.confirmations.length, 1); assert.doesNotMatch(f.confirmations[0], /\p{Script=Han}/u);
});

test('per-player single flight prevents repeated restore/delete while write is pending', async () => {
  const pending = deferred(), f = fixture({ api: () => pending.promise });
  const first = f.ui.mutate(f.state.profiles[0], 'restore', f.button);
  await f.ui.mutate(f.state.profiles[0], 'delete', f.scope.el('button'));
  assert.equal(f.calls.length, 1); assert.equal(f.button.disabled, true);
  pending.resolve({}); await first; assert.equal(f.reloads(), 1); assert.equal(f.button.disabled, false);
});

test('completed archive permits acknowledged fallback selection and survives replacing its button', async () => {
  let after = 0;
  const f = fixture({ api: async () => ({ total: 0 }), reload: (state, guard) => { f.button.isConnected = false; state.profileId = 'player-b'; guard.setCurrent('player-b'); return true; } });
  const panel = f.scope.el('section'); f.button.closest = selector => selector.includes('.modal') ? panel : null;
  await f.ui.mutate(f.state.profiles[0], 'archive', f.button, () => { after++; });
  assert.equal(after, 1); assert.equal(f.state.profileId, 'player-b'); assert.equal(f.calls[1][0], 'PATCH');
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls[1][2])), { expectedRevision: 4, archive: true });
});

test('late writes after navigation or A→B→A do not reload, alert or reopen a player page', async () => {
  for (const changed of ['page', 'owner', 'closed']) {
    const pending = deferred(), f = fixture({ api: () => pending.promise }); let after = 0;
    const first = f.ui.mutate(f.state.profiles[0], 'restore', f.button, () => { after++; });
    if (changed === 'page') f.state.pageEpoch += 2;
    if (changed === 'owner') { f.move('player-b'); f.move('player-a'); }
    if (changed === 'closed') f.button.isConnected = false;
    pending.resolve({}); await first;
    assert.equal(f.reloads(), 0); assert.equal(after, 0); assert.equal(f.alerts.length, 0);
  }
});

test('acknowledged write with refresh failure says saved, not failed; owner change during refresh is silent', async () => {
  for (const changed of [false, true]) {
    const f = fixture({ reload: () => { if (changed) f.move('player-b'); return false; } });
    await f.ui.mutate(f.state.profiles[0], 'restore', f.button);
    assert.equal(f.alerts.length, changed ? 0 : 1);
    if (!changed) assert.match(f.alerts[0], /was saved/);
  }
});

test('write failure stays actionable and is English even for a Chinese server message', async () => {
  const f = fixture({ api: async () => { throw Object.assign(Error('磁盘写入失败'), { status: 500 }); } });
  await f.ui.mutate(f.state.profiles[0], 'delete', f.button);
  assert.equal(f.reloads(), 0); assert.equal(f.alerts.length, 1); assert.doesNotMatch(f.alerts[0], /\p{Script=Han}/u);
});

test('unknown write outcomes are never described as confirmed failure or confirmed save', async () => {
  const unknown = () => Object.assign(Error('response lost'), { requestMayHaveApplied: true, errorCode: 'FRONTEND_WRITE_TIMEOUT' });
  const f = fixture({ api: async () => { throw unknown(); } });
  await f.ui.mutate(f.state.profiles[0], 'restore', f.button); assert.match(f.alerts[0], /outcome is not confirmed/);
  const trash = fixture({ api: async method => { if (method === 'POST') throw unknown(); return { items: [] }; } });
  await trash.ui.restoreTrash({ archiveId: 'a1' }, trash.button, trash.list, trash.message);
  assert.equal(trash.message.attrs['data-i18n'], 'trash.restoreUnknown');
  const recovery = fixture({ api: async () => { throw unknown(); } });
  const block = recovery.ui.recoveryBlock({ ok: true, data: { items: [{ file: 'record', residue: [] }] } });
  await block.children[2].click(); assert.equal(block.children[0].attrs['data-i18n'], 'recovery.unknown');
});

test('trash last read wins; late old result cannot overwrite latest list or a closed page', async () => {
  const reads = [deferred(), deferred()], f = fixture({ api: () => reads[f.calls.length - 1].promise });
  const first = f.ui.renderTrash(f.list, f.message), second = f.ui.renderTrash(f.list, f.message);
  reads[1].resolve({ items: [] }); await second; reads[0].resolve({ items: [{ archiveId: 'stale', restorable: true }] }); await first;
  assert.equal(f.list.dataset.state, 'empty'); assert.equal(f.list.attrs['aria-busy'], 'false');
  const pending = deferred(), closed = fixture({ api: () => pending.promise });
  const read = closed.ui.renderTrash(closed.list, closed.message); closed.list.isConnected = false;
  pending.resolve({ items: [] }); await read; assert.equal(closed.list.dataset.state, 'loading');
});

test('trash names, metadata, unavailable state and success message retranslate without replacing list rows', async () => {
  const item = { archiveId: 't1', profileId: 'p1', nickname: '已删除玩家', state: 'failed', trashedAt: 'bad-date', restorable: false };
  const f = fixture({ api: async () => ({ items: [item] }) }); await f.ui.renderTrash(f.list, f.message);
  const name = f.nodes.find(n => n.attrs['data-i18n'] === 'profile.name'), meta = f.nodes.find(n => n.attrs['data-i18n'] === 'profile.text');
  assert.doesNotMatch(name.textContent + meta.textContent, /\p{Script=Han}/u);
  assert.equal(f.nodes.find(n => n.attrs['data-i18n'] === 'trash.notRestorable').disabled, true);
  f.setLocale('zh-CN'); assert.match(name.textContent, /已删除玩家/); f.setLocale('en-US'); assert.doesNotMatch(name.textContent, /\p{Script=Han}/u);
});

test('trash restore is one POST only, no second PATCH; duplicate restore is ignored', async () => {
  const pending = deferred(), f = fixture({ api: method => method === 'POST' ? pending.promise : { items: [] } });
  const item = { archiveId: 'copy-1', profileId: 'p1', nickname: '甲' };
  const first = f.ui.restoreTrash(item, f.button, f.list, f.message);
  await f.ui.restoreTrash(item, f.scope.el('button'), f.list, f.message);
  pending.resolve({ profile: { id: 'p1', nickname: '甲' } }); await first;
  assert.equal(f.calls.filter(c => c[0] === 'POST').length, 1); assert.equal(f.calls.filter(c => c[0] === 'PATCH').length, 0);
  assert.equal(f.message.attrs['data-i18n'], 'trash.restored'); assert.equal(f.list.dataset.state, 'empty');
});

test('trash restore failures distinguish 400/404/409 from IO failure and preserve truthful status', async () => {
  const f = fixture();
  assert.match(f.ui.restoreReason({ status: 404 }), /no longer/); assert.match(f.ui.restoreReason({ status: 409 }), /exists|occupied/);
  assert.doesNotMatch(f.ui.restoreReason({ status: 500, message: '磁盘坏了' }), /rejected|\p{Script=Han}/u);
  const failed = fixture({ api: async method => { if (method === 'POST') throw Object.assign(Error('已被恢复'), { status: 404 }); return { items: [] }; } });
  await failed.ui.restoreTrash({ archiveId: 't1' }, failed.button, failed.list, failed.message);
  assert.equal(failed.message.attrs['data-i18n'], 'trash.failed'); assert.equal(failed.list.dataset.state, 'empty');
  const saved = fixture({ reload: () => false }); await saved.ui.restoreTrash({ archiveId: 't1' }, saved.button, saved.list, saved.message);
  assert.equal(saved.message.attrs['data-i18n'], 'profile.refreshNeeded');
});

test('import rejects oversized or invalid JSON before any HTTP request', async () => {
  for (const invalid of ['size', 'json']) {
    const f = fixture(), input = f.ui.importProfile(f.button);
    await f.choose(input, invalid === 'size' ? f.file('{}', 20 * 1024 * 1024 + 1) : f.file('{bad}'));
    assert.equal(f.calls.length, 0); assert.equal(f.alerts.length, 1); assert.equal(f.button.disabled, false);
  }
});

test('cancelled preview never applies import; preview failure is not an empty success', async () => {
  const f = fixture({ confirm: false, api: async () => ({ preview: { games: 0, profile: { nickname: '甲' } } }) });
  await f.choose(f.ui.importProfile(f.button)); assert.equal(f.calls.length, 1); assert.equal(f.calls[0][1], '/api/profiles/import/preview');
  const bad = fixture({ api: async () => { throw Object.assign(Error('中文错误'), { status: 400 }); } });
  await bad.choose(bad.ui.importProfile(bad.button)); assert.equal(bad.calls.length, 1); assert.doesNotMatch(bad.alerts[0], /\p{Script=Han}/u);
});

test('successful import creates a copy but never auto-selects it; recovery warning is visible', async () => {
  const f = fixture({ api: async (_, url) => url.endsWith('/preview') ? { preview: { games: 2, profile: {} } } : { profileId: 'copy', imported: 2, pendingRecoveries: ['record'] } });
  await f.choose(f.ui.importProfile(f.button));
  assert.equal(f.calls.length, 2); assert.equal(f.state.profileId, 'player-a'); assert.equal(f.reloads(), 1); assert.equal(f.completions(), 1);
  assert.match(f.alerts[0], /current player has not changed/); assert.doesNotMatch(f.alerts[0], /\p{Script=Han}/u);
});

test('actual HTTP unknown-outcome field prevents misleading import-failed retry advice', async () => {
  for (const unknown of [true, false]) {
    const f = fixture({ api: async (_, url) => { if (url.endsWith('/preview')) return { preview: {} }; throw Object.assign(Error('response lost'), { requestMayHaveApplied: unknown, errorCode: 'FRONTEND_NETWORK_UNKNOWN' }); } });
    await f.choose(f.ui.importProfile(f.button));
    assert.equal(f.alerts.length, 1); assert.match(f.alerts[0], unknown ? /outcome is not confirmed/ : /Import failed/);
  }
});

test('only newest picker can import, repeated change is locked and closing before parse or write settles is silent', async () => {
  const pending = deferred(), f = fixture({ api: (_, url) => url.endsWith('/preview') ? { preview: {} } : pending.promise });
  const old = f.ui.importProfile(f.button), fresh = f.ui.importProfile(f.button);
  await f.choose(old); assert.equal(f.calls.length, 0);
  const apply = f.choose(fresh); await flush(); await f.choose(fresh); assert.equal(f.calls.length, 2);
  f.state.pageEpoch++; pending.resolve({ profileId: 'copy', imported: 0 }); await apply;
  assert.equal(f.reloads(), 0); assert.equal(f.alerts.length, 0);
  const parse = deferred(), closed = fixture();
  const read = closed.choose(closed.ui.importProfile(closed.button), { size: 10, text: () => parse.promise });
  closed.state.pageEpoch++; parse.resolve('{}'); await read; assert.equal(closed.calls.length, 0);
});

test('recovery block renders localized metadata and shared single-flight cleanup across two blocks', async () => {
  const pending = deferred(), f = fixture({ api: (_, url) => url.endsWith('/retry') ? pending.promise : { items: [] } });
  const initial = { ok: true, data: { items: [{ file: '中文路径', residue: ['x'], error: '文件被占用' }] } };
  const one = f.ui.recoveryBlock(initial), two = f.ui.recoveryBlock(initial), button = one.children[2];
  for (const node of one.children[1].children[0].children[0].children) assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
  const first = button.click(); await two.children[2].click(); assert.equal(f.calls.length, 1);
  pending.resolve({ remaining: 0 }); await first; assert.equal(button.hidden, true); assert.equal(one.children[0].attrs['data-i18n'], 'recovery.none');
});

test('recovery GET and retry errors stay visible; late closed response never repaints', async () => {
  const f = fixture({ api: async () => { throw Object.assign(Error('中文异常'), { status: 503 }); } });
  const block = f.ui.recoveryBlock(); await flush(); assert.equal(block.children[0].attrs['data-i18n'], 'recovery.readFailed');
  await block.children[2].click(); assert.equal(block.children[0].attrs['data-i18n'], 'recovery.failed'); assert.doesNotMatch(block.children[0].textContent, /\p{Script=Han}/u);
  const pending = deferred(), closed = fixture({ api: () => pending.promise }), box = closed.ui.recoveryBlock();
  box.isConnected = false; pending.resolve({ items: [] }); await flush(); assert.equal(box.children[0].attrs['data-i18n'], 'recovery.checking');
});

test('new data UI is loaded by both app shells and each host delegates writes to it', () => {
  for (const [html, app, prefix] of [['web/index.html', 'web/app.js', 'shared/'], ['web/m/index.html', 'web/m/m.js', '../shared/']]) {
    const page = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', html), 'utf8'), source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', app), 'utf8');
    assert.ok(page.includes(`<script src="${prefix}profile-data-ui.js"></script>`));
    assert.match(source, /WWProfileDataUI\.create/); assert.match(source, /\.mutate\(pp, 'delete'/); assert.match(source, /\.importProfile\(arguments\[0\]\)/);
  }
});
