'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ProviderCapabilities } = require('../../../../src/ai/gateway/transport/provider-capabilities');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { LlmScheduler } = require('../../../../src/ai/scheduling/scheduler');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');

const config = (patch = {}) => ({ baseUrl: 'http://fixture.invalid/v1', model: 'main', apiKey: 'FAKE-KEY', retries: 0, ...patch });
const messages = [{ role: 'user', content: 'Return JSON.' }];
const format = { type: 'json_schema', json_schema: { name: 'fixture', strict: true, schema: { type: 'object' } } };
const json = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"target":2}' } }] }), { headers: { 'Content-Type': 'application/json' } });
const sse = () => new Response('data: {"choices":[{"delta":{"content":"{\\"target\\":2}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
const rejection = (param, status = 400) => new Response(JSON.stringify({ error: { code: 'invalid_parameter', message: `Unsupported ${param}`, param } }), { status });
const call = (cfg, options = {}) => llm.chatCompletion(cfg, messages, { scheduler: new LlmScheduler(), onDelta() {}, responseFormat: format, ...options });
function fake(t, handle) {
  const old = global.fetch; llm.resetStreamMode(); llm.resetStructuredMode(); global.fetch = handle;
  t.after(() => { global.fetch = old; llm.resetStreamMode(); llm.resetStructuredMode(); });
}

test('stream and schema rejection in provider A do not disable provider B or another model', async t => {
  const bodies = [];
  fake(t, async (url, options) => {
    const body = JSON.parse(options.body); bodies.push({ url, body });
    if (url.includes('fixture.invalid') && body.model === 'main') {
      if (body.response_format) return rejection('response_format');
      if (body.stream) return rejection('stream');
      return json();
    }
    return sse();
  });
  const a = config(), b = config({ baseUrl: 'http://other.invalid/v1' });
  const result = await call(a);
  assert.equal(result.physicalAttempts, 5, 'each fallback is an actual request');
  assert.equal(result.structuredLevel, 'off');
  assert.equal(llm.currentStreamMode(a), 'off'); assert.equal(llm.currentStructuredMode(a), 'off');
  const providerB = await call(b); assert.equal(providerB.streamed, true); assert.equal(providerB.structuredLevel, 'json_schema');
  const fast = await call(a, { model: 'fast' }); assert.equal(fast.streamed, true); assert.equal(fast.structuredLevel, 'json_schema');
  for (const row of bodies.slice(-2)) {
    assert.equal(row.body.stream_options.include_usage, true); assert.equal(row.body.response_format.type, 'json_schema');
  }
});

test('ordinary 400/422 prompt errors and 401 authentication errors never downgrade capabilities or retry', async t => {
  let status = 400, calls = 0;
  fake(t, async () => { calls++; return new Response(JSON.stringify({ error: { message: 'messages must be an array' } }), { status }); });
  const cfg = config();
  for (const value of [400, 422, 401]) {
    status = value; await assert.rejects(call(cfg));
    assert.equal(llm.currentStreamMode(cfg), 'usage'); assert.equal(llm.currentStructuredMode(cfg), 'json_schema');
  }
  assert.equal(calls, 3);
});

test('an invalid messages parameter that echoes json_schema does not disable output capabilities', async t => {
  let calls = 0;
  fake(t, async () => { calls++; return new Response(JSON.stringify({ error: { param: 'messages', message: 'Invalid messages; echoed content: json_schema and stream' } }), { status: 400 }); });
  const cfg = config(); await assert.rejects(call(cfg));
  assert.equal(calls, 1); assert.equal(llm.currentStreamMode(cfg), 'usage'); assert.equal(llm.currentStructuredMode(cfg), 'json_schema');
});

test('schema rejection is classified before stream: a schema-only fallback keeps SSE enabled', async t => {
  const bodies = [];
  fake(t, async (_url, options) => { const body = JSON.parse(options.body); bodies.push(body);
    return body.response_format.type === 'json_schema' ? rejection('json_schema', 422) : sse(); });
  const cfg = config(), out = await call(cfg);
  assert.equal(out.streamed, true); assert.equal(out.structuredLevel, 'json_object'); assert.equal(out.physicalAttempts, 2);
  assert.equal(llm.currentStreamMode(cfg), 'usage'); assert.equal(bodies[1].stream_options.include_usage, true);
});

test('physical fallback requests obey the decision request allowance even with retries zero', async t => {
  let calls = 0; fake(t, async () => { calls++; return rejection('stream'); });
  const budget = { remaining: 1 };
  await assert.rejects(call(config(), { requestBudget: budget }), e => e.code === 'LLM_ATTEMPTS');
  assert.equal(calls, 1); assert.equal(budget.remaining, 0);
});

test('concurrent rejection of usage mode advances once; late results cannot poison new config versions', async t => {
  const releases = [], bodies = [], cfg = config({ _capabilityRevision: 10 });
  fake(t, async (_url, options) => {
    const body = JSON.parse(options.body); bodies.push(body);
    if (body.stream_options) return new Promise(resolve => releases.push(() => resolve(rejection('stream_options'))));
    return sse();
  });
  const one = call(cfg), two = call(cfg);
  while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
  releases[0](); await one;
  const next = config({ _capabilityRevision: 12 });
  assert.equal(llm.currentStreamMode(next), 'usage');
  releases[1](); await two;
  assert.equal(llm.currentStreamMode(cfg), 'plain'); assert.equal(llm.currentStreamMode(next), 'usage');
  assert.equal(bodies.filter(body => !body.stream_options).every(body => body.stream === true), true);
});

test('capability evidence is bounded, opaque, normalized and detached after LRU eviction/reset', () => {
  const store = new ProviderCapabilities({ limit: 2 }), cfg = config(), endpoint = llm.buildEndpoint(cfg.baseUrl);
  const old = store.acquire(cfg, endpoint, cfg.model); store.downgrade(old, 'stream', 'usage');
  assert.equal(store.current('stream', cfg, endpoint, cfg.model), 'plain');
  assert.equal(store.key(cfg, endpoint, cfg.model), store.key({ ...cfg, baseUrl: cfg.baseUrl + '/' }, endpoint, cfg.model));
  assert.notEqual(store.key(cfg, endpoint, cfg.model), store.key({ ...cfg, apiKey: 'SECOND-FAKE-KEY' }, endpoint, cfg.model));
  store.acquire(cfg, endpoint, 'b'); store.acquire(cfg, endpoint, 'c');
  assert.equal(store.records.size, 2);
  const fresh = store.acquire(cfg, endpoint, cfg.model); store.downgrade(old, 'stream', 'plain');
  assert.equal(fresh.stream, 'usage');
  store.reset('stream'); store.downgrade(fresh, 'stream', 'plain');
  assert.equal(store.current('stream', cfg, endpoint, cfg.model), 'usage');
  const serialized = JSON.stringify([...store.records]);
  assert.equal(serialized.includes('FAKE-KEY'), false); assert.equal(serialized.includes('fixture.invalid'), false);
  assert.equal(serialized.includes('main'), false);
});

test('real HTTP: gateway JSON is reused once; the next model and changed configuration get fresh capabilities', async t => {
  const bodies = [];
  const provider = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); bodies.push(body);
    if (body.model === 'gateway') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { choices: [{ message: { content: '{"target":2}' } }] } }));
    } else { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: {"choices":[{"delta":{"content":"{\\"target\\":2}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(async () => { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); llm.resetStreamMode(); llm.resetStructuredMode(); });
  const cfg = config({ baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, model: 'gateway' });
  assert.equal((await call(cfg)).streamed, false); assert.equal(bodies.length, 1);
  assert.equal((await call(cfg)).streamed, false); assert.equal(bodies[1].stream, undefined);
  assert.equal((await call(cfg, { model: 'sse' })).streamed, true); assert.equal(bodies[2].stream, true);
  await call({ ...cfg, _capabilityRevision: 2 }); assert.equal(bodies[3].stream, true);
  assert.equal(bodies.length, 4);
});

test('API configuration epoch survives clones, changes through A → B → A and stays out of stored configuration', async t => {
  const dir = makeDataDir('capability-api'); let api; terminateAfter(t, () => api, dir);
  const made = makeApiIn(dir); api = made.api; await api._profileMigrationReady;
  const cfg = config(), first = api.aiConfig(cfg), same = api.aiConfig(cfg);
  assert.equal(first._capabilityRevision, same._capabilityRevision);
  const changed = api.aiConfig({ ...cfg, model: 'other' }), reverted = api.aiConfig(cfg);
  assert.ok(changed._capabilityRevision > first._capabilityRevision); assert.ok(reverted._capabilityRevision > changed._capabilityRevision);
  first.apiKey = 'MUTATED-FAKE'; assert.equal(same.apiKey, 'FAKE-KEY');
  assert.equal(api.config.get()._capabilityRevision, undefined);
});
