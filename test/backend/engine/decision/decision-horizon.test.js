'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../../../../src/engine/game/game');
const { Agent } = require('../../../../src/ai/agent/agent');
const llm = require('../../../../src/ai/gateway/llm/llm');
const context = require('../../../../src/ai/context/context');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
function fixture() {
  const g = new Game({ id: 'horizon-fixture', board: { wolf: 1, seer: 1, villager: 2 }, players: Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}` })), logger: silent });
  g.deal(); g.day = 1; g.phase = 'speech';
  return { g, agent: new Agent(g.player(2), g, { baseUrl: 'http://fixture.invalid', apiKey: 'FAKE', model: 'fixture', contextBudget: 12000 }, silent) };
}
const answer = () => ({ content: '{"text":"My turn.","intent":"question","evidenceIds":[]}', usage: { promptTokens: 10, cachedTokens: 0, completionTokens: 5 } });

test('events during a queued/generated decision remain new next time; invisible/private notes never enter prompts', async t => {
  const { g, agent } = fixture(), old = llm.chatCompletion, calls = []; let release;
  llm.chatCompletion = async (_cfg, messages) => { calls.push(messages[1].content); return calls.length === 1 ? new Promise(resolve => { release = () => resolve(answer()); }) : answer(); };
  t.after(() => { llm.chatCompletion = old; });
  g.emit('speech', { actor: 1, data: { text: 'EARLY_PUBLIC', context: 'day' } });
  g.emit('wolf_propose', { actor: 3, visibleTo: [3], data: { text: 'SECRET_OTHER_PLAYER' } });
  g.privateNotes = { 1: 'PRIVATE_NOTE_SENTINEL' };
  const before = Math.max(...g.visibleEvents(2, 0).map(e => e.seq));
  const decision = agent.decide({ task: 'speech' });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  g.emit('speech', { actor: 1, data: { text: 'LATE_PUBLIC', context: 'day' } });
  const late = g.seq;
  g.emit('wolf_propose', { actor: 3, visibleTo: [3], data: { text: 'LATE_SECRET' } });
  release(); await decision;
  assert.equal(agent.lastSeq, before, 'not the latest seq when the model returns');
  assert.match(calls[0], /EARLY_PUBLIC/); assert.doesNotMatch(calls[0], /LATE_PUBLIC|SECRET_OTHER_PLAYER|LATE_SECRET|PRIVATE_NOTE_SENTINEL/);
  await agent.decide({ task: 'speech' });
  assert.equal(agent.lastSeq, late); assert.match(calls[1], /◆[^\n]*LATE_PUBLIC/);
  assert.doesNotMatch(calls[1], /◆[^\n]*EARLY_PUBLIC|SECRET_OTHER_PLAYER|LATE_SECRET|PRIVATE_NOTE_SENTINEL/);
});

test('frozen context aggregation respects the visible seq bound and copies mutable events', () => {
  const { g, agent } = fixture();
  g.emit('speech', { actor: 1, data: { text: 'FROZEN_PUBLIC', context: 'day' } });
  const visibleEvents = structuredClone(g.visibleEvents(2, 0)), visibleUntilSeq = g.seq;
  g.events[g.events.length - 1].data.text = 'MUTATED_AFTER_SNAPSHOT';
  g.emit('speech', { actor: 1, data: { text: 'AFTER_CUTOFF', context: 'day' } });
  const built = context.assemble(g, agent.player, { task: 'speech' }, { digests: new Map(), visibleEvents, visibleUntilSeq });
  assert.match(built.text, /FROZEN_PUBLIC/); assert.doesNotMatch(built.text, /MUTATED_AFTER_SNAPSHOT|AFTER_CUTOFF/);
  const bounded = context.aggregate(g, agent.player, { visibleUntilSeq });
  assert.equal(bounded.events.some(e => e.data.text === 'AFTER_CUTOFF'), false);
});

test('journal hit only advances to the frozen horizon; committed payload and metadata are preserved', async t => {
  const { g, agent } = fixture(), old = llm.chatCompletion; const payload = { text: 'Paid committed speech.' };
  llm.chatCompletion = async () => { throw Error('journal hit must not call a model'); }; t.after(() => { llm.chatCompletion = old; });
  g.emit('speech', { actor: 1, data: { text: 'BEFORE_HIT', context: 'day' } }); const before = g.seq;
  agent.journal = { lookup() { g.emit('speech', { actor: 1, data: { text: 'DURING_HIT', context: 'day' } }); return { payload, meta: { visibleUntilSeq: before } }; } };
  assert.equal(await agent.decide({ task: 'speech' }), payload); assert.equal(agent.lastSeq, before); assert.equal(agent.turns, 1);
});

test('failed or cancelled generation leaves the cursor unchanged and records no decision journal', async t => {
  const { g, agent } = fixture(), old = llm.chatCompletion; let writes = 0;
  llm.chatCompletion = async () => { g.emit('speech', { actor: 1, data: { text: 'AFTER_FAILED_REQUEST', context: 'day' } }); throw Error('fixture transport failure'); };
  t.after(() => { llm.chatCompletion = old; }); agent._jwrite = () => { writes++; };
  await assert.rejects(agent.decide({ task: 'speech' }), /fixture transport failure/);
  assert.equal(agent.lastSeq, 0); assert.equal(agent.turns, 0); assert.equal(writes, 0); assert.equal(g.live, null);
});

test('journal metadata records the original horizon even when new events arrive during generation', async t => {
  const { g, agent } = fixture(), old = llm.chatCompletion; let record;
  g.emit('speech', { actor: 1, data: { text: 'BEFORE_RECORD', context: 'day' } }); const before = g.seq;
  llm.chatCompletion = async () => { g.emit('speech', { actor: 1, data: { text: 'AFTER_RECORD', context: 'day' } }); return answer(); };
  t.after(() => { llm.chatCompletion = old; }); agent._jwrite = (_key, _payload, _usage, _hash, meta) => { record = meta; };
  await agent.decide({ task: 'speech' }); assert.equal(record.visibleUntilSeq, before); assert.equal(agent.lastSeq, before);
});
