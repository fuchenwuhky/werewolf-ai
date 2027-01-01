'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../../../../src/ai/agent/decision/decision-evidence');
const Speech = require('../../../../src/ai/agent/speech-guard');
const corpus = require('../../../../scripts/eval/speech-contract');
const snapshots = require('../../../../scripts/eval/decision-contract');
const { Agent, CHEAP_RETRY_MAX_TOKENS, CHEAP_RETRY_HARD_CAP } = require('../../../../src/ai/agent/agent');
const { Game } = require('../../../../src/engine/game/game');
const { taskInstruction } = require('../../../../src/ai/agent/prompts/prompts');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { schemaFor } = require('../../../../src/ai/agent/prompts/schemas');
const { DecisionJournal, keyOf } = require('../../../../src/ai/context/journal');
const { validatePayload, _internals } = require('../../../../src/engine/phases/flow');
const { cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const log = { debug() {}, info() {}, warn() {}, error() {} };
const first = locale => {
  const f = snapshots.cases().find(item => item.name === `campaign-position2/${locale}`);
  // These source fixtures also contain a deliberately late event for snapshot tests.
  // A fresh Agent reads the real current game, so restore the pre-arrival starting point.
  f.g.events = f.g.events.filter(e => e.seq <= f.state.visibleUntilSeq); f.g.seq = f.state.visibleUntilSeq;
  return f;
};
const output = text => ({ text, intent: 'report', evidenceIds: [] });
const answer = value => ({ content: JSON.stringify(value), usage: { promptTokens: 20, completionTokens: 20, cachedTokens: 0 } });

test('104 hand-labelled bilingual assertions catch contradictions while preserving rebuttals, questions, history and legal bluffs', () => {
  const report = corpus.evaluate();
  assert.equal(report.total, 104); assert.equal(report.modelCalls, 0); assert.equal(report.mode, 'offline-explicit-assertions');
  assert.deepEqual(report.results.filter(r => !r.pass), []);
  const damaged = corpus.cases()[0]; damaged.expected = null;
  assert.equal(corpus.evaluate([damaged]).pass, false, 'a wrong human label must fail the harness');
});

test('fresh Chinese AI text enforces 320 code points without truncation; private tasks and human speech keep their own contracts', () => {
  const c = corpus.contract('first', 'zh-CN'), text = '甲'.repeat(Speech.MAX_ZH_CHARS);
  assert.equal(Speech.inspect(output(text), c), null);
  assert.equal(Speech.inspect(output(text + '乙'), c).code, 'speech_length');
  assert.equal(Speech.inspect(output('🦊'.repeat(320)), c), null, 'count Unicode code points, not UTF-16 units');
  assert.equal(Speech.inspect(output(text + '乙'), { ...c, task: 'wolf_chat' }), null);
  assert.equal(Speech.inspect({}, c), null);
  const f = first('zh-CN'); f.player.isHuman = true;
  assert.equal(validatePayload(f.req.task, output('甲'.repeat(400)), f.req, f.g, 2).ok, true);
});

test('bounded scanning and fresh schemas agree; old/direct schema callers are not silently changed', () => {
  const zh = corpus.contract('first', 'zh-CN'), en = corpus.contract('first', 'en-US');
  for (const task of E.PUBLIC_TASKS) {
    assert.equal(schemaFor(task, {}, { decisionEvidence: zh }).json_schema.schema.properties.text.maxLength, 320);
    assert.equal(schemaFor(task, {}, { decisionEvidence: en }).json_schema.schema.properties.text.maxLength, Speech.MAX_SCAN_CHARS);
  }
  assert.equal(schemaFor('speech').json_schema.schema.properties.text.maxLength, undefined);
  assert.equal(Speech.inspect(output('a'.repeat(Speech.MAX_SCAN_CHARS + 1)), en).code, 'speech_length');
});

test('a hidden or late check cannot authorize a Seer statement even if incorrectly supplied to the evidence builder', () => {
  const f = first('en-US'), cutoff = f.state.visibleUntilSeq;
  f.g.emit('seer_check', { actor: 1, visibleTo: [1], data: { target: 3, isWolf: false } });
  f.g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 3, isWolf: false } });
  const c = E.build(f.g, f.player, f.req, { visibleEvents: structuredClone(f.g.events), visibleUntilSeq: cutoff });
  assert.deepEqual(c.privateChecks.map(check => check.target), [4]);
  assert.equal(Speech.inspect(output('I checked Seat 3 last night and found a good result.'), c).code, 'false_private_check');
});

test('English and Chinese guard errors are localized and do not echo private results or model text', () => {
  for (const locale of ['zh-CN','en-US']) {
    const c = corpus.contract('first', locale), value = output(locale === 'en-US' ? 'I checked Seat 4 last night and found a wolf.' : '我昨晚验4号查杀。');
    const err = Speech.error(value, c);
    assert.equal(typeof err, 'string'); assert.doesNotMatch(err, /4|wolf|金水/);
    if (locale === 'en-US') assert.doesNotMatch(err, /\p{Script=Han}/u);
    else assert.match(err, /查验/);
  }
});

test('a visible earlier wolf conversation can support a historical reference, but is not a current public speech', () => {
  const g = new Game({ id: 'speech-private-reference', contentLocale: 'en-US', board: { wolf: 2, seer: 1, villager: 3 },
    players: Array.from({ length: 6 }, (_, i) => ({ name: `P${i+1}` })), seed: 9, logger: log });
  g.deal(); g.day = 1; g.phase = 'night'; const [player, peer] = g.players.filter(p => p.role === 'wolf');
  g.emit('wolf_propose', { actor: peer.seat, visibleTo: [player.seat, peer.seat], data: { text: 'A private prior suggestion.' } });
  g.phase = 'speech'; g.emit('phase', { data: { code: 'speech' } });
  const req = { task: 'speech', speechOrder: g.aliveSeats() }, c = E.build(g, player, req);
  assert.equal(Speech.inspect(output(`Seat ${peer.seat} stated a view earlier.`), c), null);
  assert.equal(Speech.inspect(output(`Seat ${peer.seat} already spoke this round.`), c).code, 'future_speaker');
  const other = E.build(g, g.players.find(p => p.role === 'villager'), req);
  assert.equal(other.previousSpeakers.includes(peer.seat), false);
});

test('English corrections include local precise feedback, but do not inject Chinese legacy errors or unchecked long diagnostics', () => {
  const f = first('en-US'), c = E.build(f.g, f.player, f.req);
  const prompt = feedback => taskInstruction(f.g, f.player, { ...f.req, _retryNote: 'legacy Chinese wrapper', _retryFeedback: feedback }, c);
  assert.match(prompt('Seat 3 has not spoken in this round.'), /Correction: Seat 3 has not spoken/);
  assert.doesNotMatch(prompt('尚未发言'), /Correction:|尚未发言/);
  assert.doesNotMatch(prompt('a'.repeat(301)), /Correction:/);
});

test('actual fresh Agent rejects a factually impossible assertion despite legal empty evidenceIds and low effort', async t => {
  for (const locale of ['zh-CN','en-US']) {
    const f = first(locale), calls = [];
    t.mock.method(llm, 'chatCompletion', async (_cfg, messages, opts) => { calls.push({ messages, opts }); return answer(output(locale === 'en-US' ? 'Seat 3 already spoke this round.' : '3号本轮已经发言。')); });
    const raw = await new Agent(f.player, f.g, { contextBudget: 12000, structuredOutput: 'off', effortPolicy: 'flat' }, log).decide(f.req);
    assert.equal(raw.evidenceIds.length, 0); assert.equal(validatePayload(f.req.task, raw, f.req, f.g, 2).code, 'AI_OUTPUT_EVIDENCE_INVALID');
    assert.equal(calls.length, 1); assert.equal(calls[0].opts.effort, 'low');
    assert.equal(f.g.events.filter(e => e.type === 'speech' && e.actor === 2).length, 0);
  }
});

test('a late public statement does not make the already-frozen natural-language assertion valid', async t => {
  const f = first('en-US'); let late;
  t.mock.method(llm, 'chatCompletion', async () => {
    late = f.g.emit('speech', { actor: 3, data: { context: 'sheriff', text: 'Just arrived.' } });
    return answer(output('Seat 3 already spoke this round.'));
  });
  const agent = new Agent(f.player, f.g, { contextBudget: 12000 }, log), raw = await agent.decide(f.req);
  assert.match(raw._evidenceError, /has not spoken/); assert.ok(agent.lastSeq < late.seq);
});

test('real flow corrects an explicit timeline contradiction once, sharing the existing deadline and cheap budget', async t => {
  const f = first('en-US'), calls = [], valid = 'Seat 3, explain your claim. I have not verified your role.';
  f.g.agentFactory = (p, g) => new Agent(p, g, { contextBudget: 12000, model: 'deepseek-fixture' }, log);
  t.mock.method(llm, 'chatCompletion', async (_cfg, messages, opts) => {
    calls.push({ messages, opts }); return answer(output(calls.length === 1 ? 'Seat 3 already spoke this round.' : valid));
  });
  const raw = await _internals.askValidated(f.g, 2, f.req, { fallback: () => ({ text: 'Fallback.' }) });
  assert.equal(raw.text, valid); assert.equal(calls.length, 2);
  assert.equal(calls[1].opts.maxTokens, CHEAP_RETRY_MAX_TOKENS); assert.equal(calls[1].opts.hardCap, CHEAP_RETRY_HARD_CAP);
  assert.equal(calls[1].opts.effort, 'none');
  assert.equal(calls[1].opts.requestBudget, calls[0].opts.requestBudget);
  assert.equal(calls[1].opts.deadlineAt > calls[0].opts.deadlineAt, true);
  assert.match(calls[1].messages[1].content, /has not spoken/);
  assert.equal(f.g.events.filter(e => e.type === 'speech' && e.actor === 2).length, 0);
  assert.equal(f.g.events.filter(e => e.type === 'llm_error' && !e.data.degraded).length, 1);
});

test('repeated contradictions end in an explicit fallback, not unbounded model calls or an invalid speech', async t => {
  const f = first('en-US'); let calls = 0;
  f.g.agentFactory = (p, g) => new Agent(p, g, { contextBudget: 12000 }, log);
  t.mock.method(llm, 'chatCompletion', async () => { calls++; return answer(output('Seat 3 already spoke this round.')); });
  const result = await _internals.askValidated(f.g, 2, f.req, { fallback: () => ({ text: 'Fallback.' }), maxRetries: 9 });
  assert.equal(calls, 2); assert.equal(result.degraded, true); assert.doesNotMatch(result.text, /already spoke/);
  assert.equal(f.g.events.filter(e => e.type === 'ai_status' && e.data.status === 'degraded').length, 1);
});

test('real speechPhase commits only corrected speech; schema-valid future prose never reaches the public event stream', async t => {
  const f = first('en-US'), bad = 'Seat 4 already spoke this round.', good = 'Seat 4, explain your claim. I have not verified your role.';
  f.g.players.forEach(p => { p.isHuman = false; }); f.g.player(2).isSheriff = true;
  let speaker3Calls = 0;
  f.g.agentFactory = (p, g) => new Agent(p, g, { contextBudget: 12000 }, log);
  t.mock.method(llm, 'chatCompletion', async (_cfg, _messages, opts) => {
    if (opts.meta.task === 'direction') return answer({ direction: 'cw' });
    if (opts.meta.task === 'explode_check') return answer({ explode: false, target: 0 });
    if (opts.meta.task === 'speech') {
      opts.onStart(); opts.onDelta({ content: bad, reasoning: 'GOD_ONLY' });
      assert.equal(f.g.liveFor(5).text, ''); assert.equal(f.g.liveFor(5).reasoning, undefined);
      return answer(output(opts.meta.seat === 3 && ++speaker3Calls === 1 ? bad : good));
    }
    throw Error('Unexpected task: ' + opts.meta.task);
  });
  assert.equal(await _internals.speechPhase(f.g), 'ok');
  const speeches = f.g.events.filter(e => e.type === 'speech' && e.data.context === 'day');
  assert.equal(speeches.length, 6); assert.equal(speaker3Calls, 2);
  assert.equal(speeches.some(e => e.data.text === bad), false); assert.equal(speeches[0].data.text, good);
  assert.equal(f.g.live, null);
});

test('Chinese overlength speech takes one complete rewrite rather than silently clipping the model answer', async t => {
  const f = first('zh-CN'), short = '我暂不公开结果，请3号先说明判断依据。'; let calls = 0;
  f.g.agentFactory = (p, g) => new Agent(p, g, { contextBudget: 12000 }, log);
  t.mock.method(llm, 'chatCompletion', async () => answer(output(++calls === 1 ? '甲'.repeat(321) : short)));
  const result = await _internals.askValidated(f.g, 2, f.req);
  assert.equal(result.text, short); assert.equal(calls, 2);
});

test('disk-backed explicitly committed replies replay verbatim without applying new prose rules or making any provider call', async t => {
  const f = first('en-US'), intended = path.resolve(os.tmpdir()), dir = fs.mkdtempSync(path.join(intended, 'ww-b1ad-journal-'));
  assert.equal(path.dirname(path.resolve(dir)), intended); assert.equal(path.basename(dir).startsWith('ww-b1ad-journal-'), true);
  cleanupAfter(t, dir);
  const payload = { text: 'Seat 3 already spoke this round.' }, key = keyOf({ gameId: f.g.id, day: f.g.day, phase: f.g.phase,
    seq: f.g.seq, seat: 2, task: f.req.task, contentLocale: f.g.contentLocale });
  // Unlike legacy p1 rows, this fixture has an explicit acceptance proof.
  const saved = new DecisionJournal(dir);
  saved.record(f.g.id, key, { payload, promptHash: 'old-template', usage: { promptTokens: 40 }, compatibility: require('../../../../src/ai/context/journal').contractOf(f.g, 'old-template') });
  saved.commit(f.g.id, key);
  let calls = 0; t.mock.method(llm, 'chatCompletion', async () => { calls++; throw Error('Paid history must not be regenerated'); });
  const journal = new DecisionJournal(dir), result = await new Agent(f.player, f.g, { contextBudget: 100 }, log, null, journal).decide(f.req);
  assert.deepEqual(result, payload); assert.equal(calls, 0); assert.equal(journal.stats.hits, 1);
});

test('new journal entries identify the speech-guard version independently of the old stable paid-history key', async t => {
  const f = first('en-US'); let meta;
  t.mock.method(llm, 'chatCompletion', async () => answer(output('Seat 3, explain your claim.')));
  const agent = new Agent(f.player, f.g, { contextBudget: 12000 }, log);
  agent._jwrite = (_key, _payload, _usage, _hash, saved) => { meta = saved; };
  await agent.decide(f.req);
  assert.equal(meta.speechGuardVersion, Speech.VERSION); assert.equal(meta.evidenceVersion, E.VERSION);
});
