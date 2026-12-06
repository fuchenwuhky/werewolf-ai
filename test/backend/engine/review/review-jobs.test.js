'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), http = require('node:http');
const { ReviewJobStore, sourceHash, reviewCopy } = require('../../../../src/reviews/jobs');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { Game } = require('../../../../src/engine/game/game');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const llm = require('../../../../src/ai/gateway/llm/llm');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
function record(gameId = 'review-qa') {
  return { schemaVersion: 1, gameId, ownerProfileId: crypto.randomUUID(), requestId: crypto.randomUUID(), runtimeId: crypto.randomUUID(),
    sourceHash: 'a'.repeat(64), seat: 1, contentLocale: 'en-US', at: Date.now(), revision: 1, status: 'running' };
}
const done = text => ({ status: 'done', mode: 'ai', text, seat: 1, contentLocale: 'en-US', at: Date.now() });
async function fixture(t) {
  const dataDir = makeDataDir('review-jobs'), { api } = makeApiIn(dataDir);
  terminateAfter(t, api, dataDir); await api._profileMigrationReady; api.keyBindingValid = () => true;
  const g = new Game({ id: 'review-qa', contentLocale: 'en-US', board: { wolf: 1, villager: 3 }, logger: silent,
    players: [{ name: 'Player', isHuman: true }, { name: 'Two' }, { name: 'Three' }, { name: 'Four' }] });
  g.players.forEach((p, i) => { p.role = i === 1 ? 'wolf' : 'villager'; p.alive = i !== 1; });
  Object.assign(g, { started: true, finished: true, day: 2, phase: 'over', winner: 'good', events: [] });
  const entry = { game: g, ownerProfileId: api.defaultProfileId, tokens: { player: 'qa-token', god: 'qa-god' }, mock: false };
  api.games.set(g.id, entry);
  const server = http.createServer(createRequestHandler({ api, logger: silent, serveWeb() {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const call = async (route, body) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + route,
      body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const route = '/api/games/' + g.id + '/review', history = '/api/profiles/' + entry.ownerProfileId + '/games/' + g.id + '/review';
  return { dataDir, api, g, entry, call, route, history, post: body => call(route, { token: 'qa-token', seat: 1, ...body }) };
}
async function finish(entry) {
  for (let n = 0; n < 200 && (entry.review?.status === 'running' || !['saved', 'failed', 'recovery'].includes(entry.reviewPersistence)); n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(entry.review?.status, 'done');
}

test('durable job store validates paths/records, strips credentials and prefers a complete newer pending result', async t => {
  const data = makeDataDir('review-job-store'); t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const store = new ReviewJobStore(path.join(data, 'jobs')), r = record();
  for (const id of ['../outside', '/absolute', '', null]) assert.throws(() => store.file(id), { errorCode: 'REVIEW_GAME_INVALID' });
  await store.write(r); assert.deepEqual(store.read(r.gameId), r);
  const review = reviewCopy({ ...done('Exact original'), tokens: 'SECRET', memory: 'SECRET', displayTexts: { 'en-US': 'English', extra: 'SECRET' } });
  assert.doesNotMatch(JSON.stringify(review), /SECRET/);
  const newer = { ...r, revision: 2, status: 'done', review };
  fs.writeFileSync(store.file(r.gameId) + '.pending', JSON.stringify(newer)); assert.deepEqual(store.read(r.gameId), newer);
  fs.writeFileSync(store.file(r.gameId) + '.pending', '{partial'); assert.throws(() => store.read(r.gameId), { code: 503 });
  fs.writeFileSync(store.file(r.gameId) + '.pending', JSON.stringify({ ...r, seat: 2 })); assert.throws(() => store.read(r.gameId), { errorCode: 'REVIEW_JOB_CORRUPT' });
  for (const alter of [d => { d.mode = 'invented'; }, d => { d.contentLocale = 'other'; }, d => { d.ms = -1; }, d => { d.fallbackReason = {}; },
    d => { d.seat = 129; }, d => { d.at = Infinity; }, d => { d.text = 'x'.repeat(32001); }]) {
    const bad = done('Valid'); alter(bad); assert.throws(() => reviewCopy(bad), { errorCode: 'REVIEW_JOB_CORRUPT' });
  }
});

test('source fingerprint binds review facts, frozen language, roles and timeline but not billing counters', () => {
  const g = { id: 'qa', contentLocale: 'en-US', finished: true, players: [{ seat: 1, name: 'A', role: 'wolf', alive: true }], events: [] };
  const hash = sourceHash(g); g.llmStats = { cost: 999 }; assert.equal(sourceHash(g), hash);
  g.players[0].role = 'seer'; assert.notEqual(sourceHash(g), hash); g.players[0].role = 'wolf';
  g.contentLocale = 'zh-CN'; assert.notEqual(sourceHash(g), hash); g.contentLocale = 'en-US';
  g.players[0].deathDay = 2; assert.notEqual(sourceHash(g), hash); delete g.players[0].deathDay;
  g.players[0].deathCause = 'vote_out'; assert.notEqual(sourceHash(g), hash); delete g.players[0].deathCause;
  g.events.push({ type: 'speech', text: 'A claim' }); assert.notEqual(sourceHash(g), hash);
});

test('real HTTP persists finished source and intent before dispatch; concurrent same request dispatches once', async t => {
  const f = await fixture(t), old = llm.chatCompletion, id = crypto.randomUUID(); let calls = 0, release;
  try {
    llm.chatCompletion = () => {
      calls++; const job = f.api.reviewJobs.read(f.g.id);
      assert.equal(job.status, 'running'); assert.equal(job.requestId, id);
      const doc = JSON.parse(fs.readFileSync(path.join(f.api.saveDir, f.g.id + '.json')));
      assert.equal(job.sourceHash, sourceHash(doc.game));
      return new Promise(resolve => { release = resolve; });
    };
    const results = await Promise.all([f.post({ requestId: id }), f.post({ requestId: id })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 202]); assert.equal(calls, 1);
    assert.equal((await f.post({ requestId: id, seat: 2 })).body.errorCode, 'REVIEW_REQUEST_CONFLICT');
    release({ content: 'Use public evidence and keep claims separate from verified actions.' }); await finish(f.entry);
    assert.equal(f.api.reviewJobs.read(f.g.id).status, 'done');
    assert.equal((await f.post({ requestId: id, regenerate: true })).body.cached, true); assert.equal(calls, 1);
    const bytes = fs.readFileSync(f.api.reviewJobs.file(f.g.id)); f.api.games.delete(f.g.id);
    assert.equal((await f.call(f.history)).body.review.text, f.entry.review.text);
    assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.g.id)), bytes);
  } finally { llm.chatCompletion = old; }
});

test('source or intent write failure blocks all provider calls and does not overwrite prior review', async t => {
  const f = await fixture(t), old = llm.chatCompletion, oldSave = f.api.saveGame, oldWrite = f.api.reviewJobs.write; let calls = 0;
  try {
    llm.chatCompletion = async () => { calls++; return { content: 'Forbidden' }; };
    f.entry.review = done('Prior review');
    f.api.saveGame = async () => false;
    assert.equal((await f.post({ regenerate: true })).body.errorCode, 'REVIEW_SOURCE_SAVE_FAILED');
    f.api.saveGame = oldSave;
    f.api.reviewJobs.write = async () => { throw Object.assign(Error('EPERM'), { code: 503, errorCode: 'REVIEW_JOB_UNAVAILABLE' }); };
    assert.equal((await f.post({ regenerate: true })).body.errorCode, 'REVIEW_JOB_UNAVAILABLE');
    assert.equal(calls, 0); assert.equal(f.entry.review.text, 'Prior review');
    assert.equal((await f.post({ regenerate: true, requestId: 'bad' })).body.errorCode, 'REVIEW_REQUEST_INVALID');
  } finally { llm.chatCompletion = old; f.api.saveGame = oldSave; f.api.reviewJobs.write = oldWrite; }
});

test('completed paid result survives failed match sync and is read after a new runtime without new model calls', async t => {
  const f = await fixture(t), old = llm.chatCompletion, oldSave = f.api.saveGame; let release, calls = 0;
  try {
    llm.chatCompletion = () => { calls++; return new Promise(resolve => { release = resolve; }); };
    assert.equal((await f.post({ requestId: crypto.randomUUID() })).status, 202);
    f.api.saveGame = async () => false;
    release({ content: 'Keep this exact durable review across a process restart.' }); await finish(f.entry);
    assert.equal(f.entry.reviewPersistence, 'recovery');
    f.api.games.delete(f.g.id); f.api.reviewRuntimeId = crypto.randomUUID();
    const read = await f.call(f.history); assert.equal(read.status, 200); assert.equal(read.body.review.persistence, 'recovery');
    assert.equal(read.body.review.text, f.entry.review.text); assert.equal(calls, 1);
    f.api.saveGame = oldSave; f.api.games.set(f.g.id, f.entry);
    assert.equal((await f.call(f.route + '/save', { token: 'qa-token' })).status, 200);
    assert.equal((await f.call(f.history)).body.review.persistence, 'saved'); assert.equal(calls, 1);
  } finally { llm.chatCompletion = old; f.api.saveGame = oldSave; }
});

test('different runtime returns interrupted, never polls or calls automatically; retry needs explicit new request consent', async t => {
  const f = await fixture(t), old = llm.chatCompletion; let calls = 0;
  try {
    await f.api.saveGame(f.entry, { force: true });
    const job = { ...record(f.g.id), ownerProfileId: f.entry.ownerProfileId, sourceHash: sourceHash(f.g) }; await f.api.reviewJobs.write(job);
    llm.chatCompletion = async () => { calls++; return { content: 'A newly authorised review.' }; };
    const bytes = fs.readFileSync(f.api.reviewJobs.file(f.g.id)); f.api.games.delete(f.g.id);
    const read = (await f.call(f.history)).body.review; assert.equal(read.status, 'interrupted'); assert.equal(read.mayHaveCharged, true);
    assert.equal(calls, 0); assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.g.id)), bytes);
    f.api.games.set(f.g.id, f.entry);
    assert.equal((await f.post({})).body.errorCode, 'REVIEW_INTERRUPTED_CONFIRM_REQUIRED');
    assert.equal((await f.post({ regenerate: true, requestId: crypto.randomUUID() })).status, 409);
    assert.equal((await f.post({ regenerate: true, confirmRetry: true, requestId: job.requestId })).body.status, 'interrupted'); assert.equal(calls, 0);
    assert.equal((await f.post({ regenerate: true, confirmRetry: true, requestId: crypto.randomUUID() })).status, 202);
    await finish(f.entry); assert.equal(calls, 1);
  } finally { llm.chatCompletion = old; }
});

test('legacy disk running state becomes interrupted without mutation; mismatched or corrupt durable records fail closed', async t => {
  const f = await fixture(t);
  f.entry.review = { status: 'running', seat: 1, at: 123 };
  await f.api.saveGame(f.entry, { force: true }); f.api.games.delete(f.g.id);
  const disk = path.join(f.api.saveDir, f.g.id + '.json'), bytes = fs.readFileSync(disk);
  assert.equal((await f.call(f.history)).body.review.status, 'interrupted'); assert.deepEqual(fs.readFileSync(disk), bytes);
  const job = { ...record(f.g.id), ownerProfileId: f.entry.ownerProfileId, sourceHash: sourceHash(f.g), status: 'done', review: done('Stored') };
  await f.api.reviewJobs.write(job);
  const doc = JSON.parse(bytes); doc.game.players[0].role = 'seer'; fs.writeFileSync(disk, JSON.stringify(doc));
  assert.equal((await f.call(f.history)).status, 409);
  fs.writeFileSync(disk, bytes); fs.writeFileSync(f.api.reviewJobs.file(f.g.id), '{broken');
  assert.equal((await f.call(f.history)).status, 503);
});

test('management retry is explicit, owner-scoped and stale-safe; a superseded request never incurs a second call', async t => {
  const f = await fixture(t), old = llm.chatCompletion; let calls = 0;
  try {
    f.entry.review = done('An earlier saved review.'); await f.api.saveGame(f.entry, { force: true });
    const original = { ...record(f.g.id), ownerProfileId: f.entry.ownerProfileId, sourceHash: sourceHash(f.g) };
    await f.api.reviewJobs.write(original); f.api.games.delete(f.g.id);
    assert.equal((await f.call(f.history)).body.review.previousReview.text, 'An earlier saved review.');
    llm.chatCompletion = async () => { calls++; return { content: 'A new explicit review after interruption.' }; };
    const body = { requestId: crypto.randomUUID(), expectedRequestId: original.requestId, confirmRetry: true };
    assert.equal((await f.call(f.history + '/retry', { ...body, confirmRetry: false })).status, 400);
    assert.equal((await f.call(f.history + '/retry', { ...body, expectedRequestId: crypto.randomUUID() })).status, 409);
    const other = await f.api.profiles.create({ nickname: 'Other' });
    assert.equal((await f.call(f.history.replace(f.entry.ownerProfileId, other.id) + '/retry', body)).status, 404);
    assert.equal(calls, 0); assert.equal(f.api.games.size, 0);
    const authBefore = f.api.auth.isManagement; f.api.auth.isManagement = () => false;
    assert.equal((await f.call(f.history + '/retry', body)).status, 401); f.api.auth.isManagement = authBefore;
    assert.equal((await f.call(f.history + '/retry', body)).status, 202); await finish(f.api.games.get(f.g.id));
    assert.equal((await f.call(f.history + '/retry', body)).body.cached, true);
    assert.equal((await f.call(f.history + '/retry', { ...body, requestId: original.requestId })).body.status, 'superseded');
    assert.equal(calls, 1); assert.equal((await f.call(f.history)).body.review.mode, 'ai');
    const auth = f.api.auth.isManagement; f.api.auth.isManagement = () => false;
    assert.equal((await f.call(f.history + '/retry', body)).status, 401); f.api.auth.isManagement = auth;
    assert.equal((await f.call(f.history)).body.review.text, 'A new explicit review after interruption.');
  } finally { llm.chatCompletion = old; }
});

test('actual child process kill/restart recovers interrupted and completed jobs without automatic provider calls or live engines', async t => {
  const { fork } = require('node:child_process'), { dispose } = require('../../../helpers/helpers-tmpdir');
  const data = makeDataDir('review-process'), children = [];
  const exited = child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { for (const child of children) { const done = exited(child); if (child.exitCode === null && child.signalCode === null) child.kill(); await done; } await dispose(data); });
  const start = mode => new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, '..', '..', '..', '..', 'test', 'helpers', 'helpers-review-worker.js'), ['--review-qa-child', data, mode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child); let error = ''; child.stderr.on('data', chunk => { error += chunk; });
    child.once('error', reject); child.once('exit', () => reject(Error(error || 'Worker exited before ready')));
    child.once('message', msg => msg.error ? reject(Error(msg.error)) : resolve({ child, ...msg }));
  });
  const first = await start('dispatch'), requestId = crypto.randomUUID();
  const post = await fetch('http://127.0.0.1:' + first.port + '/api/games/process-review/review', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'qa-token', requestId, seat: 1 }) }); assert.equal(post.status, 202);
  assert.equal((await (await fetch('http://127.0.0.1:' + first.port + '/qa/status')).json()).calls, 1);
  const file = path.join(data, 'saves/review-jobs/process-review.json'), before = fs.readFileSync(file);
  const gone = exited(first.child); first.child.kill('SIGKILL'); await gone;
  const second = await start('read'), route = '/api/profiles/' + second.owner + '/games/process-review/review';
  for (let n = 0; n < 2; n++) {
    const response = await fetch('http://127.0.0.1:' + second.port + route); assert.equal(response.status, 200);
    const body = await response.json(); assert.equal(body.review.status, 'interrupted'); assert.equal(body.review.requestId, requestId); assert.equal(body.review.mayHaveCharged, true);
  }
  assert.deepEqual(await (await fetch('http://127.0.0.1:' + second.port + '/qa/status')).json(), { calls: 0, live: 0 });
  assert.deepEqual(fs.readFileSync(file), before);
  const readGone = exited(second.child); second.child.kill(); await readGone;
  // Explicit fresh generation in another process: completed result is flushed even when match sync fails.
  const completedProcess = await start('complete-recovery'), newId = crypto.randomUUID();
  const retry = await fetch('http://127.0.0.1:' + completedProcess.port + '/api/games/process-review/review', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'qa-token', seat: 1, regenerate: true, confirmRetry: true, requestId: newId }) }); assert.equal(retry.status, 202);
  let result;
  for (let n = 0; n < 50; n++) {
    result = await (await fetch('http://127.0.0.1:' + completedProcess.port + '/api/games/process-review/review?token=qa-token')).json();
    if (result.review?.status === 'done' && result.review.persistence === 'recovery') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.review.status, 'done'); assert.equal(result.review.persistence, 'recovery');
  const completedBytes = fs.readFileSync(file), completedGone = exited(completedProcess.child);
  completedProcess.child.kill('SIGKILL'); await completedGone;
  const last = await start('read'), lastRead = await (await fetch('http://127.0.0.1:' + last.port + route)).json();
  assert.equal(lastRead.review.text, 'A completed durable result from the first process.'); assert.equal(lastRead.review.persistence, 'recovery');
  assert.deepEqual(await (await fetch('http://127.0.0.1:' + last.port + '/qa/status')).json(), { calls: 0, live: 0 });
  assert.deepEqual(fs.readFileSync(file), completedBytes);
});
