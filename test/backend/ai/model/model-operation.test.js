'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Operation = require('../../../../src/ai/gateway/transport/model-operation');
const { createConfig } = require('../../../../src/platform/config/config');
const { ModelConnection } = require('../../../../src/ai/gateway/transport/model-connection');
const { testConnection } = require('../../../../src/ai/gateway/llm/llm');
const { LlmScheduler, scheduler } = require('../../../../src/ai/scheduling/scheduler');
const { probeKeys, probeKey } = require('../../../../src/ai/gateway/transport/probe');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { const deadline = Date.now() + 3000; while (!check()) { assert.ok(Date.now() < deadline, 'Fixture did not reach expected state'); await tick(); } }
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }

test('socket cancellation observes response lifetime, not normal request close, and detaches listeners', async () => {
  const req = new EventEmitter(), res = new EventEmitter(); let current = true;
  const job = Operation.create({ req, res, kind: 'test', isCurrent: () => current });
  req.emit('close'); assert.equal(job.signal.aborted, false); assert.equal(await job.run(() => 42), 42);
  current = false; assert.throws(job.check, e => e.errorCode === 'CONFIG_VERIFICATION_STALE');
  current = true; res.emit('close'); assert.equal(job.signal.aborted, true);
  await assert.rejects(job.run(() => 99), e => e.errorCode === 'MODEL_OPERATION_CANCELLED');
  job.close(); assert.equal(req.listenerCount('aborted'), 0); assert.equal(res.listenerCount('close'), 0);
  const ended = new EventEmitter(); ended.writableEnded = true;
  const normal = Operation.create({ req, res: ended, kind: 'probe', isCurrent: () => true });
  ended.emit('close'); assert.equal(normal.signal.aborted, false); normal.close();
});

test('already disconnected diagnostics dispatch nothing and invalid/oversized injection cannot raise production deadlines', async () => {
  const req = new EventEmitter(), res = new EventEmitter(); req.aborted = true; let dispatched = 0;
  const job = Operation.create({ req, res, kind: 'test', budgetMs: Infinity, isCurrent: () => true });
  assert.equal(job.timeout, 40000);
  await assert.rejects(job.run(() => { dispatched++; }), e => e.errorCode === 'MODEL_OPERATION_CANCELLED');
  assert.equal(dispatched, 0); job.close();
  req.aborted = false;
  const bounded = Operation.create({ req, res, kind: 'probe', budgetMs: 999999, isCurrent: () => true });
  assert.equal(bounded.timeout, 160000); bounded.close();
});

test('a queued connection test expires without calling its provider, and low output/one physical request are enforced', async t => {
  const previous = global.fetch; let calls = 0, body;
  global.fetch = async (_url, init) => { calls++; body = JSON.parse(init.body); return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'fixture' } }] })); };
  t.after(() => { global.fetch = previous; });
  const lane = new LlmScheduler({ adaptive: false }); let release;
  const held = lane.enqueue(() => new Promise(resolve => { release = resolve; }));
  const cfg = { baseUrl: 'http://fixture.invalid', apiKey: 'NOT-REAL', model: 'deepseek-fixture', maxTokens: 131072, reasoningEffort: 'high' };
  await assert.rejects(testConnection(cfg, null, { scheduler: lane, deadlineAt: Date.now() + 15 }), e => e.code === 'LLM_DEADLINE');
  assert.equal(calls, 0); assert.equal(lane.depth, 0); release(); await held;
  const result = await testConnection(cfg, null, { scheduler: lane });
  assert.equal(result.ok, false); assert.equal(result.errorCode, 'MODEL_TEST_OUTPUT_LIMIT');
  assert.equal(calls, 1); assert.equal(body.max_tokens, 1024); assert.equal(body.reasoning_effort, 'low');
});

test('probe checks total request cost before dispatch and honors modelFast; cancellation cannot become a partial success', async () => {
  let calls = 0, model;
  const cfg = { baseUrl: 'http://fixture.invalid', apiKey: 'fixture', model: 'main', modelFast: 'fast' };
  await assert.rejects(probeKeys(cfg, { max: 4, keys: Array(7).fill('fixture'), oneCall: async () => { calls++; } }), e => e.errorCode === 'MODEL_PROBE_REQUEST_LIMIT');
  assert.equal(calls, 0);
  const ok = await probeKeys(cfg, { max: 2, oneCall: async input => { calls++; model = input.model; return { ok: true, ms: 1 }; } });
  assert.equal(calls, 3); assert.equal(model, 'fast'); assert.equal(ok[0].limit, 2);
  const controller = new AbortController(); let started = 0;
  const work = probeKey({ ...cfg, max: 8, signal: controller.signal, oneCall: async input => {
    started++; if (started === 1) return { ok: true, ms: 1 };
    return new Promise((_resolve, reject) => input.signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }));
  } });
  await until(() => started === 3); controller.abort();
  await assert.rejects(work, e => e.name === 'AbortError'); assert.equal(started, 3);
});

async function fixture(t) {
  const dir = makeDataDir('model-operation-http'); let api; terminateAfter(t, () => api, dir);
  const receipt = { calls: 0, closed: 0, mode: 'hold', bodies: [] };
  const provider = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    receipt.calls++; receipt.bodies.push(JSON.parse(body));
    res.on('close', () => { if (!res.writableEnded) receipt.closed++; });
    if (receipt.mode === 'hold') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); return; }
    res.writeHead(receipt.mode === 'fail' ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(receipt.mode === 'fail' ? { error: { message: 'fixture' } }
      : receipt.mode === 'length' ? { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'fixture' } }] }
        : { choices: [{ message: { content: 'Connected' } }] }));
  });
  const upstream = await listen(provider); t.after(() => close(provider));
  const config = createConfig(path.join(dir, 'config.json')); config.load(); config.save({ baseUrl: upstream, apiKey: 'FAKE-DIAGNOSTIC-KEY', model: 'fixture', journal: false });
  api = makeApiIn(dir, { config }).api;
  const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://localhost'); void api.handle(req, res, url.pathname, url.searchParams); });
  const base = await listen(server); t.after(() => close(server));
  const call = async (method, route, body, signal) => {
    const res = await fetch(base + route, { method, signal, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  t.after(() => api.cancelModelOperations());
  return { dir, api, config, receipt, call, base };
}

for (const kind of ['test', 'probe']) {
  test(`real HTTP ${kind}: client cancellation closes provider body, clears device lock and never writes evidence`, async t => {
    const f = await fixture(t), controller = new AbortController();
    const work = f.call('POST', `/api/config/${kind}`, kind === 'probe' ? { max: 4 } : undefined, controller.signal);
    const result = work.catch(e => e);
    await until(() => f.receipt.calls === 1);
    const before = scheduler.snapshot().slots.map(s => s.limit);
    const duplicate = await f.call('POST', '/api/config/test');
    assert.equal(duplicate.status, 409); assert.equal(duplicate.body.errorCode, 'MODEL_OPERATION_BUSY'); assert.equal(f.receipt.calls, 1);
    controller.abort(); assert.equal((await result).name, 'AbortError');
    await until(() => f.receipt.closed === 1 && f.api._modelOperations.size === 0 && !scheduler.busy);
    assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
    assert.deepEqual(scheduler.snapshot().slots.map(s => s.limit), before);
    assert.equal(new ModelConnection(path.join(f.dir, 'connection-check.json')).sync(f.config.get()).status, 'unverified');
    f.receipt.mode = 'success'; assert.equal((await f.call('POST', '/api/config/test')).status, 200);
    assert.equal(f.receipt.calls, 2, 'only an explicit retry issues another request');
  });

  test(`real HTTP ${kind}: server total deadline returns 504 and stops provider, not a failed/verified certificate`, async t => {
    const f = await fixture(t); f.api._modelOperationBudgets[kind] = 200;
    const limits = scheduler.snapshot().slots.map(s => s.limit);
    const result = await f.call('POST', `/api/config/${kind}`, kind === 'probe' ? { max: 4 } : undefined);
    assert.equal(result.status, 504); assert.equal(result.body.errorCode, 'MODEL_OPERATION_TIMEOUT');
    await until(() => f.receipt.closed === 1 && !scheduler.busy);
    assert.equal(f.receipt.calls, 1); assert.equal(f.api._modelOperations.size, 0);
    assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
    assert.deepEqual(scheduler.snapshot().slots.map(s => s.limit), limits);
    assert.equal(JSON.stringify(result.body).includes('FAKE-DIAGNOSTIC-KEY'), false);
  });

  test(`real HTTP ${kind}: changing configuration actively stops old work, even A → B → A cannot publish it`, async t => {
    const f = await fixture(t);
    const work = f.call('POST', `/api/config/${kind}`, kind === 'probe' ? { max: 4 } : undefined);
    await until(() => f.receipt.calls === 1);
    await f.call('PUT', '/api/config', { model: 'changed' }); await f.call('PUT', '/api/config', { model: 'fixture' });
    const result = await work; assert.equal(result.status, 409); assert.equal(result.body.errorCode, 'CONFIG_VERIFICATION_STALE');
    await until(() => f.receipt.closed === 1 && !scheduler.busy);
    assert.equal(f.receipt.calls, 1); assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
  });
}

test('real HTTP: no successful probe round cannot be capacity evidence; malformed JSON makes no call', async t => {
  const f = await fixture(t); f.receipt.mode = 'fail';
  const before = scheduler.snapshot().slots.map(s => s.limit);
  const result = await f.call('POST', '/api/config/probe', { max: 4 });
  assert.equal(result.status, 502); assert.equal(result.body.errorCode, 'MODEL_PROBE_FAILED');
  assert.deepEqual(scheduler.snapshot().slots.map(s => s.limit), before); assert.equal(f.receipt.calls, 1);
  const bad = await fetch(f.base + '/api/config/probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken' });
  assert.equal(bad.status, 400); assert.equal(f.receipt.calls, 1);
});

test('real HTTP: service shutdown aborts diagnostics and releases provider connection without recording failure', async t => {
  const f = await fixture(t), work = f.call('POST', '/api/config/test');
  await until(() => f.receipt.calls === 1); f.api.cancelModelOperations();
  const response = await work; assert.equal(response.status, 499); assert.equal(response.body.errorCode, 'MODEL_OPERATION_CANCELLED');
  await until(() => f.receipt.closed === 1 && !scheduler.busy);
  assert.equal(f.api._modelOperations.size, 0); assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
});

test('real HTTP: short test reasoning exhaustion is unverified, not a bad-key certificate or automatic budget escalation', async t => {
  const f = await fixture(t); f.receipt.mode = 'length';
  const result = await f.call('POST', '/api/config/test');
  assert.equal(result.status, 422); assert.equal(result.body.errorCode, 'MODEL_TEST_OUTPUT_LIMIT');
  assert.equal(result.body.connectionStatus.status, 'unverified'); assert.equal(f.receipt.calls, 1);
  assert.equal(f.receipt.bodies[0].max_tokens, 1024); assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
});

test('real HTTP: an impossible local context budget makes no provider call and cannot become a bad-key certificate', async t => {
  const f = await fixture(t); f.config.save({ contextBudget: 200 });
  const result = await f.call('POST', '/api/config/test');
  assert.equal(result.status, 422); assert.equal(result.body.errorCode, 'MODEL_CONTEXT_BUDGET');
  assert.equal(f.receipt.calls, 0); assert.equal(result.body.connectionStatus.status, 'unverified');
  assert.equal(f.api.modelConnection.snapshot().status, 'unverified');
  assert.equal(JSON.stringify(result.body).includes('FAKE-DIAGNOSTIC-KEY'), false);
});
