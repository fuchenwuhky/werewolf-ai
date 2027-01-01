'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../../../../src/ai/agent/decision/decision-evidence');
const fixtures = require('../../../../scripts/eval/decision-contract');
const { Agent, CHEAP_RETRY_MAX_TOKENS, CHEAP_RETRY_HARD_CAP } = require('../../../../src/ai/agent/agent');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { schemaFor } = require('../../../../src/ai/agent/prompts/schemas');
const context = require('../../../../src/ai/context/context');
const requestWindow = require('../../../../src/ai/scheduling/budgets/request-budget');
const { buildSystemPrompt, taskInstruction } = require('../../../../src/ai/agent/prompts/prompts');
const { _internals, validatePayload } = require('../../../../src/engine/phases/flow');
const log = { debug() {}, info() {}, warn() {}, error() {} };
const first = locale => fixtures.cases().find(f => f.name === `campaign-position2/${locale || 'zh-CN'}`);
const output = (evidenceIds = [], intent = 'question') => ({ text: 'Seat 3, explain your claim. I have not verified your role.', intent, evidenceIds });
const answer = value => ({ content: JSON.stringify(value), usage: { promptTokens: 20, completionTokens: 20, cachedTokens: 0 } });

test('fixed snapshots cover both languages and actual turn/visibility/schema rules without a provider', () => {
  const report = fixtures.evaluate();
  assert.equal(report.total, 16); assert.equal(report.modelCalls, 0); assert.equal(report.pass, true);
  for (const row of report.results) assert.equal(row.pass, true, row.name);
  const damaged = first(); damaged.expected.said = [3];
  assert.equal(fixtures.evaluate([damaged]).pass, false, 'the harness must fail an incorrect turn expectation');
});

test('typed records distinguish an unverified claim from a witnessed statement and a private check', () => {
  const f = first(), c = E.build(f.g, f.player, f.req, f.state);
  const claim = c.records.find(r => r.type === 'claim'), check = c.records.find(r => r.type === 'seer_check');
  assert.equal(claim.category, 'unverified_claim'); assert.equal(claim.scope, 'public');
  assert.deepEqual(claim.claim, { kind: 'seer', subject: 0, value: 'self' }); assert.equal('verifiedBy' in claim, false);
  assert.equal(check.category, 'private_result'); assert.equal(check.scope, 'private'); assert.deepEqual(check.check, { target: 4, result: 'good' });
  const other = E.build(f.g, f.g.player(3), f.req);
  assert.equal(other.records.some(r => r.type === 'seer_check'), false);
});

test('even an incorrectly supplied raw list is visibility-filtered; hidden payload, notes and cause never enter the index', () => {
  const f = first(); f.g.privateNotes = 'PRIVATE_NOTES';
  f.g.emit('deaths', { data: { deaths: [{ seat: 5, cause: 'SECRET_CAUSE', role: 'SECRET_ROLE' }] } });
  const c = E.build(f.g, f.player, f.req, { visibleEvents: structuredClone(f.g.events) });
  const text = JSON.stringify(c);
  assert.doesNotMatch(text, /HIDDEN_SENTINEL|REASONING_SENTINEL|PRIVATE_NOTES|SECRET_CAUSE|SECRET_ROLE/);
  assert.deepEqual(c.records.find(r => r.type === 'deaths').seats, [5]);
});

test('only indexed integer citations are accepted; duplicate, hidden, future, omitted and invented support is rejected', () => {
  const f = fixtures.cases().find(f => f.name === 'long-history/en-US'), c = E.build(f.g, f.player, f.req, f.state);
  assert.equal(c.records.length, E.MAX_RECORDS); assert.ok(c.omitted > 0);
  const id = c.records[c.records.length - 1].id;
  assert.equal(E.validate(output([id]), c), null); assert.equal(E.validate(output([], 'conceal'), c), null);
  for (const ids of [[id,id], [String(id)], [null], [99999], ...f.invalidIds.map(id => [id]), Array(7).fill(id)]) assert.match(E.validate(output(ids), c), /IDs|evidenceIds/);
  const omitted = f.state.visibleEvents.find(e => !c.records.some(r => r.id === e.seq));
  assert.match(E.validate(output([omitted.seq]), c), /omitted/);
  assert.match(E.validate({ text: 'Missing fields.' }, c), /intent/);
  assert.match(E.validate({ intent: 'question' }, c), /evidenceIds/);
  assert.equal(E.validate({}, { ...c, task: 'vote' }), null, 'micro actions do not acquire extra text fields');
});

test('actual fresh Agent enforces the same frozen index in prompt, schema and post-validation, including JSON/off mode', async t => {
  const f = first('en-US'), calls = [];
  t.mock.method(llm, 'chatCompletion', async (_cfg, messages, opts) => { calls.push({ messages, opts }); return answer(output([f.invalidIds[0]])); });
  const agent = new Agent(f.player, f.g, { contextBudget: 12000, structuredOutput: 'off' }, log);
  const raw = await agent.decide(f.req);
  assert.match(raw._evidenceError, /hidden, future or omitted/);
  assert.equal(validatePayload(f.req.task, raw, f.req, f.g, 2).code, 'AI_OUTPUT_EVIDENCE_INVALID');
  const schema = calls[0].opts.responseFormat.json_schema.schema;
  assert.ok(schema.required.includes('intent')); assert.ok(schema.required.includes('evidenceIds'));
  assert.equal(schema.properties.evidenceIds.items.enum.includes(f.invalidIds[0]), false);
  assert.match(calls[0].messages[1].content, /authorized cutoff seq/);
  assert.equal(calls.length, 1); assert.equal(f.g.events.some(e => e.type === 'speech' && e.actor === 2), false);
});

test('generated citation cannot become valid because its event arrives while the model is running', async t => {
  const f = first('en-US'); let late;
  t.mock.method(llm, 'chatCompletion', async () => { late = f.g.emit('speech', { actor: 3, data: { context: 'sheriff', text: 'LATE_SUPPORT' } }); return answer(output([late.seq])); });
  const agent = new Agent(f.player, f.g, { contextBudget: 12000 }, log), raw = await agent.decide(f.req);
  assert.match(raw._evidenceError, /future/); assert.ok(agent.lastSeq < late.seq); assert.doesNotMatch(agent.lastContextText, /LATE_SUPPORT/);
});

test('real flow rejects invalid support, makes one bounded cheap correction, and does not commit the rejected speech', async t => {
  const f = first('en-US'), calls = [];
  f.g.agentFactory = (p, g) => new Agent(p, g, { contextBudget: 12000 }, log);
  t.mock.method(llm, 'chatCompletion', async (_cfg, messages, opts) => { calls.push({ messages, opts }); return answer(calls.length === 1 ? output([99999]) : output()); });
  const result = await _internals.askValidated(f.g, 2, f.req, { fallback: () => ({ text: 'Fallback.' }) });
  assert.equal(result.text, output().text); assert.equal(result.degraded, undefined); assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.maxTokens, CHEAP_RETRY_MAX_TOKENS); assert.equal(calls[1].opts.hardCap, CHEAP_RETRY_HARD_CAP);
  assert.equal(calls[1].opts.requestBudget, calls[0].opts.requestBudget);
  assert.match(calls[1].messages[1].content, /failed validation/);
  assert.equal(f.g.events.filter(e => e.type === 'speech' && e.actor === 2).length, 0);
  assert.equal(f.g.events.filter(e => e.type === 'llm_error' && !e.data.transport).length, 1);
});

test('both-language public streams are withheld before evidence validation; reasoning stays god-only', async t => {
  for (const locale of ['zh-CN','en-US']) {
    const f = first(locale);
    t.mock.method(llm, 'chatCompletion', async (_cfg, _messages, opts) => {
      opts.onStart(); opts.onDelta({ content: '{"text":"UNCHECKED_PUBLIC', reasoning: 'PRIVATE_REASONING' });
      assert.equal(f.g.liveFor(3).text, ''); assert.equal(f.g.liveFor(3).reasoning, undefined);
      assert.equal(f.g.liveFor('god').reasoning, 'PRIVATE_REASONING'); return answer(output());
    });
    const raw = await new Agent(f.player, f.g, { contextBudget: 12000 }, log).decide(f.req);
    assert.equal(raw._evidenceError, undefined); assert.equal(f.g.live, null);
  }
});

test('old paid journal decisions remain byte-for-byte replayable with zero calls despite new required metadata', async t => {
  const f = first(), payload = { text: '旧的已付费演讲。' }; let calls = 0;
  t.mock.method(llm, 'chatCompletion', async () => { calls++; throw Error('Unexpected provider'); });
  const agent = new Agent(f.player, f.g, { contextBudget: 100 }, log); agent.journal = { lookup: () => ({ payload }) };
  assert.equal(await agent.decide(f.req), payload); assert.equal(calls, 0);
});

test('journal metadata records evidence/rule versions and the original turn, not a later phase', async t => {
  const f = first('en-US'); let saved;
  t.mock.method(llm, 'chatCompletion', async () => { f.g.phase = 'night'; return answer(output()); });
  const agent = new Agent(f.player, f.g, { contextBudget: 12000 }, log); agent._jwrite = (_k, _p, _u, _h, meta) => { saved = meta; };
  await agent.decide(f.req);
  assert.equal(saved.phase, 'sheriff'); assert.equal(saved.evidenceVersion, E.VERSION);
  assert.equal(saved.rulesetId, f.g.rulesetId); assert.equal(saved.rulesDigest, f.g.rulesDigest);
});

test('trimmed context preserves the exact supplied contract rather than rereading future round speakers', () => {
  const f = first(), contract = E.build(f.g, f.player, f.req, f.state);
  f.g.emit('speech', { actor: 5, data: { text: 'LATE_SPEAKER', context: 'sheriff' } });
  const out = context.trimToBudget(f.g, f.player, f.req, { ...f.state, decisionEvidence: contract }, 5000);
  assert.match(out.text, /本轮已发言：1号。/); assert.doesNotMatch(out.text, /LATE_SPEAKER/);
  assert.deepEqual(schemaFor(f.req.task, f.req, { decisionEvidence: contract }).json_schema.schema.properties.evidenceIds.items.enum, contract.records.map(r => r.id));
});

test('reflection suspicion is displayed as fallible belief, never under the private facts heading', () => {
  const f = first(), ledger = context.aggregate(f.g, f.player, f.state);
  const text = context.renderSnapshot(f.g, f.player, ledger, f.req, 0, { 4: 100 });
  assert.match(text, /你当前的信念（可错，不是引擎事实或私密查验/);
  assert.doesNotMatch(text.slice(text.indexOf('你确知（私密）'), text.indexOf('你当前的信念')), /4号\+100/);
  assert.match(text, /4号\+100/);
});

test('required evidence/private facts and minimum speech output cannot be silently squeezed into a small window', async t => {
  const f = first(), contract = E.build(f.g, f.player, f.req, f.state);
  const state = { ...f.state, decisionEvidence: contract, digests: new Map(), transcriptDays: [1] };
  const format = schemaFor(f.req.task, f.req, { aliveSeats: f.g.aliveSeats(), seat: f.player.seat, decisionEvidence: contract });
  const system = requestWindow.messageTokens([{ role: 'system', content: buildSystemPrompt(f.g, f.player, '') }, { role: 'user', content: '' }]);
  // Leave less than the 512-token public-output floor, before even reserving safety.
  const budget = system + requestWindow.schemaTokens(format) + context.minimumTokens(f.g, f.player, f.req, state) + 511;
  let calls = 0;
  t.mock.method(llm, 'chatCompletion', async () => { calls++; return answer(output()); });
  const agent = new Agent(f.player, f.g, { contextBudget: budget }, log);
  await assert.rejects(() => agent.decide(f.req), { code: 'LLM_CONTEXT_BUDGET', local: true });
  assert.equal(calls, 0); assert.equal(f.g.live, null); assert.equal(agent.lastSectionTokens.overBudget, true);
  assert.match(agent.lastContextText, /本轮时间与证据边界/);
  assert.match(agent.lastContextText, /你确知（私密）/);
});

test('every public speech example in both languages includes the required intent and evidence fields', () => {
  for (const locale of ['zh-CN', 'en-US']) for (const task of E.PUBLIC_TASKS) {
    const f = first(locale), req = { ...f.req, task, canExplode: false };
    const c = E.build(f.g, f.player, req, f.state);
    const prompt = taskInstruction(f.g, f.player, req, c);
    const examples = [...prompt.matchAll(/\{[^{}]*"text"[^{}]*\}/g)].map(match => JSON.parse(match[0]));
    assert.ok(examples.length, locale + '/' + task);
    for (const value of examples) assert.equal(E.validate(value, c), null, locale + '/' + task);
  }
  const f = first(), prompt = taskInstruction(f.g, f.player, { task: 'wolf_propose' });
  assert.equal(prompt.includes('evidenceIds'), false, 'private micro decisions do not acquire public speech metadata');
});
