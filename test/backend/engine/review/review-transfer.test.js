'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), crypto = require('node:crypto');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const { completedReview } = require('../../../../src/reviews/transfer');
const { sourceHash } = require('../../../../src/reviews/jobs');
const transfer = require('../../../../src/profiles/transfer/transfer'), llm = require('../../../../src/ai/gateway/llm/llm');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const result = () => ({ status: 'done', mode: 'ai', text: 'Keep this exact review.\n\nEvidence before conclusions.', seat: 1,
  at: 1791034000000, contentLocale: 'en-US', ms: 1200, displayTexts: null });
async function fixture(t) {
  const dataDir = makeDataDir('review-transfer'), { api } = makeApiIn(dataDir);
  terminateAfter(t, api, dataDir); await api._profileMigrationReady;
  const game = { id: 'portable-review', started: true, finished: true, contentLocale: 'en-US', day: 2, phase: 'over', winner: 'wolf',
    players: [{ seat: 1, name: 'Player', role: 'admirer', isHuman: true, alive: true }, { seat: 2, name: 'Two', role: 'wolf', alive: true }],
    events: [{ seq: 1, day: 2, type: 'speech', data: { seat: 1, text: 'Public evidence.' } }], board: { admirer: 1, wolf: 1 }, rules: {}, crush: { 1: 2 } };
  const file = path.join(api.saveDir, game.id + '.json'), owner = api.defaultProfileId;
  const doc = { schemaVersion: 2, ownerProfileId: owner, ownerNicknameSnapshot: 'Snapshot', ownerEnglishNameSnapshot: 'Snapshot', ownerHumanSeat: 1,
    tokens: { player: 'PRIVATE-PLAYER', god: 'PRIVATE-GOD' }, mock: false, game, review: null, anchor: { events: game.events }, savedAt: 1 };
  fs.writeFileSync(file, JSON.stringify(doc));
  const review = result(), job = { schemaVersion: 1, gameId: game.id, ownerProfileId: owner,
    requestId: crypto.randomUUID(), runtimeId: crypto.randomUUID(), sourceHash: sourceHash(game), status: 'done', revision: 2, seat: 1,
    at: review.at, contentLocale: 'en-US', review };
  await api.reviewJobs.write(job);
  const server = http.createServer(createRequestHandler({ api, logger: silent, serveWeb() {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const call = async (route, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + route, { method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };
  const history = `/api/profiles/${owner}/games/${game.id}/review`, exp = `/api/profiles/${owner}/export`;
  return { api, dataDir, owner, game, doc, file, job, review, call, history, exp };
}

test('completed review transfer preserves exact text/bilingual copies, strips task authority and rejects malformed completed records', () => {
  const game = { contentLocale: 'en-US', players: [{ seat: 1 }] }, review = { ...result(), requestId: 'SECRET-ID', token: 'SECRET-TOKEN',
    priorRequests: ['SECRET-PRIOR'], persistence: 'recovery', displayTexts: { 'en-US': 'Exact English.', 'zh-CN': '原文', extra: 'SECRET-EXTRA' } };
  const copy = completedReview(review, game); assert.equal(copy.text, review.text); assert.deepEqual(copy.displayTexts, { 'zh-CN': '原文', 'en-US': 'Exact English.' });
  assert.doesNotMatch(JSON.stringify(copy), /SECRET|requestId|persistence|priorRequests/);
  assert.equal(completedReview(null, game), null);
  for (const patch of [{ status: 'running' }, { status: 'error' }, { mode: 'invented' }, { text: '' }, { seat: 2 }, { at: null },
    { contentLocale: 'zh-CN' }, { displayTexts: [] }, { displayTexts: { 'en-US': 42 } }, { displayTexts: { 'en-US': 'x'.repeat(32001) } }]) {
    assert.throws(() => completedReview({ ...result(), ...patch }, game), { code: 400, errorCode: 'REVIEW_TRANSFER_INVALID' });
  }
});

test('real HTTP history sync after restart writes only the owned finished archive, preserves job bytes and never calls a model', async t => {
  const f = await fixture(t), beforeJob = fs.readFileSync(f.api.reviewJobs.file(f.game.id)), old = llm.chatCompletion; let calls = 0;
  llm.chatCompletion = async () => { calls++; throw Error('No provider call permitted'); };
  try {
    f.api.keyBindingValid = () => false;
    assert.equal((await f.call(f.history)).body.review.persistence, 'recovery'); assert.equal(f.api.games.size, 0);
    const responses = await Promise.all([f.call(f.history + '/save', { method: 'POST' }), f.call(f.history + '/save', { method: 'POST' })]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    const saved = JSON.parse(fs.readFileSync(f.file)); assert.deepEqual(saved.review, f.review);
    assert.deepEqual(saved.game, f.game); assert.deepEqual(saved.tokens, f.doc.tokens); assert.deepEqual(saved.anchor, f.doc.anchor);
    assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.game.id)), beforeJob);
    const entry = f.api.games.get(f.game.id); assert.equal(entry.running, undefined); assert.equal(entry.game.finished, true);
    f.api.games.delete(f.game.id); assert.equal((await f.call(f.history)).body.review.persistence, 'saved'); assert.equal(calls, 0);
    assert.equal((await f.call(f.history + '/save')).status, 405);
    assert.equal((await f.call(f.history + '/save', { method: 'POST', headers: { Origin: 'https://untrusted.invalid' } })).status, 401);
    const management = f.api.auth.isManagement; f.api.auth.isManagement = () => false;
    try { assert.equal((await f.call(f.history + '/save', { method: 'POST' })).status, 401); }
    finally { f.api.auth.isManagement = management; }
    const other = await f.api.profiles.create({ nickname: 'Other' });
    assert.equal((await f.call(f.history.replace(f.owner, other.id) + '/save', { method: 'POST' })).status, 404);
  } finally { llm.chatCompletion = old; }
});

test('failed history sync stays recoverable; export reads that result without repairing files and HTTP import/re-export retains it under new IDs', async t => {
  const f = await fixture(t), beforeJob = fs.readFileSync(f.api.reviewJobs.file(f.game.id)), beforeArchive = fs.readFileSync(f.file), save = f.api.saveGame;
  f.api.saveGame = async () => false;
  try {
    const failed = await f.call(f.history + '/save', { method: 'POST' }); assert.equal(failed.status, 503); assert.equal(failed.body.persistence, 'recovery');
    assert.deepEqual(fs.readFileSync(f.file), beforeArchive); assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.game.id)), beforeJob);
    const exp = await f.call(f.exp); assert.equal(exp.status, 200); assert.equal(exp.body.manifest.exportVersion, 5); assert.equal(exp.body.manifest.counts.reviews, 1);
    assert.deepEqual(exp.body.games[0].review, f.review); assert.deepEqual(exp.body.games[0].crush, { 1: 2 });
    assert.doesNotMatch(JSON.stringify(exp.body), /PRIVATE|requestId|runtimeId|sourceHash|priorRequests/);
    assert.deepEqual(fs.readFileSync(f.file), beforeArchive); assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.game.id)), beforeJob);
    assert.equal(transfer.previewImport(transfer.validateImportPackage(exp.body)).reviews, 1);
    const imported = await f.call('/api/profiles/import', { method: 'POST', body: { package: exp.body } }); assert.equal(imported.status, 200);
    const newId = imported.body.gameMap[f.game.id], newPid = imported.body.profileId;
    assert.notEqual(newId, f.game.id); assert.notEqual(newPid, f.owner); assert.equal(f.api.reviewJobs.read(newId), null);
    const read = await f.call(`/api/profiles/${newPid}/games/${newId}/review`); assert.equal(read.status, 200); assert.equal(read.body.review.persistence, 'saved');
    assert.equal(read.body.review.text, f.review.text);
    const newDoc = JSON.parse(fs.readFileSync(path.join(f.api.saveDir, newId + '.json'))); assert.deepEqual(newDoc.review, f.review);
    assert.equal(newDoc.game.review, undefined); assert.deepEqual(newDoc.game.crush, { 1: 2 }); assert.deepEqual(newDoc.tokens, {});
    const again = await f.call(`/api/profiles/${newPid}/export`); assert.equal(again.status, 200); assert.deepEqual(again.body.games[0].review, f.review);
  } finally { f.api.saveGame = save; }
});

test('legacy versions stay importable; malformed or in-flight review rejects a whole v5 package before creating a profile/save', async t => {
  const f = await fixture(t), pkg = (await f.call(f.exp)).body;
  for (const version of [1, 2, 3, 4]) {
    const old = structuredClone(pkg); old.manifest.exportVersion = version; delete old.games[0].review;
    if (version < 3) delete old.historyDisplays;
    if (version < 4) delete old.privateDisplays;
    assert.doesNotThrow(() => transfer.validateImportPackage(old));
    old.games[0].review = f.review; assert.throws(() => transfer.validateImportPackage(old), { code: 400 });
  }
  const before = f.api.profiles.list().length, files = fs.readdirSync(f.api.saveDir).sort();
  for (const patch of [{ status: 'running' }, { text: 'x'.repeat(32001) }, { contentLocale: 'zh-CN' }, { seat: 99 }]) {
    const bad = structuredClone(pkg); bad.games.push({ ...bad.games[0], id: 'bad-second', review: { ...f.review, ...patch } });
    const r = await f.call('/api/profiles/import', { method: 'POST', body: { package: bad } }); assert.equal(r.status, 400);
    assert.equal(f.api.profiles.list().length, before); assert.deepEqual(fs.readdirSync(f.api.saveDir).sort(), files);
  }
  const bad = structuredClone(pkg); bad.games[0].crush = { 1: 99 }; assert.throws(() => transfer.validateImportPackage(bad), { code: 400 });
});

test('history sync/export fail closed on a stale/corrupt job; interrupted tasks export only the earlier completed result, not retry authority', async t => {
  const f = await fixture(t), jobFile = f.api.reviewJobs.file(f.game.id), bytes = fs.readFileSync(jobFile);
  await f.api.reviewJobs.write({ ...f.job, revision: 3, sourceHash: 'f'.repeat(64) });
  assert.equal((await f.call(f.history + '/save', { method: 'POST' })).status, 409); assert.equal((await f.call(f.exp)).status, 409);
  fs.writeFileSync(jobFile, '{broken'); assert.equal((await f.call(f.history + '/save', { method: 'POST' })).status, 503); assert.equal((await f.call(f.exp)).status, 503);
  fs.writeFileSync(jobFile, bytes);
  const earlier = { ...result(), text: 'Earlier completed result.' }; fs.writeFileSync(f.file, JSON.stringify({ ...f.doc, review: earlier }));
  await f.api.reviewJobs.write({ ...f.job, status: 'running', review: undefined, revision: 4 });
  assert.equal((await f.call(f.history)).body.review.status, 'interrupted'); assert.equal((await f.call(f.history + '/save', { method: 'POST' })).status, 409);
  const exp = await f.call(f.exp); assert.equal(exp.status, 200); assert.equal(exp.body.games[0].review.text, earlier.text);
  assert.doesNotMatch(JSON.stringify(exp.body), /requestId|runtimeId|mayHaveCharged|confirmRetry/);
});

test('live save shares generation admission: queued stale save cannot overwrite a newly running review or its durable result', async t => {
  const f = await fixture(t); assert.equal((await f.call(f.history + '/save', { method: 'POST' })).status, 200);
  const entry = f.api.games.get(f.game.id), archive = fs.readFileSync(f.file), job = fs.readFileSync(f.api.reviewJobs.file(f.game.id));
  let release, admitted;
  const ready = new Promise(resolve => { admitted = resolve; });
  const admission = f.api.reviewJobs.serialize(f.game.id, () => { admitted(); return new Promise(resolve => { release = resolve; }); });
  await ready;
  let received; const arrived = new Promise(resolve => { received = resolve; }), originalSave = f.api.retryReviewSave;
  f.api.retryReviewSave = (...args) => { received(); return originalSave.apply(f.api, args); };
  const save = f.call(`/api/games/${f.game.id}/review/save`, { method: 'POST', body: { token: entry.tokens.player } });
  await arrived;
  try {
    const pending = await Promise.race([save.then(() => 'completed'), new Promise(resolve => setTimeout(() => resolve('held'), 30))]);
    assert.equal(pending, 'held'); assert.deepEqual(fs.readFileSync(f.file), archive); assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.game.id)), job);
    entry.review = { status: 'running', seat: 1, at: Date.now() };
  } finally { release(); await admission; }
  const result = await save; assert.equal(result.status, 409); assert.equal(result.body.errorCode, 'REVIEW_NOT_READY');
  assert.deepEqual(fs.readFileSync(f.file), archive); assert.deepEqual(fs.readFileSync(f.api.reviewJobs.file(f.game.id)), job);
});
