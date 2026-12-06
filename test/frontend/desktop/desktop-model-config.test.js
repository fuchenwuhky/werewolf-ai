'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const impl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error(`Missing actual desktop function ${name}`); })();
const cfg = () => ({ baseUrl: 'https://example.invalid/v1', model: 'original-model', modelFast: '', hasKey: false,
  temperature: 0.8, maxTokens: 8000, contextBudget: 12000, reasoningEffort: 'low', fastEffort: 'low', pace: 'custom', cacheControl: false, keepAlive: false });
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(request, confirm = true) {
  const f = mobileNotes({ locale: 'en-US', api: request });
  const fields = {};
  for (const id of ['baseurl', 'model', 'modelfast', 'key', 'keys', 'temp', 'maxtokens', 'effort', 'fasteffort', 'budget', 'cachecontrol', 'keepalive', 'pace', 'channels', 'test-result']) {
    const n = f.scope.el(['effort', 'fasteffort', 'pace'].includes(id) ? 'select' : id === 'keys' ? 'textarea' : id === 'test-result' || id === 'channels' ? 'p' : 'input');
    n.id = `cfg-${id}`; n.value = ''; fields[`#${n.id}`] = n;
  }
  for (const id of ['save-config', 'test-config', 'reload-config', 'clear-keys', 'probe', 'cancel-diagnostic']) {
    const n = f.scope.el('button'); n.id = `btn-${id}`; fields[`#${n.id}`] = n;
  }
  const card = f.scope.el('div'); fields['#card-api'] = card;
  fields['#cfg-diagnostic-controls'] = f.scope.el('div');
  card.querySelectorAll = () => Object.values(fields).filter(n => ['input', 'textarea', 'select', 'button'].includes(n.tag));
  f.scope.$ = selector => fields[selector];
  f.scope.URL = URL;
  f.scope.confirm = () => { f.result.confirms++; return typeof confirm === 'function' ? confirm() : confirm; };
  f.scope.renderPaceSelect = pace => { fields['#cfg-pace'].value = pace || 'custom'; };
  f.scope.updateWizardMode = () => {}; f.scope.renderSetupDigest = () => {};
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'model-config-session.js'), 'utf8'), f.scope);
  vm.runInContext('let desktopModelSession = null, desktopConfigBaseline = "", desktopConfigRetained = null, desktopConfigLoading = null;', f.scope);
  for (const name of ['readDesktopConfigDraft', 'paintDesktopConfig', 'desktopConfigBeforeLeave', 'ensureDesktopConfigSession', 'reloadDesktopConfig', 'clearDesktopExtraKeys', 'renderKeyChannels', 'saveConfig', 'testConfig', 'probeChannels']) vm.runInContext(impl(name), f.scope);
  const session = () => vm.runInContext('desktopModelSession', f.scope);
  return { ...f, fields, session, set(id, value) { fields[`#cfg-${id}`].value = value; session()?.edit(); } };
}

test('desktop tests edited model without retyping a key: save → actual readback → test, preserving flags and zero temperature', async () => {
  let saved = cfg(); const calls = [];
  const f = fixture(async (method, url, body) => { calls.push({ method, url, body }); if (method === 'PUT') { saved = { ...saved, ...body }; return { ok: true }; } if (method === 'POST') return { ok: true, latencyMs: 23 }; return saved; });
  await f.scope.ensureDesktopConfigSession(); f.set('model', 'edited-model'); f.set('temp', '0');
  assert.equal(await f.scope.testConfig(), true);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT', 'GET', 'POST']);
  assert.equal(calls[1].body.model, 'edited-model'); assert.equal(calls[1].body.apiKey, undefined); assert.equal(calls[1].body.apiKeys, undefined);
  assert.equal(calls[1].body.keepAlive, false); assert.equal(calls[1].body.temperature, 0);
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'tested');
  assert.match(f.fields['#cfg-test-result'].textContent, /23 ms/);
  f.set('model', 'third-model'); assert.equal(f.fields['#cfg-test-result'].dataset.status, 'edited');
});

test('all desktop mutations share one lock and disabled fields; repeated clicks cannot start tests/probes/clear', async () => {
  let release; const calls = [];
  const f = fixture(async (method, url) => { calls.push([method, url]); if (method === 'PUT') { await new Promise(r => { release = r; }); return { ok: true }; } return method === 'POST' ? { ok: true } : cfg(); });
  await f.scope.ensureDesktopConfigSession(); const first = f.scope.testConfig(); await tick();
  assert.equal(f.fields['#cfg-model'].disabled, true); assert.equal(f.fields['#btn-reload-config'].disabled, true);
  for (const name of ['saveConfig', 'testConfig', 'probeChannels', 'clearDesktopExtraKeys', 'reloadDesktopConfig']) assert.equal(await f.scope[name](), false, name);
  assert.equal(f.result.confirms, 0); release(); assert.equal(await first, true);
  assert.deepEqual(calls.map(c => c[0]), ['GET', 'PUT', 'GET', 'POST']); assert.equal(f.fields['#cfg-model'].disabled, false);
});

test('unacknowledged desktop save keeps the secret draft, blocks writes, and requires explicit readback', async () => {
  const calls = [], f = fixture(async (method, url) => { calls.push([method, url]); return method === 'PUT' ? { ok: false } : cfg(); });
  await f.scope.ensureDesktopConfigSession(); f.set('key', 'DUMMY-NOT-A-REAL-KEY');
  assert.equal(await f.scope.testConfig(), false); assert.equal(f.fields['#cfg-key'].value, 'DUMMY-NOT-A-REAL-KEY');
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'saveUnknown'); assert.equal(f.fields['#btn-reload-config'].disabled, false);
  assert.equal(await f.scope.testConfig(), false); assert.equal(calls.length, 2);
  assert.equal(await f.scope.reloadDesktopConfig(), true); assert.equal(f.result.confirms, 1);
  assert.equal(f.fields['#cfg-key'].value, ''); assert.equal(f.fields['#cfg-test-result'].dataset.status, 'ready');
  assert.equal(calls.filter(c => c[0] === 'POST').length, 0);
});

test('acknowledged save with failed readback clears secrets but never continues to a desktop test', async () => {
  let reads = 0, posts = 0;
  const f = fixture(async method => { if (method === 'GET') { if (++reads === 2) throw Error('读盘失败'); return cfg(); } if (method === 'POST') posts++; return { ok: true }; });
  await f.scope.ensureDesktopConfigSession(); f.set('key', 'DUMMY-ACK-ONLY');
  assert.equal(await f.scope.testConfig(), false); assert.equal(posts, 0); assert.equal(f.fields['#cfg-key'].value, '');
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'readbackError');
  assert.equal(/\p{Script=Han}/u.test(f.fields['#cfg-test-result'].textContent), false);
  assert.equal(await f.scope.reloadDesktopConfig(), true);
});

test('clear extra keys saves the current form with an explicit empty array, never clearing the main key or calling models', async () => {
  const calls = [], f = fixture(async (method, url, body) => { calls.push({ method, url, body }); return method === 'PUT' ? { ok: true } : cfg(); });
  await f.scope.ensureDesktopConfigSession(); f.set('model', 'keep-edited-model'); f.set('keys', 'DUMMY-EXTRA');
  assert.equal(await f.scope.clearDesktopExtraKeys(), true); assert.equal(f.result.confirms, 1);
  assert.equal(calls[1].body.model, 'keep-edited-model'); assert.equal(calls[1].body.apiKeys.length, 0); assert.equal(calls[1].body.apiKey, undefined);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT', 'GET']); assert.equal(f.fields['#cfg-test-result'].dataset.status, 'cleared');
});

test('probe/clear cancellation makes no writes or paid requests; consented probe saves first and remains bounded', async () => {
  let allow = false; const calls = [], f = fixture(async (method, url, body) => { calls.push({ method, url, body }); return method === 'GET' ? cfg() : method === 'PUT' ? { ok: true } : { ok: true, results: [{ index: 0, limit: 2 }], pool: { channels: 2 } }; }, () => allow);
  await f.scope.ensureDesktopConfigSession(); assert.equal(await f.scope.probeChannels(), false); assert.equal(await f.scope.clearDesktopExtraKeys(), false); assert.equal(calls.length, 1);
  allow = true; f.set('model', 'probe-current-form'); assert.equal(await f.scope.probeChannels(), true);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT', 'GET', 'POST']); assert.equal(calls[1].body.model, 'probe-current-form'); assert.equal(calls[3].body.max, 4);
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'probed'); assert.match(f.fields['#cfg-test-result'].textContent, /limit 2/);
});

test('real desktop wiring keeps cancellation enabled outside disabled controls and never cancels a save', async () => {
  let signal; const calls = [], f = fixture(async (method, url, _body, options) => {
    calls.push([method, url]);
    if (method === 'POST') { signal = options.signal; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Error('fixture stopped')), { once: true })); }
    return method === 'PUT' ? { ok: true } : cfg();
  });
  await f.scope.ensureDesktopConfigSession(); const work = f.scope.testConfig(); await tick();
  assert.equal(f.fields['#btn-test-config'].disabled, true);
  assert.equal(f.fields['#btn-cancel-diagnostic'].disabled, false); assert.equal(f.fields['#cfg-diagnostic-controls'].hidden, false);
  assert.equal(f.fields['#btn-cancel-diagnostic'].onclick(), true); assert.equal(signal.aborted, true); assert.equal(await work, false);
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'cancelled'); assert.match(f.fields['#cfg-test-result'].textContent, /result is unconfirmed/);
  assert.equal(f.fields['#cfg-diagnostic-controls'].hidden, true); assert.equal(f.fields['#btn-test-config'].disabled, false);
  assert.deepEqual(calls.map(x => x[0]), ['GET', 'PUT', 'GET', 'POST']);
});

test('failed connection never becomes verified; English uses semantic errors and live language bindings preserve inputs', async () => {
  let saved = cfg();
  const f = fixture(async (method, _url, body) => { if (method === 'GET') return saved; if (method === 'PUT') { saved = { ...saved, ...body }; return { ok: true }; } return { ok: false, errorCode: 'MODEL_BINDING_INVALID', error: '禁止发送密钥' }; });
  await f.scope.ensureDesktopConfigSession(); f.set('model', 'saved-but-test-failed'); assert.equal(await f.scope.testConfig(), false);
  assert.equal(f.state.cfg.model, 'saved-but-test-failed', 'a failed test must not keep an obsolete config snapshot');
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'error'); assert.match(f.fields['#cfg-test-result'].textContent, /credentials have changed/);
  f.set('model', 'unsaved-after-test'); f.set('keys', 'DUMMY-ONE\nDUMMY-TWO'); f.scope.renderKeyChannels(cfg());
  f.setLocale('zh-CN'); assert.match(f.fields['#cfg-test-result'].textContent, /配置已修改/);
  f.setLocale('en-US'); assert.equal(f.fields['#cfg-model'].value, 'unsaved-after-test');
  assert.equal(/\p{Script=Han}/u.test(f.fields['#cfg-test-result'].textContent + f.fields['#cfg-channels'].textContent + f.fields['#cfg-keys'].attrs.placeholder), false);
  assert.match(f.fields['#cfg-channels'].textContent, /saved: 2/);
});

test('leaving during desktop save can be vetoed; confirmed leave stops future POST, and reopening waits then restores only the in-memory draft', async () => {
  let release, allow = false, saved = cfg(); const calls = [];
  const f = fixture(async (method, url, body) => { calls.push([method, url]); if (method === 'PUT') { await new Promise(r => { release = r; }); saved = { ...saved, ...body }; return { ok: true }; } return saved; }, () => allow);
  await f.scope.ensureDesktopConfigSession(); f.set('model', 'draft-in-flight'); f.set('key', 'DUMMY-MEMORY-ONLY');
  const first = f.scope.testConfig(); await tick(); assert.equal(f.scope.desktopConfigBeforeLeave(), false);
  allow = true; assert.equal(f.scope.desktopConfigBeforeLeave(), true);
  const reopen = f.scope.ensureDesktopConfigSession(); await tick(); assert.equal(calls.length, 2, 'new read waits for old write');
  release(); await first; assert.equal(await reopen, true);
  assert.deepEqual(calls.map(c => c[0]), ['GET', 'PUT', 'GET', 'GET']);
  assert.equal(f.fields['#cfg-model'].value, 'draft-in-flight'); assert.equal(f.fields['#cfg-key'].value, 'DUMMY-MEMORY-ONLY');
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'edited');
  assert.equal(JSON.stringify([...f.scope.localStorage.values, ...f.scope.sessionStorage.values]).includes('DUMMY-MEMORY-ONLY'), false);
});

test('desktop reload veto preserves unsaved fields and loaded failure cannot emit an empty config save', async () => {
  let fail = false; const calls = [], f = fixture(async method => { calls.push(method); if (fail) throw Error('offline'); return cfg(); }, false);
  await f.scope.ensureDesktopConfigSession(); f.set('model', 'preserve-me'); assert.equal(await f.scope.reloadDesktopConfig(), false); assert.equal(calls.length, 1);
  f.scope.confirm = () => true; fail = true; assert.equal(await f.scope.reloadDesktopConfig(), false);
  assert.equal(f.fields['#cfg-test-result'].dataset.status, 'loadError'); assert.equal(await f.scope.saveConfig(), false); assert.deepEqual(calls, ['GET', 'GET']);
});
