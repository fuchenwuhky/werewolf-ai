'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { projectReview, snapshot } = require('../../../../src/reviews/display');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const llm = require('../../../../src/ai/gateway/llm/llm'), Display = require('../../../../web/shared/game-locale');
function game() {
  return { id: 'saved-review', finished: true, contentLocale: 'en-US', started: true, day: 2, phase: 'over', winner: 'good',
    rules: {}, board: { witch: 1, wolf: 1, villager: 2 }, players: [
      { seat: 1, name: '中文玩家', role: 'witch', isHuman: true, alive: true },
      { seat: 2, name: '狼', role: 'wolf', alive: false }, { seat: 3, name: '村民', role: 'villager', alive: true },
      { seat: 4, name: '第四座位', role: 'villager', alive: true }],
    events: [{ seq: 1, type: 'witch_action', actor: 1, day: 1, phase: 'night', visibleTo: [1], data: { antidote: true, killTarget: 3 } },
      { seq: 2, type: 'vote_reveal', day: 2, phase: 'vote', visibleTo: 'all', data: { votes: [{ seat: 1, target: 2 }] } }] };
}
const oldReview = () => ({ status: 'done', mode: 'rule', text: '旧规则点评：原文保留', seat: 1, at: 10 });
const noHan = text => assert.doesNotMatch(text, /\p{Script=Han}/u);

test('old rule display is reconstructed from validated saved facts without replay, mutation or pretending to be AI', () => {
  const source = game(), review = oldReview(), before = JSON.stringify([source, review]);
  const result = projectReview(review, { game: source, mock: true });
  assert.equal(result.text, review.text); assert.equal(result.contentLocale, 'en-US'); assert.equal(result.displayOrigin, 'saved-facts');
  assert.equal(result.fallbackReasonCode, 'mock'); assert.match(result.displayTexts['en-US'], /not by AI/);
  assert.match(result.displayTexts['en-US'], /potion use alone does not prove survival/); noHan(Display.reviewText(result, 'en-US'));
  assert.equal(JSON.stringify([source, review]), before); assert.equal(snapshot(source, source.events).agents, undefined);
});

test('existing rule copies and AI originals are preserved, untrusted extra metadata is excluded', () => {
  const existing = { ...oldReview(), displayTexts: { 'en-US': 'Saved English copy', 'zh-CN': '保存的中文版本' }, tokens: 'NEVER-COPY', memory: 'NEVER-COPY' };
  const result = projectReview(existing, { game: game() });
  assert.deepEqual(result.displayTexts, existing.displayTexts); assert.equal(result.displayOrigin, undefined);
  assert.ok(!JSON.stringify(result).includes('NEVER-COPY'));
  const ai = { ...existing, mode: 'ai', text: 'An original AI review.' };
  const out = projectReview(ai, { game: game() }); assert.equal(out.text, ai.text); assert.equal(out.displayTexts, null);
  assert.equal(out.displayOrigin, undefined); assert.equal(Display.reviewText(out, 'en-US'), ai.text);
  const partial = projectReview({ ...oldReview(), displayTexts: { 'zh-CN': '保留版本' } }, { game: game() });
  assert.equal(partial.displayTexts['zh-CN'], '保留版本'); noHan(partial.displayTexts['en-US']);
});

test('damaged or unfinished snapshots do not produce guessed English facts; only supported review states project', () => {
  for (const alter of [g => { g.finished = false; }, g => { g.players = []; }, g => { g.players[0].seat = 0; },
    g => { g.players[1].seat = 1; }, g => { g.players[1].role = 'unrecognised'; }, g => { g.events = null; },
    g => { g.events[0].data = []; }, g => { g.events[0].day = -1; }]) {
    const g = game(); alter(g);
    const result = projectReview(oldReview(), { game: g }); assert.equal(result.displayUnavailable, true); assert.equal(result.displayTexts, null);
    assert.equal(result.text, oldReview().text);
  }
  for (const bad of [null, [], {}, { status: 'wrong' }]) assert.equal(projectReview(bad), null);
  const r = projectReview({ status: 'running', text: {}, seat: '1', at: Infinity });
  assert.equal(r.text, ''); assert.equal(r.seat, null); assert.equal(r.at, null);
});

async function fixture(t) {
  const dataDir = makeDataDir('saved-review'), { api } = makeApiIn(dataDir, { config: { get: () => ({ apiKey: '', journal: false }), save() {} } });
  terminateAfter(t, api, dataDir); await api._profileMigrationReady;
  const owner = api.profiles.get(api.defaultProfileId), g = game(), doc = { schemaVersion: 2, ownerProfileId: owner.id, mock: true, game: g, review: oldReview() };
  const file = path.join(dataDir, 'saves', g.id + '.json');
  const write = () => fs.writeFileSync(file, JSON.stringify(doc)); write();
  const handler = createRequestHandler({ api, logger: { error() {} }, serveWeb() {} });
  const server = http.createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const route = '/api/profiles/' + owner.id + '/games/' + g.id + '/review';
  const call = async (url = route, options = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + url, options);
    return { status: response.status, body: await response.json() };
  };
  return { api, owner, g, doc, file, write, route, call };
}

test('real HTTP disk review reads without constructing live games, paying for a model, or modifying any stored byte', async t => {
  const f = await fixture(t), bytes = fs.readFileSync(f.file), old = llm.chatCompletion; let calls = 0;
  try {
    llm.chatCompletion = async () => { calls++; throw Error('NO_PAID_CALL'); };
    const first = await f.call(); assert.equal(first.status, 200); assert.equal(first.body.gameId, f.g.id);
    const review = first.body.review; assert.equal(review.displayOrigin, 'saved-facts'); noHan(review.displayTexts['en-US']);
    assert.equal(review.text, f.doc.review.text); assert.equal((await f.call()).body.review.text, review.text);
    assert.equal(calls, 0); assert.equal(f.api.games.size, 0); assert.deepEqual(fs.readFileSync(f.file), bytes);
    const publicPage = await f.call(f.route.replace(/\/review$/, '/history') + '?displayLocale=en-US');
    assert.equal(publicPage.status, 200); assert.equal(publicPage.body.review, undefined);
    assert.doesNotMatch(JSON.stringify(publicPage.body), /旧规则|saved-facts|witch_action/);
  } finally { llm.chatCompletion = old; }
});

test('real HTTP read is management-only, owner-scoped, finished-only and rejects writes', async t => {
  const f = await fixture(t), other = await f.api.profiles.create({ nickname: 'Other' });
  const missing = await f.call(f.route.replace(f.g.id, 'missing'));
  assert.equal(missing.status, 404); assert.deepEqual(await f.call(f.route.replace(f.owner.id, other.id)), missing);
  f.doc.game.finished = false; f.write(); assert.equal((await f.call()).status, 409);
  f.doc.game.finished = true; f.write();
  assert.equal((await f.call(f.route, { method: 'POST' })).status, 405);
  assert.equal((await f.call(f.route, { headers: { Origin: 'https://attacker.invalid' } })).status, 401);
  const old = f.api.auth.isManagement; f.api.auth.isManagement = () => false;
  assert.equal((await f.call()).status, 401); assert.deepEqual(await f.call(), await f.call(f.route.replace(f.g.id, 'missing')));
  f.api.auth.isManagement = old;
  await f.api.profiles.update(f.owner.id, { expectedRevision: f.owner.revision, archive: true });
  assert.equal((await f.call()).status, 404);
});

test('saved status tracks live running/completed reviews but never loads a game or masks an unfinished live match', async t => {
  const f = await fixture(t), entry = { game: f.g, ownerProfileId: f.owner.id, mock: true, review: { status: 'running', seat: 1 } };
  f.api.games.set(f.g.id, entry); assert.equal((await f.call()).body.review.status, 'running');
  entry.review = { status: 'done', mode: 'ai', text: 'Recorded decisions need cautious interpretation.', contentLocale: 'en-US', seat: 1 };
  assert.equal((await f.call()).body.review.text, entry.review.text);
  entry.game.finished = false; assert.equal((await f.call()).status, 409); entry.game.finished = true;
  f.api.games.delete(f.g.id); assert.equal((await f.call()).body.review.displayOrigin, 'saved-facts');
  f.doc.review = null; f.write(); assert.equal((await f.call()).body.review, null);
});

test('real HTTP 202 review is readable while pending and completes after reopening with just one simulated provider call', async t => {
  const f = await fixture(t), { Game } = require('../../../../src/engine/game/game');
  const live = new Game({ id: f.g.id, contentLocale: 'en-US', board: f.g.board, players: f.g.players.map(p => ({ name: p.name, isHuman: p.isHuman })),
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  live.players.forEach((p, i) => Object.assign(p, f.g.players[i]));
  Object.assign(live, { started: true, finished: true, winner: 'good', day: 2, phase: 'over', events: f.g.events });
  const entry = { game: live, mock: false, tokens: { player: 'qa-player', god: 'qa-god' }, ownerProfileId: f.owner.id, running: false, createdAt: Date.now(), lastAccess: Date.now() };
  f.api.games.set(live.id, entry); f.api.keyBindingValid = () => true;
  const previous = llm.chatCompletion; let release, calls = 0;
  try {
    llm.chatCompletion = () => { calls++; return new Promise(resolve => { release = resolve; }); };
    const first = await f.call('/api/games/' + live.id + '/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'qa-player', seat: 1 }) });
    assert.equal(first.status, 202); assert.equal((await f.call()).body.review.status, 'running');
    assert.equal((await f.call('/api/games/' + live.id + '/review?token=qa-player')).body.review.status, 'running');
    release({ content: 'Your recorded potion use and exile vote support a cautious assessment.' });
    for (let n = 0; n < 30 && entry.review.status === 'running'; n++) await new Promise(resolve => setImmediate(resolve));
    const reopened = await f.call(); assert.equal(reopened.body.review.status, 'done'); assert.equal(reopened.body.review.mode, 'ai');
    assert.equal(calls, 1); assert.match(reopened.body.review.text, /recorded potion use/);
    await f.api.saveGame(entry, { force: true }); f.api.games.delete(live.id);
    assert.equal((await f.call()).body.review.text, reopened.body.review.text);
    assert.equal((await f.call('/api/games/' + live.id + '/review?token=invalid')).status, 404);
  } finally { llm.chatCompletion = previous; }
});

test('anchor-only archived facts can reformat old reviews; corrupt disk records return an error, not an invented review', async t => {
  const f = await fixture(t);
  f.doc.anchor = { events: f.doc.game.events }; delete f.doc.game.events; f.write();
  assert.equal((await f.call()).body.review.displayOrigin, 'saved-facts');
  fs.writeFileSync(f.file, '{bad'); assert.equal((await f.call()).status, 500);
});

function liveEntry(f) {
  const { Game } = require('../../../../src/engine/game/game');
  const g = new Game({ id: f.g.id, contentLocale: 'en-US', board: f.g.board, players: f.g.players.map(p => ({ name: p.name, isHuman: p.isHuman })),
    logger: { debug() {}, info() {}, warn() {}, error() {} } });
  g.players.forEach((p, i) => Object.assign(p, f.g.players[i]));
  Object.assign(g, { started: true, finished: true, winner: 'good', day: 2, phase: 'over', events: f.g.events });
  const entry = { game: g, mock: true, tokens: { player: 'qa-player', god: 'qa-god' }, ownerProfileId: f.owner.id,
    running: false, createdAt: Date.now(), lastAccess: Date.now() };
  f.api.games.set(g.id, entry); return entry;
}
const reviewPost = (f, suffix = '') => f.call('/api/games/' + f.g.id + '/review' + suffix, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'qa-player', seat: 1 }),
});

test('real HTTP write failure retains generated review, reports unsaved status and retries disk only without provider calls', async t => {
  const f = await fixture(t), entry = liveEntry(f), write = fs.promises.writeFile, oldLLM = llm.chatCompletion;
  let calls = 0;
  try {
    llm.chatCompletion = async () => { calls++; throw Error('FORBIDDEN'); };
    fs.promises.writeFile = async (file, ...args) => {
      if (file === f.file + '.tmp') throw Object.assign(Error('injected disk failure'), { code: 'EPERM' });
      return write.call(fs.promises, file, ...args);
    };
    const failed = await reviewPost(f); assert.equal(failed.status, 503); assert.equal(failed.body.ok, false);
    assert.equal(failed.body.errorCode, 'REVIEW_SAVE_FAILED');
    const read = (await f.call()).body.review; assert.equal(read.status, 'done'); assert.equal(read.persistence, 'failed');
    assert.ok(read.text); assert.equal(entry.saveFailed, true); assert.equal(calls, 0);
    const regenerate = await f.call('/api/games/' + f.g.id + '/review', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'qa-player', seat: 1, regenerate: true }) });
    assert.equal(regenerate.status, 409); assert.equal(regenerate.body.errorCode, 'REVIEW_SAVE_REQUIRED'); assert.equal(entry.review.text, read.text);
    entry.lastAccess = 0; f.api.pruneGames(); assert.equal(f.api.games.get(f.g.id), entry, 'unsaved result must not be evicted');
    fs.promises.writeFile = write;
    const retry = await reviewPost(f, '/save'); assert.equal(retry.status, 200); assert.equal(retry.body.persistence, 'saved');
    assert.equal((await f.call()).body.review.text, read.text); assert.equal((await f.call()).body.review.persistence, 'saved');
    assert.equal(JSON.parse(fs.readFileSync(f.file)).review.text, read.text); assert.equal(calls, 0);
    f.api.games.delete(f.g.id); assert.equal((await f.call()).body.review.text, read.text);
  } finally { fs.promises.writeFile = write; llm.chatCompletion = oldLLM; }
});

test('a review arriving during a terminal snapshot becomes dirty and the queued follow-up really persists it', async t => {
  const f = await fixture(t), entry = liveEntry(f), write = fs.promises.writeFile;
  let release, started; const firstWrite = new Promise(resolve => { started = resolve; }); let held = false;
  try {
    fs.promises.writeFile = async (file, ...args) => {
      if (file === f.file + '.tmp' && !held) {
        held = true; started(); await new Promise(resolve => { release = resolve; });
      }
      return write.call(fs.promises, file, ...args);
    };
    const first = f.api.saveGame(entry, { force: true }); await firstWrite;
    f.api._setReview(entry, { status: 'done', mode: 'ai', text: 'A newly generated review must survive.', seat: 1, contentLocale: 'en-US' });
    const queued = f.api.saveGame(entry); release(); await first; await queued;
    if (entry.saving) await entry.savePromise;
    const saved = JSON.parse(fs.readFileSync(f.file)); assert.equal(saved.review.text, entry.review.text);
    assert.equal(entry.savedReviewRevision, entry.reviewRevision); assert.equal(entry.reviewPersistence, 'saved');
    assert.equal(await f.api.saveGame(entry), false, 'the now-current snapshot may skip redundant writes');
  } finally { release?.(); fs.promises.writeFile = write; if (entry.saving) await entry.savePromise; }
});

test('save-only route remains authenticated and does not need a model binding or allow missing results', async t => {
  const f = await fixture(t), entry = liveEntry(f);
  assert.equal((await reviewPost(f, '/save')).status, 409);
  f.api._setReview(entry, { ...oldReview(), mode: 'ai', text: 'Already generated.' });
  entry.mock = false; f.api.keyBindingValid = () => false;
  const bad = await f.call('/api/games/' + f.g.id + '/review/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) });
  assert.equal(bad.status, 403); assert.equal(entry.reviewPersistence, 'pending');
  assert.equal((await reviewPost(f, '/save')).status, 200);
  entry.game.finished = false; assert.equal((await reviewPost(f, '/save')).status, 409);
});

test('serialization failure is unsaved, not success; save-only retry preserves the exact result', async t => {
  const f = await fixture(t), entry = liveEntry(f), serialize = entry.game.toJSON;
  f.api._setReview(entry, { ...oldReview(), text: 'Exact preserved review.' });
  entry.game.toJSON = () => { throw Error('injected serialization failure'); };
  assert.equal((await reviewPost(f, '/save')).status, 503); assert.equal(entry.reviewPersistence, 'failed');
  assert.equal(entry.saveFailed, true); assert.equal(entry.review.text, 'Exact preserved review.');
  entry.game.toJSON = serialize;
  assert.equal((await reviewPost(f, '/save')).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).review.text, 'Exact preserved review.');
});

test('both stream fingerprints change for save status and equal-length regenerated text without a new game event', async t => {
  const f = await fixture(t), entry = liveEntry(f);
  f.api._setReview(entry, { status: 'done', mode: 'ai', text: 'AAAA', seat: 1 });
  const cheap = f.api.cheapSignature(entry, 1), view = f.api.buildView(entry, 1), full = f.api.streamSignature(entry, 1, view);
  entry.reviewPersistence = 'failed';
  assert.notEqual(f.api.cheapSignature(entry, 1), cheap);
  assert.notEqual(f.api.streamSignature(entry, 1, f.api.buildView(entry, 1)), full);
  const changed = f.api.cheapSignature(entry, 1);
  f.api._setReview(entry, { status: 'done', mode: 'ai', text: 'BBBB', seat: 1 });
  assert.notEqual(f.api.cheapSignature(entry, 1), changed);
});
