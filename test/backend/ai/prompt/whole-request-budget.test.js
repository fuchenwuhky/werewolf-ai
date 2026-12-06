'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../../../../src/ai/scheduling/budgets/request-budget');
const context = require('../../../../src/ai/context/context');
const { selectMemory } = require('../../../../src/ai/context/memory');
const { Game } = require('../../../../src/engine/game/game');
const { Agent } = require('../../../../src/ai/agent/agent');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { LlmScheduler } = require('../../../../src/ai/scheduling/scheduler');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const cfg = { baseUrl: 'http://fixture.invalid/v1', apiKey: 'FAKE-BUDGET-KEY', model: 'fixture', retries: 0, contextBudget: 6000, maxTokens: 8000, cacheControl: true };
const completion = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"text":"A verified statement."}' } }] }), { headers: { 'Content-Type': 'application/json' } });
function fixture() {
  const g = new Game({ id: 'whole-budget', board: { wolf: 1, seer: 1, villager: 4 }, players: Array.from({ length: 6 }, (_, i) => ({ name: 'P' + (i + 1) })), logger: silent });
  g.deal(); g.day = 1; g.phase = 'speech'; g.player(2).role = 'seer';
  return { g, agent: new Agent(g.player(2), g, cfg, silent) };
}
function fake(t, fn) { const previous = global.fetch; global.fetch = fn; llm.resetStreamMode(); llm.resetStructuredMode();
  t.after(() => { global.fetch = previous; llm.resetStreamMode(); llm.resetStructuredMode(); }); }

test('whole window includes cache-marked system, schema, message envelope, output reserve and safety', () => {
  const systemMessage = { role: 'system', content: [{ type: 'text', text: '身份边界'.repeat(100), cache_control: { type: 'ephemeral' } }] };
  const responseFormat = { type: 'json_schema', json_schema: { schema: { enum: [1, 2, 3] } } };
  const allocation = B.allocate({ limit: 3000, systemMessage, responseFormat, minimumInput: 200, maxTokens: 2000, hardCap: 10000 });
  assert.ok(allocation.system > 400); assert.ok(allocation.schema > 0); assert.equal(allocation.safety, 240);
  assert.equal(allocation.output, 1050); assert.equal(allocation.impossible, false);
  const measured = B.measure({ limit: 3000, messages: [systemMessage, { role: 'user', content: 'a'.repeat(allocation.userBudget * 4) }], responseFormat, output: allocation.output });
  assert.equal(measured.withinBudget, true); assert.equal(measured.total, 3000);
});

test('actual Agent request keeps critical private facts, removes whole oversized events, and fits the whole configured budget', async t => {
  let body, calls = 0; fake(t, async (_url, options) => { calls++; body = JSON.parse(options.body); return completion(); });
  const { g, agent } = fixture();
  g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 4, isWolf: true } });
  for (let i = 0; i < 20; i++) g.emit('speech', { actor: 3, data: { text: `FULL_START_${i}` + '长证词'.repeat(150) + `FULL_END_${i}`, context: 'day' } });
  g.emit('speech', { actor: 3, data: { text: 'LATEST_SHORT_COMPLETE', context: 'day' } });
  agent.digests.set(0, '旧推测'.repeat(1000));
  await agent.decide({ task: 'speech' });
  const measured = B.measure({ limit: cfg.contextBudget, messages: body.messages, responseFormat: body.response_format, output: agent.lastPlan.hardCap });
  assert.equal(calls, 1); assert.equal(measured.withinBudget, true); assert.ok(agent.lastSectionTokens.total <= cfg.contextBudget);
  assert.ok(body.max_tokens <= agent.lastPlan.hardCap); assert.ok(agent.lastSectionTokens.system > 0 && agent.lastSectionTokens.schema > 0);
  const text = body.messages[1].content; assert.match(text, /验 4号：狼人/); assert.match(text, /LATEST_SHORT_COMPLETE/);
  for (let i = 0; i < 20; i++) assert.equal(text.includes(`FULL_START_${i}`), text.includes(`FULL_END_${i}`), 'no half event ' + i);
  assert.ok(agent.lastMemory.omitted > 0);
});

test('required identity and legal actions cannot fit: no fetch, no cursor advance, explicit overflow telemetry', async t => {
  let calls = 0; fake(t, async () => { calls++; return completion(); }); const { agent } = fixture();
  agent.llmCfg = { ...cfg, contextBudget: 200 }; agent.messages[0].content = '必需身份与规则'.repeat(2000);
  await assert.rejects(agent.decide({ task: 'speech' }), e => e.code === 'LLM_CONTEXT_BUDGET' && e.local && !e.retryable);
  assert.equal(calls, 0); assert.equal(agent.lastSeq, 0); assert.equal(agent.turns, 0); assert.equal(agent.lastSectionTokens.overBudget, true);
});

test('stricter current budgets do not invalidate previously paid journal decisions', async t => {
  let calls = 0; fake(t, async () => { calls++; return completion(); }); const { agent } = fixture();
  const payload = { text: 'Already paid and committed.' }; agent.journal = { lookup: () => ({ payload }) };
  agent.llmCfg = { ...cfg, contextBudget: 100 }; agent.messages[0].content = 'REQUIRED'.repeat(10000);
  assert.equal(await agent.decide({ task: 'speech' }), payload); assert.equal(calls, 0); assert.equal(agent.turns, 1);
});

test('reflection/lesson-style requests are guarded before queueing; a call cannot enlarge the configured window', async t => {
  let calls = 0; fake(t, async () => { calls++; return completion(); }); const scheduler = new LlmScheduler();
  const messages = [{ role: 'user', content: 'R'.repeat(24000) }];
  await assert.rejects(llm.chatCompletion(cfg, messages, { scheduler, maxTokens: 2000, hardCap: 2000, contextBudget: 100000 }), e => e.code === 'LLM_CONTEXT_BUDGET');
  assert.equal(calls, 0); assert.equal(scheduler.busy, false);
});

test('output escalation is clamped to remaining whole-window capacity on every physical request', async t => {
  const bodies = []; fake(t, async (_url, options) => { const body = JSON.parse(options.body); bodies.push(body);
    return bodies.length === 1 ? new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] }), { headers: { 'Content-Type': 'application/json' } }) : completion(); });
  const local = { ...cfg, contextBudget: 4000, maxTokens: 1000, retries: 1 };
  const messages = [{ role: 'user', content: 'X'.repeat(8192) }];
  await llm.chatCompletion(local, messages, { scheduler: new LlmScheduler() }); assert.equal(bodies.length, 2);
  for (const body of bodies) assert.equal(B.measure({ limit: 4000, messages: body.messages, responseFormat: body.response_format, output: body.max_tokens }).withinBudget, true);
  assert.ok(bodies[1].max_tokens > bodies[0].max_tokens); assert.ok(bodies[1].max_tokens < 2000);
});

test('transcript selection keeps whole multiline events and spotlight boundaries, never a suffix of an oversized event', () => {
  const { g } = fixture();
  g.emit('speech', { actor: 3, data: { text: 'A_SHORT_WHOLE\nSECOND_LINE', context: 'day' } });
  g.emit('speech', { actor: 3, data: { text: 'TOO_BIG_START' + 'Z'.repeat(9000) + 'TOO_BIG_END', context: 'day' } });
  const out = context.trimTranscript(g, context.aggregate(g, g.player(2)), [1], 250);
  assert.match(out.text, /A_SHORT_WHOLE\nSECOND_LINE/); assert.doesNotMatch(out.text, /TOO_BIG_START|TOO_BIG_END/);
  assert.equal(out.kept, 1); assert.ok(context.estimateTokens(out.text) <= 250); assert.match(out.text, /没有截断发言/);
});

test('strict retrieved memory may omit an oversized top entry but never exceed its allocation or cut a sentence', () => {
  const digests = new Map([[1, 'HUGE_START' + '庞大纪要'.repeat(1000) + 'HUGE_END'], [2, 'SHORT_COMPLETE']]);
  const out = selectMemory(digests, { nowDay: 3, budgetTokens: 220, strictBudget: true });
  assert.ok(out.tokens <= 220); assert.doesNotMatch(out.text, /HUGE_START|HUGE_END/); assert.match(out.text, /SHORT_COMPLETE/);
  assert.equal(out.omitted, 1); const empty = selectMemory(digests, { nowDay: 3, budgetTokens: 0, strictBudget: true });
  assert.equal(empty.text, ''); assert.equal(empty.kept, 0); assert.equal(empty.omitted, empty.total);
});

test('tiny and normal user allocations either truly fit or explicitly report the untouched mandatory floor', () => {
  const { g } = fixture(); for (let i = 0; i < 30; i++) g.emit('speech', { actor: 3, data: { text: 'TOKEN_START_' + i + '证词'.repeat(30) + '_TOKEN_END_' + i, context: 'day' } });
  for (const budget of [0, 300, 900, 1600, 4000]) {
    const out = context.trimToBudget(g, g.player(2), { task: 'speech' }, { digests: new Map(), lastSeq: 0 }, budget);
    assert.equal(out.overBudget, out.tokens > budget); if (out.overBudget) assert.ok(out.minimumTokens > budget);
    assert.match(out.text, /局面快照/); assert.match(out.text, /当前任务/);
    for (let i = 0; i < 30; i++) assert.equal(out.text.includes('TOKEN_START_' + i), out.text.includes('_TOKEN_END_' + i));
  }
});
