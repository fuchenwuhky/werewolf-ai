'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const { createRequestHandler } = require('../../../../src/platform/request/handler');
const C = require('../../../../src/reviews/display-copy');
const { previewReviewTranslation, MAX_TOKENS } = require('../../../../src/translations/review-preview');
const L = require('../../../../web/shared/game-locale');
async function fixture(t) {
  const dataDir = makeDataDir('review-display'), { api } = makeApiIn(dataDir, { config: { get: () => ({ apiKey: 'qa-never-send', baseUrl: 'https://invalid.invalid/v1', model: 'qa-model', journal: false }), save() {} } }); terminateAfter(t, api, dataDir); await api._profileMigrationReady;
  const pid = api.defaultProfileId, gid = 'old-review';
  const game = { id: gid, started: true, finished: true, contentLocale: 'zh-CN', phase: 'over', day: 2, winner: 'good',
    players: [{ seat: 1, name: '玩家', role: 'villager', isHuman: true, alive: true }, { seat: 2, name: '二号', role: 'wolf', alive: false }],
    events: [{ seq: 1, day: 1, type: 'speech', data: { seat: 1, text: '我只怀疑二号，尚未查验。' } }], board: { villager: 1, wolf: 1 }, rules: {} };
  const review = { status: 'done', mode: 'ai', seat: 1, at: 10, contentLocale: 'zh-CN', text: '一号只怀疑二号，没有查验。\n\n本局评分 5 分，下一轮应核对证据。' };
  const file = path.join(api.saveDir, gid + '.json'), doc = { schemaVersion: 2, ownerProfileId: pid, mock: false, game, review, savedAt: 10 };
  fs.writeFileSync(file, JSON.stringify(doc));
  const server = http.createServer(createRequestHandler({ api, logger: { error() {} }, serveWeb() {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const call = async (route, method = 'GET', body, headers = {}) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + route, { method, headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json() };
  };
  const root = `/api/profiles/${pid}/games/${gid}/review`, url = root + '/display';
  const request = { sourceHash: C.sourceHash(review), targetLocale: 'en-US', expectedRevision: 0, text: 'Seat 1 only suspected Seat 2; no check occurred.\n\nScore: 5. Check the evidence next round.' };
  return { api, pid, gid, file, doc, review, call, root, url, request };
}
test('real HTTP saved English copy is owner scoped, read-only to game/task, current in UI and portable through actual import/export', async t => {
  const f = await fixture(t), original = fs.readFileSync(f.file);
  assert.equal((await f.call(f.url)).body.status, 'missing');
  assert.equal((await f.call(f.url, 'PUT', f.request)).status, 200);
  assert.deepEqual(fs.readFileSync(f.file), original); assert.equal(f.api.reviewJobs.read(f.gid), null); assert.equal(f.api.games.size, 0);
  const read = (await f.call(f.root)).body.review;
  assert.equal(read.text, f.review.text); assert.equal(L.reviewText(read, 'en-US'), f.request.text); assert.equal(L.reviewText(read, 'zh-CN'), f.review.text);
  const pkg = (await f.call(`/api/profiles/${f.pid}/export`)).body;
  assert.equal(pkg.games[0].review.displayCopy.text, f.request.text);
  assert.doesNotMatch(JSON.stringify(pkg), /reviewTranslationJobs|requestId|runtimeId|tokens/);
  const imported = await f.call('/api/profiles/import', 'POST', { package: pkg }); assert.equal(imported.status, 200);
  const target = `/api/profiles/${imported.body.profileId}/games/${imported.body.gameMap[f.gid]}/review`;
  const copy = (await f.call(target)).body.review; assert.equal(copy.displayCopyStatus, 'current'); assert.equal(L.reviewText(copy, 'en-US'), f.request.text);
  assert.equal((await f.call(target + '/display')).body.translation.revision, 1);
  const again = await f.call(`/api/profiles/${imported.body.profileId}/export`); assert.equal(again.body.games[0].review.displayCopy.text, f.request.text);
});
test('concurrent HTTP edits share CAS: one wins, one 409; changed source never borrows stale English or loses old copy', async t => {
  const f = await fixture(t);
  const writes = await Promise.all([f.call(f.url, 'PUT', f.request), f.call(f.url, 'PUT', { ...f.request, text: 'Other English.' })]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
  const prior = (await f.call(f.url)).body.translation;
  f.doc.review.text = '已变化的新中文点评。'; fs.writeFileSync(f.file, JSON.stringify(f.doc));
  const changed = await f.call(f.root); assert.equal(changed.body.review.displayCopyStatus, 'stale');
  assert.doesNotMatch(L.reviewText(changed.body.review, 'en-US'), /汉|中|点评|Other English|Seat 1 only/);
  assert.equal((await f.call(f.url)).body.translation.text, prior.text);
  assert.equal((await f.call(f.url, 'PUT', { ...f.request, expectedRevision: 1 })).body.errorCode, 'REVIEW_DISPLAY_SOURCE_CHANGED');
});
test('management/trusted origin, real owner, archived owner, unfinished game and invalid text/record all fail before writes', async t => {
  const f = await fixture(t), other = await f.api.profiles.create({ nickname: 'Other' });
  assert.equal((await f.call(f.url, 'PUT', f.request, { Origin: 'https://hostile.invalid' })).status, 401);
  assert.equal((await f.call(f.url.replace(f.pid, other.id))).status, 404);
  for (const text of ['', '仍为中文', '\u0000', 'x'.repeat(32001)]) assert.equal((await f.call(f.url, 'PUT', { ...f.request, text })).status, 400);
  f.doc.game.finished = false; fs.writeFileSync(f.file, JSON.stringify(f.doc)); assert.equal((await f.call(f.url)).status, 409);
  await f.api.profiles.update(f.pid, { archive: true }); assert.equal((await f.call(f.url)).status, 404);
  assert.equal(fs.existsSync(f.api.reviewDisplays.file(f.pid, f.gid)), false);
});
test('preview requires explicit consent, is one bounded isolated call and never saves; source mutation rejects late translation', async t => {
  const f = await fixture(t); let calls = 0, signal;
  f.api.keyBindingValid = () => true;
  f.api._reviewTranslator = async (_cfg, source, options) => { calls++; signal = options.signal; assert.equal(source, f.review.text); return { text: f.request.text }; };
  assert.equal((await f.call(f.url + '/preview', 'POST', f.request)).status, 400); assert.equal(calls, 0);
  const translated = await f.call(f.url + '/preview', 'POST', { ...f.request, confirmPaid: true });
  assert.equal(translated.status, 200); assert.equal(calls, 1); assert.equal(signal.aborted, false); assert.equal((await f.call(f.url)).body.status, 'missing');
  f.api._reviewTranslator = async () => { f.doc.review.text += '改变'; fs.writeFileSync(f.file, JSON.stringify(f.doc)); return { text: 'Late English.' }; };
  const late = await f.call(f.url + '/preview', 'POST', { ...f.request, confirmPaid: true }); assert.equal(late.status, 409);
  assert.equal(f.api._reviewTranslationJobs.size, 0); assert.equal(fs.existsSync(f.api.reviewDisplays.file(f.pid, f.gid)), false);
});
test('review translation sends only the complete source as data, with strict effort/deadline/physical budget and truncation guard', async () => {
  let sent;
  const complete = async (config, messages, options) => { sent = { config, messages, options }; return { content: 'Complete English.', finishReason: 'stop' }; };
  const text = '原文'.repeat(6000); assert.equal((await previewReviewTranslation({}, text, { complete })).text, 'Complete English.');
  assert.deepEqual(JSON.parse(sent.messages[1].content), { review: text }); assert.match(sent.messages[0].content, /entire|Do not summarize|untrusted/);
  assert.equal(sent.options.effort, 'none'); assert.equal(sent.options.requestBudget.remaining, 1); assert.equal(sent.options.retries, 0);
  assert.equal(sent.options.maxTokens, MAX_TOKENS); assert.equal(sent.options.timeoutMs, 20000); assert.equal(sent.config.stream, false);
  for (const result of [{ content: '中文' }, { content: 'Partial.', finishReason: 'length' }, { content: '```bad```' }]) {
    await assert.rejects(previewReviewTranslation({}, '原文', { complete: async () => result }), { errorCode: 'REVIEW_DISPLAY_OUTPUT_INVALID' });
  }
});
test('storage corruption and IO failure stay explicit; failed put does not change canonical result or claim successful save', async t => {
  const f = await fixture(t), original = fs.readFileSync(f.file), file = f.api.reviewDisplays.file(f.pid, f.gid);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{broken');
  assert.equal((await f.call(f.url)).body.errorCode, 'REVIEW_DISPLAY_STORAGE_FAILED');
  assert.equal((await f.call(f.root)).body.review.displayCopyStatus, 'unavailable');
  assert.equal((await f.call(f.url, 'PUT', f.request)).status, 503); assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); assert.deepEqual(fs.readFileSync(f.file), original);
});

test('editing a live terminal display invalidates both stream signatures but not the paid result revision or archive', async t => {
  const f = await fixture(t), original = fs.readFileSync(f.file);
  const entry = { game: f.doc.game, ownerProfileId: f.pid, review: f.review, reviewPersistence: 'saved', reviewRevision: 5 };
  f.api.games.set(f.gid, entry);
  const payload = { review: f.review, players: f.doc.game.players, queued: {} };
  const cheap = f.api.cheapSignature(entry, 1), full = f.api.streamSignature(entry, 1, payload);
  assert.equal((await f.call(f.url, 'PUT', f.request)).status, 200);
  assert.notEqual(f.api.cheapSignature(entry, 1), cheap); assert.notEqual(f.api.streamSignature(entry, 1, payload), full);
  assert.equal(entry.reviewRevision, 5); assert.equal(entry._reviewDisplayRevision, 1); assert.deepEqual(fs.readFileSync(f.file), original);
});
