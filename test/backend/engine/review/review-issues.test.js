'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { ReviewJobStore, sourceHash } = require('../../../../src/reviews/jobs');
const Reader = require('../../../../web/shared/review-reader');
const { Game } = require('../../../../src/engine/game/game');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
async function fixture(t) {
  const dir = makeDataDir('review-issues'), { api } = makeApiIn(dir);
  terminateAfter(t, api, dir); await api._profileMigrationReady;
  const game = new Game({ id: 'issue-A', contentLocale: 'en-US', board: { wolf: 1, villager: 3 }, logger: silent,
    players: [{ name: 'Player', isHuman: true }, { name: 'Two' }, { name: 'Three' }, { name: 'Four' }] });
  game.players.forEach((p, i) => { p.role = i === 1 ? 'wolf' : 'villager'; });
  Object.assign(game, { started: true, finished: true, day: 2, phase: 'over', winner: 'good', events: [] });
  const review = { status: 'done', mode: 'ai', seat: 1, at: 100, contentLocale: 'en-US', text: 'An earlier completed review.' };
  const entry = { game, mock: false, ownerProfileId: api.defaultProfileId, tokens: { player: 'qa-token', god: 'qa-god' }, review };
  api.games.set(game.id, entry); assert.equal(await api.saveGame(entry, { force: true }), true);
  const server = http.createServer(createRequestHandler({ api, logger: silent, serveWeb() {} }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.close(r); server.closeAllConnections(); }));
  const call = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, body === undefined ? undefined
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  return { api, game, entry, review, call, history: `/api/profiles/${entry.ownerProfileId}/games/${game.id}/review`,
    live: `/api/games/${game.id}/review?token=qa-token`, file: api.reviewJobs.file(game.id) };
}
test('malformed main and pending JSON are corruption, not a permission error; reads leave bytes unchanged', async t => {
  const dir = makeDataDir('review-issue-store'), store = new ReviewJobStore(path.join(dir, 'jobs'));
  t.after(() => require('../../../helpers/helpers-tmpdir').dispose(dir));
  for (const suffix of ['', '.pending']) {
    const file = store.file('A') + suffix; fs.writeFileSync(file, '{broken');
    assert.throws(() => store.read('A'), { code: 503, errorCode: 'REVIEW_JOB_CORRUPT' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); fs.unlinkSync(file);
  }
});
test('owned corrupt review reads fail closed yet expose only a verified archived review, with no model or writes', async t => {
  const f = await fixture(t); fs.writeFileSync(f.file, '{SECRET-BAD-JOB');
  const archive = path.join(f.api.saveDir, f.game.id + '.json'), before = fs.readFileSync(archive);
  for (const route of [f.live, f.history]) {
    const reply = await f.call(route); assert.equal(reply.status, 503); assert.equal(reply.data.errorCode, 'REVIEW_JOB_CORRUPT');
    assert.equal(reply.data.reviewIssue.code, 'REVIEW_JOB_CORRUPT');
    assert.equal(reply.data.reviewIssue.archivedReview.text, f.review.text);
    assert.equal(reply.data.reviewIssue.archivedReview.persistence, 'saved');
    assert.doesNotMatch(JSON.stringify(reply.data), /SECRET|qa-token|qa-god|review-jobs|runtimeId|sourceHash/);
  }
  assert.deepEqual(fs.readFileSync(archive), before); assert.equal(fs.readFileSync(f.file, 'utf8'), '{SECRET-BAD-JOB');
  assert.equal(f.entry.reviewAbort, undefined);
  assert.equal((await f.call(f.live.replace('qa-token', 'wrong'))).status, 403);
  const other = await f.api.profiles.create({ nickname: 'Other' });
  assert.equal((await f.call(f.history.replace(f.entry.ownerProfileId, other.id))).status, 404);
});
test('a stale source cannot borrow another snapshot’s archived review or silently start a new job', async t => {
  const f = await fixture(t);
  await f.api.reviewJobs.write({ schemaVersion: 1, gameId: f.game.id, ownerProfileId: f.entry.ownerProfileId,
    requestId: crypto.randomUUID(), runtimeId: crypto.randomUUID(), sourceHash: 'a'.repeat(64),
    status: 'running', revision: 1, seat: 1, contentLocale: 'en-US', at: 100 });
  const bytes = fs.readFileSync(f.file); f.game.day = 3;
  const res = await f.call(f.live); assert.equal(res.status, 409); assert.equal(res.data.errorCode, 'REVIEW_SOURCE_CHANGED');
  assert.equal(res.data.reviewIssue.archivedReview, null);
  f.api.keyBindingValid = () => true;
  const attempt = await f.call(`/api/games/${f.game.id}/review`, { token: 'qa-token', seat: 1, regenerate: true, requestId: crypto.randomUUID() });
  assert.equal(attempt.status, 409); assert.deepEqual(fs.readFileSync(f.file), bytes); assert.equal(f.entry.reviewAbort, undefined);
});

test('an older archive with events only in its anchor remains independently verifiable without rewriting it', async t => {
  const f = await fixture(t), events = [{ seq: 1, type: 'phase', day: 2, actor: null, visibleTo: 'all', data: { code: 'over' } }];
  f.game.events = events;
  const archive = path.join(f.api.saveDir, f.game.id + '.json'), doc = JSON.parse(fs.readFileSync(archive, 'utf8'));
  doc.game.events = []; doc.anchor = { ...(doc.anchor || {}), events };
  fs.writeFileSync(archive, JSON.stringify(doc)); fs.writeFileSync(f.file, '{broken');
  const bytes = fs.readFileSync(archive), r = await f.call(f.history);
  assert.equal(r.status, 503); assert.equal(r.data.reviewIssue.archivedReview.text, f.review.text);
  assert.deepEqual(fs.readFileSync(archive), bytes); assert.equal(fs.readFileSync(f.file, 'utf8'), '{broken');
});
test('our current-process in-flight intent ignores a partial pending write rather than diagnosing corruption', async t => {
  const f = await fixture(t), job = { schemaVersion: 1, gameId: f.game.id, ownerProfileId: f.entry.ownerProfileId,
    requestId: crypto.randomUUID(), runtimeId: f.api.reviewRuntimeId, sourceHash: sourceHash(f.game),
    status: 'running', revision: 1, seat: 1, contentLocale: 'en-US', at: 100 };
  f.entry.reviewJob = job; f.entry.review = { status: 'running', seat: 1, at: 100 };
  fs.writeFileSync(f.file + '.pending', '{partial');
  const r = await f.call(f.live); assert.equal(r.status, 200); assert.equal(r.data.review.status, 'running');
  assert.equal(r.data.reviewIssue, undefined);
});
test('reader preserves classified read failures and never converts archived text into a completed current job', async () => {
  const calls = [], states = [], archived = { status: 'done', mode: 'ai', seat: 1, at: 100, contentLocale: 'en-US', text: 'Earlier', persistence: 'saved' };
  const r = Reader.create({ readUrl: '/read', postUrl: '/paid', isAlive: () => true,
    api: async method => { calls.push(method); throw Object.assign(Error('DO NOT SHOW RAW SECRET'), {
      errorCode: 'REVIEW_JOB_CORRUPT', response: { reviewIssue: { code: 'REVIEW_JOB_CORRUPT', archivedReview: archived, token: 'SECRET' } } }); },
    onState: (phase, review, issue) => states.push({ phase, review, issue }) });
  await r.read(); await r.read(); r.dispose();
  assert.deepEqual(calls, ['GET', 'GET']); assert.equal(states.at(-1).phase, 'read-error');
  assert.equal(states.at(-1).review, null); assert.equal(states.at(-1).issue.archivedReview.text, 'Earlier');
  assert.doesNotMatch(JSON.stringify(states), /SECRET|token/);
});

test('a classified issue locks generation and sync until an explicit successful read, without any hidden POST', async () => {
  let broken = true, offline = false; const calls = [], states = [];
  const r = Reader.create({ readUrl: '/read', postUrl: '/paid', saveUrl: '/save', isAlive: () => true,
    api: async (method, url) => { calls.push({ method, url });
      if (offline) throw Error('offline');
      if (broken) throw Object.assign(Error('corrupt'), { errorCode: 'REVIEW_JOB_CORRUPT' });
      return { review: null };
    }, onState: (phase, review, issue) => states.push({ phase, review, issue }) });
  await r.read(); await r.generate(); await r.retrySave();
  assert.deepEqual(calls, [{ method: 'GET', url: '/read' }]);
  offline = true; await r.read(); assert.equal(states.at(-1).issue.code, 'REVIEW_JOB_CORRUPT');
  offline = false; broken = false; await r.read(); assert.equal(states.at(-1).phase, 'empty'); assert.equal(states.at(-1).issue, null);
  assert.ok(calls.every(c => c.method === 'GET'));
  await r.generate(); assert.equal(calls.filter(c => c.method === 'POST').length, 1); r.dispose();
});

test('diagnostic payload is allowlisted, limits archived content and never promotes an incomplete result', () => {
  const valid = { status: 'done', mode: 'rule', persistence: 'saved', text: 'Earlier', seat: 1, contentLocale: 'en-US', tokens: 'SECRET',
    displayTexts: { 'en-US': 'English', 'zh-CN': '中文', extra: 'SECRET' } };
  const normalize = archived => Reader.issueFrom({ errorCode: 'REVIEW_JOB_CORRUPT', response: {
    reviewIssue: { code: 'REVIEW_JOB_CORRUPT', archivedReview: archived, path: 'SECRET' } } });
  assert.doesNotMatch(JSON.stringify(normalize(valid)), /SECRET|tokens|path|extra/);
  for (const patch of [{ status: 'running' }, { mode: 'unknown' }, { persistence: 'failed' }, { contentLocale: 'xx' }, { seat: 0 }, { text: 'x'.repeat(32001) }]) {
    assert.equal(normalize({ ...valid, ...patch }).archivedReview, null);
  }
  assert.equal(Reader.issueFrom({ message: 'REVIEW_JOB_CORRUPT' }), null);
  assert.equal(Reader.issueFrom({ errorCode: 'UNKNOWN', response: { reviewIssue: { code: 'REVIEW_JOB_CORRUPT' } } }), null);
  assert.equal(Reader.issueFrom({ errorCode: 'REVIEW_JOB_CORRUPT', response: { reviewIssue: { code: 'REVIEW_SOURCE_CHANGED', archivedReview: valid } } }).archivedReview, null);
});

test('diagnostics differentiate filesystem failures from corrupt records and do not alter their contents', async t => {
  const f = await fixture(t); fs.writeFileSync(f.file, '{keep');
  const original = fs.statSync; fs.statSync = (target, ...args) => {
    if (target === f.file) throw Object.assign(Error('PRIVATE PATH'), { code: 'EPERM' });
    return original(target, ...args);
  };
  try {
    const r = await f.call(f.history); assert.equal(r.status, 503); assert.equal(r.data.reviewIssue.code, 'REVIEW_JOB_UNAVAILABLE');
    assert.equal(r.data.reviewIssue.archivedReview.text, f.review.text); assert.doesNotMatch(JSON.stringify(r.data), /PRIVATE PATH/);
  } finally { fs.statSync = original; }
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{keep');
});
