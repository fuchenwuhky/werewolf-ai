'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { ModelConnection } = require('../../../../src/ai/gateway/transport/model-connection');
const { createConfig } = require('../../../../src/platform/config/config');
const { makeDataDir, cleanupAfter, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const settings = () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model', apiKey: 'FAKE-DEVICE-KEY', journal: false });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('device verification survives restart; connection fields invalidate it, non-connection fields do not', t => {
  const dir = cleanupAfter(t, makeDataDir('connection')); const file = path.join(dir, 'connection-check.json');
  const cfg = settings(), store = new ModelConnection(file, { now: () => 123 });
  assert.equal(store.sync(cfg).status, 'unverified');
  assert.equal(store.complete(store.begin(cfg), cfg, { ok: true, latencyMs: 12 }).status, 'verified');
  const again = new ModelConnection(file);
  assert.equal(again.sync({ ...cfg }).status, 'verified');
  assert.equal(again.sync({ ...cfg, model: 'changed' }).status, 'unverified');
  assert.equal(again.sync(cfg).status, 'unverified', 'A → B → A is not an old certificate');
  assert.equal(new ModelConnection(file).sync(cfg).status, 'unverified');
  for (const patch of [{ apiKey: 'NEW-FAKE-KEY' }, { apiKeys: ['FAKE-EXTRA'] }, { baseUrl: 'http://127.0.0.1:2/v1' }, { modelFast: 'fast-model' }]) {
    const token = again.begin(cfg); again.complete(token, cfg, { ok: true, latencyMs: 1 });
    assert.equal(again.sync({ ...cfg, ...patch }).status, 'unverified', `连接相关字段必须作废验证：${JSON.stringify(patch)}`);
  }
  for (const patch of [{ reasoningEffort: 'high' }, { keepAlive: false }, { maxTokens: 12000 }, { fastMaxTokens: 4000 }, { temperature: 0.2 }, { llmChannels: 2 }]) {
    const token = again.begin(cfg); again.complete(token, cfg, { ok: true, latencyMs: 1 });
    assert.equal(again.sync({ ...cfg, ...patch }).status, 'verified', `非连接字段不应作废已验证状态：${JSON.stringify(patch)}`);
  }
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.includes('FAKE-'), false); assert.equal(raw.includes(cfg.baseUrl), false); assert.equal(raw.includes(cfg.model), false);
});

test('late configuration tests, out-of-order tests and crashes cannot certify the wrong configuration', t => {
  const dir = cleanupAfter(t, makeDataDir('connection-order')), file = path.join(dir, 'connection-check.json');
  const cfg = settings(), store = new ModelConnection(file);
  const first = store.begin(cfg), newer = store.begin(cfg);
  assert.equal(store.complete(newer, cfg, { ok: true, latencyMs: 2 }).status, 'verified');
  assert.equal(store.complete(first, cfg, { ok: false, latencyMs: 1 }), null);
  const old = store.begin(cfg); store.sync({ ...cfg, model: 'B' }); store.sync(cfg);
  assert.equal(store.complete(old, cfg, { ok: true }), null);
  store.complete(store.begin(cfg), cfg, { ok: true, latencyMs: 1 });
  store.begin(cfg);
  assert.equal(new ModelConnection(file).sync(cfg).status, 'unverified', 'in-flight test revoked persisted green before dispatch');
  assert.equal(store.complete(store.begin(cfg), cfg, { ok: false, latencyMs: 3 }).status, 'failed');
});

test('corrupt metadata and write failures fail closed, never publishing or persisting a green status', t => {
  const dir = cleanupAfter(t, makeDataDir('connection-fs')), file = path.join(dir, 'connection-check.json');
  fs.writeFileSync(file, '{broken');
  let broken = false;
  const io = { ...fs, renameSync(...args) { if (broken) throw Object.assign(Error('fixture'), { code: 'EPERM' }); fs.renameSync(...args); } };
  const store = new ModelConnection(file, { io }), cfg = settings();
  assert.equal(store.sync(cfg).status, 'unverified'); const token = store.begin(cfg); broken = true;
  assert.throws(() => store.complete(token, cfg, { ok: true, latencyMs: 1 }), e => e.errorCode === 'CONFIG_VERIFICATION_STORAGE');
  assert.equal(store.snapshot().status, 'unverified');
  assert.equal(new ModelConnection(file).sync(cfg).status, 'unverified');
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith('.tmp-')), false);
  broken = false; assert.equal(store.sync(cfg).status, 'unverified');
});

async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
test('real HTTP: authoritative binding, test → restart, no-op save, stale response, failure and forged status', async t => {
  const dir = makeDataDir('connection-http'); let api;
  terminateAfter(t, () => api, dir);
  let providerMode = 'success', release, providerCalls = 0;
  const provider = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); providerCalls++;
    if (providerMode === 'hold') await new Promise(resolve => { release = resolve; });
    res.writeHead(providerMode === 'fail' ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(providerMode === 'fail' ? { error: { message: 'Unauthorized fixture' } }
      : { choices: [{ message: { content: request.model === 'fixture-model' ? 'Connected' : 'Changed model connected' } }], usage: { total_tokens: 1 } }));
  });
  const upstream = await listen(provider); t.after(() => close(provider));
  const config = createConfig(path.join(dir, 'config.json')); config.load(); config.save({ ...settings(), baseUrl: `${upstream}/v1` });
  api = makeApiIn(dir, { config }).api;
  const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://localhost'); void api.handle(req, res, url.pathname, url.searchParams); });
  const base = await listen(server); t.after(() => close(server));
  const call = async (method, route, body) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  let read = await call('GET', '/api/config');
  assert.equal(read.body.keyBindingValid, true); assert.equal(read.body.keyBinding, undefined); assert.equal(read.body.connectionStatus.status, 'unverified');
  const tested = await call('POST', '/api/config/test'); assert.equal(tested.status, 200); assert.equal(tested.body.connectionStatus.status, 'verified');
  assert.equal(providerCalls, 1);
  api.modelConnection = new ModelConnection(path.join(dir, 'connection-check.json'));
  assert.equal((await call('GET', '/api/config')).body.connectionStatus.status, 'verified');
  assert.equal((await call('PUT', '/api/config', { model: 'fixture-model', connectionStatus: { status: 'verified' } })).body.connectionStatus.status, 'verified');
  const paceSaved = await call('PUT', '/api/config', { maxTokens: 9000, fastMaxTokens: 5000 });
  assert.equal(paceSaved.body.connectionStatus.status, 'verified', '只改节奏/预算不得把已验证连接重置为未验证（ISS-C05-04）');
  providerMode = 'hold'; const pending = call('POST', '/api/config/test');
  while (!release) await tick();
  const changed = await call('PUT', '/api/config', { model: 'different-model', connectionStatus: { status: 'verified' } });
  assert.equal(changed.body.connectionStatus.status, 'unverified'); release();
  assert.equal((await pending).body.errorCode, 'CONFIG_VERIFICATION_STALE');
  assert.equal((await call('GET', '/api/config')).body.connectionStatus.status, 'unverified');
  providerMode = 'fail'; assert.equal((await call('POST', '/api/config/test')).status, 502);
  assert.equal((await call('GET', '/api/config')).body.connectionStatus.status, 'failed');
  read = await call('PUT', '/api/config', { baseUrl: `${upstream}/other` });
  assert.equal(read.body.keyBindingValid, false);
  const callsBefore = providerCalls;
  assert.equal((await call('POST', '/api/config/test')).body.errorCode, 'MODEL_BINDING_INVALID');
  assert.equal(providerCalls, callsBefore, 'binding failure cannot send a credential');
  read = await call('GET', '/api/config');
  assert.equal(JSON.stringify(read.body).includes('FAKE-DEVICE-KEY'), false);
  assert.equal(JSON.stringify(read.body).includes('fingerprint'), false);
});
