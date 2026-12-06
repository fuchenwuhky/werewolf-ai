'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { RequestLedger, RequestLedgerStore, accountingFor, initial, valid, RECENT_LIMIT } = require('../../../../src/ai/accounting/request-ledger');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { Agent } = require('../../../../src/ai/agent/agent');
const { Game } = require('../../../../src/engine/game/game');
const { DecisionJournal } = require('../../../../src/ai/context/journal');
const { LlmScheduler } = require('../../../../src/ai/scheduling/scheduler');
const { generateCoachReview } = require('../../../../src/ai/agent/persona/coach');
const { reviewFacts } = require('../../../../src/engine/resolution/review');
const { makeDataDir, cleanupAfter, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const B = require('../../../../src/ai/scheduling/budgets/request-budget');
const { estimateTokens } = require('../../../../src/ai/accounting/tokens');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const cfg = { baseUrl: 'http://fixture.invalid/v1', model: 'fixture', apiKey: 'FAKE-LEDGER-KEY', retries: 0, maxTokens: 1000, maxCallsPerGame: 400 };
const messages = [{ role: 'user', content: 'Known public facts.' }];
const format = { type: 'json_schema', json_schema: { name: 'fixture', schema: { type: 'object' } } };
const json = (content = '{"text":"A complete statement."}', usage = { prompt_tokens: 30, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 10 } }, finish = 'stop') => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }], usage }), { headers: { 'Content-Type': 'application/json' } });
function game(id = 'ledger-fixture') {
  const g = new Game({ id, board: { wolf: 1, seer: 1, villager: 2 }, players: Array.from({ length: 4 }, (_, i) => ({ name: 'P' + (i + 1) })), logger: silent });
  g.deal(); g.started = true; g.day = 1; g.phase = 'speech'; return g;
}
function storage(t, io) { const dir = cleanupAfter(t, makeDataDir('request-ledger')); return new RequestLedgerStore(path.join(dir, 'saves', 'request-ledger'), io ? { io } : {}); }
function fake(t, handle) { const old = global.fetch; global.fetch = handle; llm.resetStreamMode(); llm.resetStructuredMode();
  t.after(() => { global.fetch = old; llm.resetStreamMode(); llm.resetStructuredMode(); }); }
function call(g, store, options = {}, config = cfg, kind = 'decision') {
  return llm.chatCompletion(config, messages, { scheduler: new LlmScheduler(), meta: { seat: 1 }, accounting: accountingFor(g, config, store, kind), ...options });
}

test('durable reservation exists before dispatch; settlement is idempotent, bounded and secret-free', t => {
  const store = storage(t), g = game('PRIVATE-GAME-ID'), ledger = store.forGame(g);
  const id = ledger.begin({ kind: 'reflection', seat: 2 }, 400);
  const persisted = store.read(g.id); assert.equal(persisted.requests, 1); assert.equal(persisted.pending[0].sent, false);
  ledger.sent(id); ledger.sent(id);
  const usage = { promptTokens: 30, cachedTokens: 10, completionTokens: 12, estimated: false };
  ledger.settle(id, { status: 'success', usage }); ledger.settle(id, { status: 'failed', usage });
  assert.equal(ledger.state.sentRequests, 1); assert.equal(ledger.state.succeeded, 1); assert.equal(ledger.state.failed, 0);
  assert.deepEqual(ledger.state.reported, { promptTokens: 30, cachedTokens: 10, completionTokens: 12 });
  for (let i = 0; i < 105; i++) { const request = ledger.begin({ kind: 'coach', seat: 1 }); ledger.sent(request); ledger.settle(request); }
  assert.equal(ledger.state.recent.length, RECENT_LIMIT); assert.equal(valid(ledger.state), true);
  const raw = fs.readFileSync(store.file(g.id), 'utf8');
  for (const secret of ['PRIVATE-GAME-ID', 'FAKE-LEDGER-KEY', 'fixture.invalid', 'Known public facts.', 'A complete statement.']) assert.equal(raw.includes(secret), false);
});

test('restart uses independent latest ledger, not an old match anchor; legacy is only a lower bound', t => {
  const store = storage(t), old = game(); old.llmStats.calls = 2; old.llmStats.compressions = 1;
  const ledger = store.forGame(old); assert.equal(ledger.state.legacyRequests, 3);
  const anchor = structuredClone(old.llmStats);
  const id = ledger.begin({ kind: 'decision' }); ledger.sent(id); ledger.settle(id, { status: 'success' });
  const restored = game(); restored.llmStats = anchor;
  const fresh = new RequestLedgerStore(store.root).forGame(restored);
  assert.equal(fresh.state.requests, 4); assert.equal(fresh.state.succeeded, 1); assert.equal(fresh.state.legacyRequests, 3);
  assert.throws(() => fresh.begin({}, 4), e => e.code === 'LLM_GAME_CALL_LIMIT');
});

test('crash with a reserved request keeps allowance consumed and marks usage uncertain', t => {
  const store = storage(t), g = game(), ledger = store.forGame(g);
  const id = ledger.begin({ kind: 'lesson' }); ledger.sent(id);
  const fresh = new RequestLedgerStore(store.root).forGame(game());
  assert.equal(fresh.state.requests, 1); assert.equal(fresh.state.uncertain, 1); assert.equal(fresh.state.unknownUsageRequests, 1);
  assert.equal(fresh.state.sentRequests, 0, 'dispatch may have happened but was not durably confirmed');
  assert.equal(fresh.state.storageStatus, 'pending', 'reconstructed crash receipt is not yet saved');
  assert.equal(fresh.state.recent[0].sent, null); assert.equal(valid(fresh.state), true);
  fresh.begin({ kind: 'decision' }); assert.equal(new RequestLedgerStore(store.root).read(g.id).requests, 2);
});

test('same-process restored game shares controller with still-settling requests', t => {
  const store = storage(t), old = game(), ledger = store.forGame(old), id = ledger.begin({ kind: 'decision' }); ledger.sent(id);
  const restored = game(); const next = store.forGame(restored); assert.equal(next, ledger);
  ledger.settle(id, { status: 'success' }); assert.equal(restored.llmStats.requestLedger.succeeded, 1);
  assert.equal(restored.llmStats.requestLedger.uncertain, 0);
});

test('controller cache evicts completed games but never active work or unsaved receipts', t => {
  const store = storage(t); store.cacheLimit = 2;
  const active = game('active'), controller = store.forGame(active), id = controller.begin({}); controller.sent(id);
  for (let i = 0; i < 6; i++) {
    const g = game('done-' + i), row = store.forGame(g), request = row.begin({}); row.sent(request); row.settle(request, { status: 'success' });
  }
  assert.equal(store.ledgers.size, 2); assert.equal(store.forGame(active), controller);
  controller.settle(id, { status: 'success' });
  assert.equal(store.forGame(game('done-0')).state.succeeded, 1, 'evicted completed receipts reload without refund');
  const unsaved = store.forGame(game('unsaved')); unsaved.state.storageStatus = 'pending';
  for (let i = 0; i < 4; i++) store.forGame(game('new-' + i));
  assert.equal(store.ledgers.has('unsaved'), true); assert.equal(store.ledgers.size, 2);
});

test('higher atomic pending receipt recovers; corrupted or wrong-scope ledger fails closed', t => {
  const store = storage(t), g = game(), ledger = store.forGame(g); const id = ledger.begin({ kind: 'decision' }); ledger.sent(id); ledger.settle(id);
  const first = fs.readFileSync(store.file(g.id), 'utf8'); ledger.begin({ kind: 'lesson' });
  const newer = fs.readFileSync(store.file(g.id), 'utf8'); fs.writeFileSync(store.file(g.id), first); fs.writeFileSync(store.file(g.id) + '.pending', newer);
  assert.equal(new RequestLedgerStore(store.root).forGame(game()).state.requests, 2);
  fs.writeFileSync(store.file(g.id) + '.pending', '{partial');
  assert.throws(() => new RequestLedgerStore(store.root).forGame(game()), e => e.code === 'LLM_LEDGER_UNAVAILABLE');
  fs.unlinkSync(store.file(g.id) + '.pending');
  const body = JSON.parse(first); body.scope = 'wrong'; fs.writeFileSync(store.file(g.id), JSON.stringify(body));
  assert.throws(() => new RequestLedgerStore(store.root).forGame(game()), e => e.code === 'LLM_LEDGER_UNAVAILABLE');
});

test('strict ledger validation rejects tampered counters, record states, usage and unexpected private fields', () => {
  const ledger = new RequestLedger(initial()); const id = ledger.begin({ kind: 'decision' }); ledger.sent(id); ledger.settle(id);
  assert.equal(valid(ledger.state), true);
  for (const mutate of [s => s.requests++, s => s.reported.promptTokens = -1, s => s.secret = 'KEY', s => s.recent[0].prompt = 'private',
    s => s.recent[0].status = 'pending', s => s.recent[0].httpStatus = 900, s => s.recent[0].errorCode = 'secret text', s => s.recent[0].usageSource = 'free', s => s.recent[0].sent = false]) {
    const bad = structuredClone(ledger.state); mutate(bad); assert.equal(valid(bad), false);
  }
});

test('read errors other than missing files and bad checksums cannot reset allowance', t => {
  const denied = storage(t, { ...fs, readFileSync() { throw Object.assign(new Error('denied'), { code: 'EPERM' }); } });
  assert.throws(() => denied.forGame(game()), e => e.code === 'LLM_LEDGER_UNAVAILABLE');
  const store = storage(t), g = game(); store.forGame(g).begin({});
  const data = JSON.parse(fs.readFileSync(store.file(g.id))); data.state.requests++; fs.writeFileSync(store.file(g.id), JSON.stringify(data));
  assert.throws(() => new RequestLedgerStore(store.root).forGame(game()), e => e.code === 'LLM_LEDGER_UNAVAILABLE');
});

test('reservation IO failure sends nothing and remains explicit; paid receipt failure preserves answer', async t => {
  let calls = 0, fail = true; fake(t, async () => { calls++; return json(); });
  const store = storage(t, { ...fs, renameSync(...args) { if (fail) throw Object.assign(new Error('disk failure'), { code: 'EPERM' }); return fs.renameSync(...args); } }), g = game();
  await assert.rejects(call(g, store), e => e.code === 'LLM_LEDGER_UNAVAILABLE' && e.fatal);
  assert.equal(calls, 0); assert.equal(g.llmStats.requestLedger.notSent, 1); assert.equal(g.llmStats.requestLedger.storageStatus, 'pending');
  fail = false; const originalFetch = global.fetch;
  global.fetch = async (...args) => { const result = await originalFetch(...args); fail = true; return result; };
  const out = await call(g, store); assert.match(out.content, /complete/); assert.equal(calls, 1);
  assert.equal(g.llmStats.requestLedger.succeeded, 1); assert.equal(g.llmStats.requestLedger.storageStatus, 'pending');
  fail = false; global.fetch = originalFetch; await call(g, store);
  assert.equal(calls, 2); assert.equal(new RequestLedgerStore(store.root).read(g.id).succeeded, 2);
});

test('queued cancellation and already-expired deadlines reserve/send zero requests', async t => {
  let calls = 0; fake(t, async () => { calls++; return json(); }); const g = game(), store = storage(t);
  await assert.rejects(call(g, store, { deadlineAt: Date.now() - 1 }), e => e.code === 'LLM_DEADLINE');
  const ac = new AbortController(); ac.abort(); await assert.rejects(call(g, store, { signal: ac.signal }));
  assert.equal(calls, 0); assert.equal(g.llmStats.requestLedger, undefined);
  const scheduler = new LlmScheduler(); let release;
  const occupied = scheduler.enqueue(() => new Promise(resolve => { release = resolve; }));
  const cancel = new AbortController(); const pending = call(g, store, { scheduler, signal: cancel.signal }); cancel.abort();
  await assert.rejects(pending); release(); await occupied; assert.equal(calls, 0); assert.equal(store.read(g.id), null);
});

test('deadline expiring during durable reservation cannot create fetch eagerly', async t => {
  let calls = 0; fake(t, async () => { calls++; return json(); }); const g = game(), store = storage(t);
  const accounting = accountingFor(g, cfg, store, 'decision'); const begin = accounting.begin;
  accounting.begin = meta => { const id = begin(meta); const until = Date.now() + 80; while (Date.now() < until) { /* Inject synchronous slow disk. */ } return id; };
  await assert.rejects(call(g, store, { accounting, deadlineAt: Date.now() + 60 }), e => e.code === 'LLM_DEADLINE');
  assert.equal(calls, 0); assert.equal(g.llmStats.requestLedger.notSent, 1); assert.equal(g.llmStats.requestLedger.sentRequests, 0);
});

test('every protocol fallback is counted, even with zero logical retries', async t => {
  let calls = 0; fake(t, async () => { calls++; return calls < 3 ? new Response(JSON.stringify({ error: { param: 'response_format', message: 'unsupported' } }), { status: 400 }) : json(); });
  const g = game(), store = storage(t), out = await call(g, store, { responseFormat: format });
  assert.equal(calls, 3); assert.equal(out.physicalAttempts, 3);
  const s = g.llmStats.requestLedger; assert.equal(s.requests, 3); assert.equal(s.failed, 2); assert.equal(s.succeeded, 1);
  assert.equal(s.retries, 2); assert.equal(s.protocolFallbacks, 2); assert.equal(s.unknownUsageRequests, 2);
  assert.equal(s.reported.completionTokens, 12); assert.equal(valid(s), true);
});

test('last allowance cannot be spent by a fallback or parallel task', async t => {
  let calls = 0, release; fake(t, async () => { calls++; return new Promise(resolve => { release = () => resolve(json()); }); });
  const store = storage(t), g = game(), limited = { ...cfg, maxCallsPerGame: 1 };
  const one = call(g, store, {}, limited); while (!release) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(call(g, store, {}, limited, 'reflection'));
  assert.equal(g.terminationReason, 'call_budget'); assert.equal(calls, 1); release(); await one;
  assert.equal(g.llmStats.requestLedger.requests, 1);
});

test('zero-logical-retry protocol fallback cannot bypass the final match allowance', async t => {
  let calls = 0; fake(t, async () => { calls++; return new Response(JSON.stringify({ error: { param: 'response_format', message: 'unsupported' } }), { status: 400 }); });
  const g = game(), store = storage(t); await assert.rejects(call(g, store, { responseFormat: format }, { ...cfg, maxCallsPerGame: 1 }));
  assert.equal(calls, 1); assert.equal(g.llmStats.requestLedger.requests, 1); assert.equal(g.llmStats.requestLedger.failed, 1); assert.equal(g.terminationReason, 'call_budget');
});

test('flow-level corrective decision is counted as a retry without persisting its private retry note', async t => {
  fake(t, async () => json()); const store = storage(t), g = game(), agent = new Agent(g.player(1), g, cfg, silent, null, null, store);
  await agent.decide({ task: 'speech' }); await agent.decide({ task: 'speech', _cheapRetry: true, _retryNote: 'PRIVATE-RETRY-NOTE' });
  assert.equal(g.llmStats.requestLedger.requests, 2); assert.equal(g.llmStats.requestLedger.retries, 1);
  assert.equal(JSON.stringify(g.llmStats.requestLedger).includes('PRIVATE-RETRY-NOTE'), false);
});

test('storage-paused match blocks queued background work until an explicit recovery', async t => {
  let calls = 0; fake(t, async () => { calls++; return json(); }); const g = game(), store = storage(t);
  g.pause({ kind: 'storage', code: 'LLM_LEDGER_UNAVAILABLE', message: 'Storage unavailable.' });
  await assert.rejects(call(g, store, {}, cfg, 'reflection'), e => e.fatal && e.code === 'LLM_LEDGER_UNAVAILABLE');
  assert.equal(calls, 0); assert.equal(store.read(g.id), null);
});

test('HTTP failures and retries preserve per-attempt known usage without declaring missing usage free', async t => {
  let calls = 0; fake(t, async () => { calls++; return calls === 1 ? new Response(JSON.stringify({ error: { message: 'transient' }, usage: { prompt_tokens: 40, completion_tokens: 20 } }), { status: 500, headers: { 'Retry-After': '0' } }) : json(); });
  const g = game(), store = storage(t); await call(g, store, { retries: 1 });
  const s = g.llmStats.requestLedger; assert.equal(calls, 2); assert.equal(s.requests, 2); assert.equal(s.failed, 1); assert.equal(s.retries, 1);
  assert.deepEqual(s.reported, { promptTokens: 70, cachedTokens: 10, completionTokens: 32 }); assert.equal(s.unknownUsageRequests, 1);
  global.fetch = async () => { calls++; return new Response(JSON.stringify({ error: { message: 'auth' } }), { status: 401 }); };
  await assert.rejects(call(g, store, { retries: 3 }), e => e.fatal);
  assert.equal(calls, 3); assert.equal(s.failed, 2); assert.equal(s.unknownUsageRequests, 2);
});

test('output exhaustion reports consumed reasoning tokens even when no answer is usable', async t => {
  fake(t, async () => json('', { prompt_tokens: 50, completion_tokens: 1000 }, 'length'));
  const g = game(), store = storage(t); await assert.rejects(call(g, store, { hardCap: 1000 }), e => e.code === 'LLM_OUTPUT_LIMIT');
  const s = g.llmStats.requestLedger; assert.equal(s.failed, 1); assert.equal(s.reported.completionTokens, 1000); assert.equal(s.unknownUsageRequests, 1);
  assert.equal(s.recent[0].errorCode, 'LLM_OUTPUT_LIMIT');
});

test('missing/invalid provider metrics use the shared estimator per field, never negative/string/NaN counters', async t => {
  fake(t, async () => json('English 中文', { prompt_tokens: 30, completion_tokens: '99', prompt_tokens_details: { cached_tokens: -5 } }));
  const g = game(), store = storage(t), out = await call(g, store, { responseFormat: format });
  assert.equal(out.usage.promptTokens, 30); assert.equal(out.usage.completionTokens, estimateTokens('English 中文'));
  assert.deepEqual(out.usage.sources, { promptTokens: 'provider', cachedTokens: 'unknown', completionTokens: 'estimated' });
  assert.equal(g.llmStats.requestLedger.reported.promptTokens, 30); assert.equal(g.llmStats.requestLedger.estimated.completionTokens, out.usage.completionTokens);
  global.fetch = async () => json('English 中文', null); const estimated = await call(g, store, { responseFormat: format });
  assert.equal(estimated.usage.promptTokens, B.messageTokens(messages) + B.schemaTokens(format)); assert.equal(estimated.usage.estimated, true);
  assert.equal(valid(g.llmStats.requestLedger), true);
});

test('SSE error chunk retains usage, and cancellation retains partial usage without exposing text to the ledger', async t => {
  fake(t, async () => new Response('data: {"error":{"code":"1308","message":"quota"},"usage":{"prompt_tokens":50,"completion_tokens":8}}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
  const g = game(), store = storage(t); await assert.rejects(call(g, store, { onDelta() {} }), e => e.fatal);
  assert.equal(g.llmStats.requestLedger.reported.completionTokens, 8);
  const ac = new AbortController(), enc = new TextEncoder();
  global.fetch = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"PARTIAL_PRIVATE_REPLY"}}],"usage":{"prompt_tokens":60,"completion_tokens":5}}\n\n'));
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
  await assert.rejects(call(g, store, { signal: ac.signal, onDelta() { ac.abort(); } }));
  const s = g.llmStats.requestLedger; assert.equal(s.cancelled, 1); assert.equal(s.reported.promptTokens, 110); assert.equal(s.reported.completionTokens, 13);
  assert.equal(s.unknownUsageRequests, 2); assert.equal(JSON.stringify(s).includes('PARTIAL_PRIVATE_REPLY'), false);
});

test('Agent decisions, daily memory, lessons and coach all share one durable allowance; journal replay is free', async t => {
  let calls = 0; fake(t, async (_url, opts) => { calls++; const text = JSON.stringify(JSON.parse(opts.body).messages);
    return json(text.includes('lessons') ? '{"lessons":["Compare the public timeline before voting."]}' : '{"text":"A complete statement.","summary":"Confirmed public events only.","suspicion":{}}'); });
  const store = storage(t), g = game(), journal = new DecisionJournal(path.join(store.root, 'journal'));
  const local = { ...cfg, digestMinEvents: 0, contextBudget: 12000, maxCallsPerGame: 5 };
  const agent = new Agent(g.player(1), g, local, silent, null, journal, store);
  await agent.decide({ task: 'speech' }); await agent.decide({ task: 'speech' }); assert.equal(calls, 1);
  await agent.scheduleReflection(1); await agent.generateLessons();
  g.finished = true; g.winner = 'good';
  const review = await generateCoachReview({ game: g, facts: reviewFacts(g, 1), llmCfg: local, logger: silent, requestLedgerStore: store });
  assert.equal(review.mode, 'ai'); assert.equal(calls, 4); assert.equal(g.llmStats.calls, 1);
  assert.deepEqual(g.llmStats.requestLedger.recent.map(row => row.kind), ['decision', 'reflection', 'lesson', 'coach']);
  assert.equal(store.read(g.id).requests, 4); assert.equal(g.llmStats.journalHits, 1);
});

test('real HTTP: fallback dispatches count once and stop at the persisted allowance after process-style restart', async t => {
  let calls = 0;
  const provider = http.createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; calls++;
    const body = JSON.parse(raw); res.writeHead(body.response_format?.type === 'json_schema' ? 400 : 200, { 'Content-Type': 'application/json' });
    res.end(body.response_format?.type === 'json_schema' ? JSON.stringify({ error: { param: 'response_format', message: 'unsupported' } }) : JSON.stringify({ choices: [{ message: { content: 'Accepted once.' } }], usage: { prompt_tokens: 25, completion_tokens: 5 } })); });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve)); t.after(async () => { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); });
  const local = { ...cfg, baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, maxCallsPerGame: 2 }, store = storage(t), g = game();
  const out = await call(g, store, { responseFormat: format }, local); assert.equal(out.content, 'Accepted once.'); assert.equal(calls, 2);
  const restored = game(); await assert.rejects(call(restored, new RequestLedgerStore(store.root), {}, local));
  assert.equal(calls, 2); assert.equal(restored.terminationReason, 'call_budget'); assert.equal(restored.llmStats.requestLedger.requests, 2);
});

test('God-view signatures change for failure-only accounting; player views never expose the ledger', async t => {
  const dir = makeDataDir('request-ledger-api'); let api; terminateAfter(t, () => api, dir); api = makeApiIn(dir).api; await api._profileMigrationReady;
  const g = game(), entry = { game: g, tokens: {}, running: false, ownerProfileId: api.profiles.selectedId, createdAt: Date.now() };
  const before = api.cheapSignature(entry, 'god');
  const ledger = api.requestLedger.forGame(g), id = ledger.begin({ kind: 'reflection' }); ledger.sent(id); ledger.settle(id);
  const after = api.cheapSignature(entry, 'god'); assert.notEqual(before, after);
  const god = api.buildView(entry, 'god', 0), player = api.buildView(entry, 1, 0);
  assert.equal(god.llmStats.requestLedger.failed, 1); assert.equal(player.llmStats, undefined);
  assert.notEqual(api.streamSignature(entry, 'god', { ...god, llmStats: { ...god.llmStats, requestLedger: { ...ledger.state, revision: 0 } } }), api.streamSignature(entry, 'god', god));
  const anchor = g.toJSON(); anchor.llmStats = { ...anchor.llmStats }; delete anchor.llmStats.requestLedger;
  api.requestLedger = new RequestLedgerStore(api.requestLedger.root);
  const restored = api._rebuildFromAnchor({ id: g.id, anchor, mock: false, logger: silent, agentFactory: () => ({}), tokens: {} });
  assert.equal(restored.game.llmStats.requestLedger.requests, 1, 'API recovery displays the independent receipt before another paid call');
});

test('even a valid checksum cannot introduce private fields into a loaded ledger', t => {
  const store = storage(t), g = game(); store.forGame(g).begin({});
  const record = JSON.parse(fs.readFileSync(store.file(g.id))); record.state.prompt = 'secret';
  record.checksum = crypto.createHash('sha256').update(JSON.stringify(record.state)).digest('hex'); fs.writeFileSync(store.file(g.id), JSON.stringify(record));
  assert.throws(() => new RequestLedgerStore(store.root).forGame(game()), e => e.code === 'LLM_LEDGER_UNAVAILABLE');
});
