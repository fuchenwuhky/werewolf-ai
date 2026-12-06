'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Game } = require('../../../../src/engine/game/game');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');

function game() {
  const g = new Game({ id: 'terminal-qa', board: { wolf: 1, seer: 1, villager: 4 },
    players: Array.from({ length: 6 }, (_, i) => ({ name: `Player ${i + 1}`, isHuman: i === 0 })) });
  g.players.forEach((p, i) => { p.role = ['wolf', 'seer', 'villager', 'villager', 'villager', 'villager'][i]; });
  g.started = true; g.phase = 'night';
  return g;
}
function stale(g) {
  g.wolfTalk = { active: true, round: 1, rounds: 2, queue: [{ seat: 1, text: 'Unsent' }] };
  g.explodeRequest = { seat: 1 }; g.duelRequest = { seat: 2, target: 1 };
  g.paused = { kind: 'quota', message: 'Paused' }; g.memory = { day: 1, done: 0, total: 5 };
  return g.beginLive({ seat: 2, task: 'speech', public: true });
}
function clean(g) {
  assert.equal(g.pending, null); assert.equal(g.wolfTalk.active, false); assert.equal(g.wolfTalk.endNow, true);
  assert.equal(g.wolfTalk.queue.length, 0); assert.equal(g.explodeRequest, null); assert.equal(g.duelRequest, null);
  assert.equal(g.paused, null); assert.equal(g.memory, null); assert.equal(g.live, null); assert.equal(g.lives.size, 0);
  assert.equal(g.abortSignal.aborted, true);
}

test('manual termination cancels human wait and all transient interactions without accepting late updates', async () => {
  const g = game(), live = stale(g), batch = g.memory;
  const pending = assert.rejects(g.ask(1, { task: 'wolf_say' }), { code: 'FORCE_ENDED' });
  const originalTalk = g.wolfTalk; g.terminate(); clean(g); await pending;
  assert.equal(g.wolfTalk, originalTalk, 'flow closures retain the same discussion object');
  g.updateLive(live, { content: 'Late response' }); g.memoryDone(batch);
  assert.equal(g.beginLive({ seat: 3 }), null); assert.equal(g.live, null); assert.equal(g.memory, null);
  await assert.rejects(g.ask(1, { task: 'speech' }), { code: 'FORCE_ENDED' });
  g.finish(); const count = g.events.length; g.finish(); assert.equal(g.events.length, count);
});

test('natural finish clears transient interactions while preserving genuine winner and non-termination semantics', async () => {
  const g = game(); stale(g); g.players[0].alive = false;
  let rejected = 0; g.pending = { reject: () => { rejected++; } };
  assert.equal(g.finish(), 'good'); clean(g);
  assert.equal(rejected, 1); assert.equal(g.terminated, false); assert.equal(!!g.forceEnded, false);
  assert.equal(g.players.every(p => p.revealed), true); assert.equal(g.events.filter(e => e.type === 'game_over').length, 1);
  await assert.rejects(g.ask(2, { task: 'speech' }), { code: 'FORCE_ENDED' });
});

test('late successful AI decision after termination cannot advance flow or count as a model failure', async () => {
  const g = game(); let complete;
  g.agentFactory = () => ({ decide: () => new Promise(resolve => { complete = resolve; }) });
  const decision = g.ask(2, { task: 'speech' }), rejected = assert.rejects(decision, { code: 'FORCE_ENDED' });
  g.terminate(); g.finish(); complete({ speech: 'Too late' }); await rejected;
  assert.equal(g.llmStats.errors, 0); assert.equal(g.events.some(e => e.type === 'llm_error'), false);
});

test('late fatal AI error after termination must not revive pause or append an LLM error', async () => {
  const g = game(); let fail;
  g.agentFactory = () => ({ decide: () => new Promise((_resolve, reject) => { fail = reject; }) });
  const rejected = assert.rejects(g.ask(2, { task: 'speech' }), { code: 'FORCE_ENDED' });
  g.terminate(); g.finish(); fail(Object.assign(Error('quota'), { fatal: true, kind: 'quota' })); await rejected;
  assert.equal(g.paused, null); assert.equal(g.llmStats.errors, 0); assert.equal(g.events.some(e => e.type === 'llm_error'), false);
});

test('resolveHuman refuses a stale terminal pending even when called without the HTTP layer', () => {
  const g = game(); let resolved = false;
  g.finished = true; g.pending = { seat: 1, request: { task: 'speech' }, resolve: () => { resolved = true; } };
  assert.equal(g.resolveHuman({ text: 'Too late' }).ok, false); assert.equal(resolved, false);
});

async function fixture(t) {
  const dir = makeDataDir('terminal-http'), { api } = makeApiIn(dir); terminateAfter(t, () => api, dir);
  await api._profileMigrationReady;
  const g = game(), entry = { game: g, tokens: { player: 'qa-player', god: 'qa-god' }, mock: true };
  api.games.set(g.id, entry);
  const server = http.createServer(createRequestHandler({ api, logger: g.logger, serveWeb: (_req, res) => res.end() }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { api, g, entry, async post(route, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/games/${g.id}/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }); return { status: res.status, body: await res.json() };
  } };
}

test('real HTTP rejects ended/force-ended/paused wolf operations before any side effect, with authorization first', async t => {
  const f = await fixture(t);
  for (const terminal of ['finished', 'forceEnded', 'paused']) {
    Object.assign(f.g, { finished: false, forceEnded: false, paused: null }); stale(f.g);
    f.g.paused = terminal === 'paused' ? { kind: 'quota' } : null; if (terminal !== 'paused') f.g[terminal] = true;
    for (const kind of ['extra', 'say', 'end']) {
      const before = JSON.stringify({ talk: f.g.wolfTalk, events: f.g.events });
      assert.equal((await f.post('wolftalk', { token: 'wrong', kind, text: 'No' })).status, 403);
      const result = await f.post('wolftalk', { token: 'qa-player', kind, text: 'No' });
      assert.equal(result.status, 409, `${terminal}/${kind}`);
      assert.equal(JSON.stringify({ talk: f.g.wolfTalk, events: f.g.events }), before);
    }
  }
});

test('real HTTP terminal pending cannot resolve; no-pending compatibility and auth remain intact', async t => {
  const f = await fixture(t); let resolved = false;
  f.g.finished = true; f.g.pending = { id: 'old-pending', seat: 1, request: { task: 'speech' }, resolve: () => { resolved = true; } };
  assert.equal((await f.post('action', { token: 'wrong' })).status, 403);
  const res = await f.post('action', { token: 'qa-player', pendingId: 'old-pending', payload: { speech: 'No' } });
  assert.equal(res.status, 409); assert.equal(resolved, false);
  f.g.pending = null;
  assert.equal((await f.post('action', { token: 'qa-player' })).body.error, '当前没有等待中的操作');
});

test('terminal view projects no interactive data even for old stale runtime snapshots; unfinished pause remains recoverable', async t => {
  const { api, g, entry } = await fixture(t); stale(g); g.finished = true;
  g.pending = { seat: 1, request: { task: 'speech' } };
  for (const viewer of [1, 'god']) {
    const v = api.buildView(entry, viewer, 0);
    for (const key of ['pending', 'paused', 'wolfTalk', 'live', 'memory']) assert.equal(v[key], null, `${viewer}/${key}`);
    assert.deepEqual(v.queued, { explode: null, duel: null }); assert.equal(v.players[1].role, 'seer');
  }
  g.finished = false; const v = api.buildView(entry, 1, 0);
  assert.equal(v.paused.kind, 'quota'); assert.equal(v.pending, null); assert.equal(v.wolfTalk, null);
  assert.equal(g.pending.request.task, 'speech', 'projection does not discard a recoverable draft on pause');
});
