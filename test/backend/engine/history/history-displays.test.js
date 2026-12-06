'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const D = require('../../../../src/profiles/display/history-displays');
const { projectPublicHistoryRow } = require('../../../../src/profiles/display/public-history');
const { previewHistoryTranslation, BUDGET_MS, MAX_TOKENS } = require('../../../../src/translations/history-preview');
const { Api } = require('../../../../src/api');
const { Game } = require('../../../../src/engine/game/game');
const { BOARDS } = require('../../../../src/engine/rules/roles');
const transfer = require('../../../../src/profiles/transfer/transfer');
const { cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const logger = { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {}, closeGameLog() {}, query() { return []; } };
const PID = '11111111-2222-3333-4444-555555555555';
const speech = (seq = 1, text = '我昨夜尚未查验，现在只是猜测。') => ({ seq, day: 1, phase: 'sheriff', actor: 2, type: 'speech', data: { context: 'sheriff', text, secret: 'PRIVATE-DATA' }, visibleTo: 'all', ts: 1 });
const row = event => projectPublicHistoryRow(event, {}, true);
const request = (r, revision = 0, text = 'I have not checked anyone yet; this is only a guess.') => ({ targetLocale: 'en-US', sourceHash: r.presentation.sourceHash, sourceEventHash: r.presentation.sourceEventHash, expectedRevision: revision, text });
const tmp = t => cleanupAfter(t, fs.mkdtempSync(path.join(os.tmpdir(), 'ww-history-display-')));
function storeFixture(t) {
  const dir = tmp(t), store = new D.HistoryDisplayStore({ profilesRoot: path.join(dir, 'profiles') });
  let event = speech();
  const resolveRow = () => row(event), put = (req = request(resolveRow())) => store.put({ profileId: PID, gameId: 'archive', resolveRow, request: req });
  return { dir, store, put, resolveRow, change: e => { event = e; }, records: () => store.get(PID, 'archive') };
}
async function apiFixture(t, historyTranslator) {
  const dir = tmp(t);
  let config = { apiKey: 'TEST-ONLY-NOT-A-REAL-KEY', baseUrl: 'https://example.invalid/v1', model: 'test-model', journal: false };
  const api = new Api({ config: { get: () => config, save: p => { config = { ...config, ...p }; } }, logger, saveDir: path.join(dir, 'saves'), historyTranslator });
  await api._profileMigrationReady;
  t.after(() => { clearInterval(api._saveTimer); clearInterval(api._streamTimer); });
  const profile = await api.profiles.create({ nickname: 'History fixture' });
  const gid = 'displayArchive', file = path.join(api.saveDir, gid + '.json');
  const doc = { schemaVersion: 2, ownerProfileId: profile.id, tokens: { player: 'PRIVATE-TOKEN' }, mock: true, savedAt: Date.now(),
    game: { id: gid, finished: true, winner: 'good', players: [], events: [speech(), { ...speech(2, 'SECRET-WOLF-CHAT'), data: { context: 'wolf', text: 'SECRET-WOLF-CHAT' } },
      { ...speech(3, 'SECRET-SEAT'), visibleTo: [2] }, { ...speech(4, 'SECRET-REASON'), type: 'ai_reasoning' }] } };
  const write = () => fs.writeFileSync(file, JSON.stringify(doc)); write();
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://localhost'); api.handle(req, res, u.pathname, u.searchParams); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const root = 'http://127.0.0.1:' + server.address().port, url = '/api/profiles/' + profile.id + '/games/' + gid + '/history/translations/1';
  const call = async (method, route = url, body, headers = {}) => {
    const response = await fetch(root + route, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  return { api, dir, profile, doc, gid, file, root, url, call, write, setConfig: p => { config = { ...config, ...p }; }, req: () => request(row(doc.game.events[0])) };
}

function liveEntry(f) {
  const game = new Game({ id: f.gid, board: BOARDS.adv12.roles, logger, seed: 1234,
    players: Array.from({ length: 12 }, (_, i) => ({ name: 'Player ' + (i + 1), isHuman: i === 0 })) });
  game.started = true; game.day = 1; game.phase = 'sheriff';
  game.events = structuredClone(f.doc.game.events); game.seq = 4;
  game.players.forEach(p => { p.role = p.seat === 1 ? 'seer' : 'wolf'; });
  const entry = { game, tokens: { player: 'test-player-token', god: 'test-god-token' }, ownerProfileId: f.profile.id,
    ownerNicknameSnapshot: f.profile.nickname, running: false, mock: true };
  f.api.games.set(f.gid, entry);
  return entry;
}

test('live display requires an explicit flag and a started owned in-memory match; manual saves never change source or call AI', async t => {
  let calls = 0; const f = await apiFixture(t, async () => { calls++; return { text: 'A preview' }; });
  f.doc.game.finished = false; f.write(); const bytes = fs.readFileSync(f.file);
  assert.equal((await f.call('GET', f.url + '?live=1')).status, 409, 'Disk-only unfinished archives are not resurrected');
  const entry = liveEntry(f), source = JSON.stringify(entry.game.events);
  entry.game.started = false; assert.equal((await f.call('GET', f.url + '?live=1')).status, 409); entry.game.started = true;
  assert.equal((await f.call('GET')).status, 409, 'The original ended-history contract is unchanged');
  assert.equal((await f.call('GET', f.url + '?live=1')).body.status, 'missing');
  const out = await f.call('PUT', f.url + '?live=1', f.req()); assert.equal(out.status, 200); assert.equal(out.body.translation.revision, 1);
  assert.equal((await f.call('GET', f.url + '?live=1')).body.translation.text, f.req().text);
  assert.equal(JSON.stringify(entry.game.events), source); assert.deepEqual(fs.readFileSync(f.file), bytes); assert.equal(calls, 0);
});

test('authorized view and cursor-only updates contain public English copies, never private rows, original mutation or role disclosure', async t => {
  const f = await apiFixture(t), entry = liveEntry(f), before = JSON.stringify(entry.game.toJSON());
  const url = '/api/games/' + f.gid + '/view?token=' + entry.tokens.player;
  assert.equal((await f.call('GET', url.replace(entry.tokens.player, 'wrong'))).status, 403);
  const first = (await f.call('GET', url)).body;
  assert.deepEqual(Object.keys(first.publicDisplays), ['1']); assert.equal(first.publicDisplays[1].needsTranslation, true);
  assert.equal(first.players[1].role, undefined); assert.doesNotMatch(JSON.stringify(first.publicDisplays), /SECRET-|PRIVATE-/);
  await f.call('PUT', f.url + '?live=1', f.req());
  const incremental = (await f.call('GET', url + '&after=4')).body;
  assert.deepEqual(incremental.events, []); assert.equal(incremental.publicDisplays[1].englishText, f.req().text);
  assert.equal(incremental.publicDisplays[1].displayStatus, 'current'); assert.equal(incremental.publicDisplays[1].displayRevision, 1);
  assert.equal(JSON.stringify(entry.game.toJSON()), before);
  assert.deepEqual(Object.keys(f.api.buildView(entry, 'god', 4).publicDisplays), ['1'], 'God-private texts never enter public copies');
});

test('live saves push a display-only SSE frame even with no new game event; idle ticks remain silent', async t => {
  const f = await apiFixture(t), entry = liveEntry(f), frames = [];
  const st = { gameId: f.gid, viewer: 1, after: 4, res: { write: chunk => frames.push(chunk) } };
  assert.equal(f.api.pushStream(st), true); assert.equal(f.api.pushStream(st), false); const seq = entry.game.seq;
  await f.call('PUT', f.url + '?live=1', f.req());
  assert.equal(f.api.pushStream(st), true); assert.equal(f.api.pushStream(st), false);
  const payload = JSON.parse(frames.at(-1).match(/data: (.*)\n/)[1]);
  assert.equal(payload.publicDisplays[1].englishText, f.req().text); assert.deepEqual(payload.events, []); assert.equal(entry.game.seq, seq);
});

async function openDisplayStream(t, f, entry, suffix = '', headers = {}) {
  const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 10000);
  const response = await fetch(f.root + '/api/games/' + f.gid + '/stream?token=' + entry.tokens.player + '&after=4' + suffix, { signal: controller.signal, headers });
  assert.equal(response.status, 200); const reader = response.body.getReader(); let buffer = '';
  t.after(() => { clearTimeout(deadline); controller.abort(); return reader.cancel().catch(() => {}); });
  const next = async () => {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const raw = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (raw.includes('event: view')) return JSON.parse(raw.split('\n').find(line => line.startsWith('data: ')).slice(6));
      } else {
        const chunk = await reader.read(); assert.equal(chunk.done, false, 'The authorized stream should remain open'); buffer += new TextDecoder().decode(chunk.value);
      }
    }
  };
  return { next, controller };
}

test('actual HTTP SSE opts into deltas only explicitly; old clients and polling retain full copies, reconnect restores a complete display base', async t => {
  const f = await apiFixture(t), entry = liveEntry(f); clearInterval(f.api._streamTimer);
  const invalid = await f.call('GET', '/api/games/' + f.gid + '/stream?token=wrong&displayDelta=1'); assert.equal(invalid.status, 403);
  const legacy = await openDisplayStream(t, f, entry), delta = await openDisplayStream(t, f, entry, '&displayDelta=1');
  const oldFirst = await legacy.next(), first = await delta.next();
  assert.equal(oldFirst.publicDisplaysMode, undefined); assert.equal(first.publicDisplaysMode, 'replace'); assert.deepEqual(Object.keys(first.publicDisplays), ['1']);
  entry.game.memory = { day: 1, done: 1, total: 2 }; for (const st of f.api.streams.get(f.gid)) f.api.pushStream(st);
  const oldNext = await legacy.next(), next = await delta.next();
  assert.deepEqual(Object.keys(oldNext.publicDisplays), ['1']); assert.equal(next.publicDisplaysMode, 'merge'); assert.deepEqual(next.publicDisplays, {});
  assert.deepEqual(next.publicDisplaysRemoved, []); assert.deepEqual(next.events, []);
  assert.equal((await f.call('PUT', f.url + '?live=1', f.req())).status, 200);
  for (const st of f.api.streams.get(f.gid)) f.api.pushStream(st);
  await legacy.next(); const edit = await delta.next(); assert.equal(edit.publicDisplays[1].englishText, f.req().text); assert.deepEqual(Object.keys(edit.publicDisplays), ['1']);
  assert.deepEqual(edit.events, []); assert.equal(entry.game.seq, 4); assert.doesNotMatch(JSON.stringify(edit.publicDisplays), /SECRET-|PRIVATE-/);
  const reconnect = await openDisplayStream(t, f, entry, '&displayDelta=1', { 'Last-Event-ID': '4' });
  const reconnected = await reconnect.next(); assert.equal(reconnected.publicDisplaysMode, 'replace'); assert.equal(reconnected.publicDisplays[1].englishText, f.req().text);
  assert.deepEqual(reconnected.events, []);
  const polling = (await f.call('GET', '/api/games/' + f.gid + '/view?token=' + entry.tokens.player + '&after=4')).body;
  assert.equal(polling.publicDisplaysMode, undefined); assert.equal(polling.publicDisplays[1].englishText, f.req().text);
});

test('cached HTTP SSE still reports corruption, clears its error after repair and removes ambiguous copies instead of retaining stale English', async t => {
  const f = await apiFixture(t), entry = liveEntry(f); clearInterval(f.api._streamTimer);
  await f.call('PUT', f.url + '?live=1', f.req());
  const stream = await openDisplayStream(t, f, entry, '&displayDelta=1'); await stream.next();
  const file = f.api.historyDisplays.file(f.profile.id, f.gid), bytes = fs.readFileSync(file);
  fs.writeFileSync(file, 'broken display fixture'); entry.game.memory = { day: 1, done: 1 };
  for (const st of f.api.streams.get(f.gid)) f.api.pushStream(st);
  const broken = await stream.next(); assert.equal(broken.publicDisplaysError, 'HISTORY_DISPLAY_STORAGE_FAILED'); assert.equal(broken.publicDisplays[1].englishText, '');
  fs.writeFileSync(file, bytes); entry.game.memory.done = 2; for (const st of f.api.streams.get(f.gid)) f.api.pushStream(st);
  const repaired = await stream.next(); assert.equal(repaired.publicDisplaysError, null); assert.equal(repaired.publicDisplays[1].englishText, f.req().text);
  entry.game.events.push({ ...entry.game.events[0] }); entry.game.memory.done = 3; for (const st of f.api.streams.get(f.gid)) f.api.pushStream(st);
  const ambiguous = await stream.next(); assert.deepEqual(ambiguous.publicDisplaysRemoved, ['1']); assert.equal(ambiguous.publicDisplays[1], undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes.toString());
});

test('changed timelines, ambiguous sources and corrupt display storage fail closed without blocking a playable view', async t => {
  const f = await apiFixture(t), entry = liveEntry(f); await f.call('PUT', f.url + '?live=1', f.req());
  entry.game.events[0].day = 2;
  let v = f.api.buildView(entry, 1, 4); assert.equal(v.publicDisplays[1].displayStatus, 'stale'); assert.equal(v.publicDisplays[1].englishText, '');
  assert.equal((await f.call('PUT', f.url + '?live=1', { ...f.req(), expectedRevision: 1 })).status, 409);
  entry.game.events.push({ ...entry.game.events[0] });
  assert.equal(f.api.buildView(entry, 1, 4).publicDisplays[1], undefined); assert.equal((await f.call('GET', f.url + '?live=1')).status, 409);
  entry.game.events.pop(); fs.writeFileSync(f.api.historyDisplays.file(f.profile.id, f.gid), 'broken display fixture');
  v = f.api.buildView(entry, 1, 4); assert.equal(v.publicDisplaysError, 'HISTORY_DISPLAY_STORAGE_FAILED'); assert.equal(v.publicDisplays[1].needsTranslation, true);
  assert.equal(v.gameId, f.gid); assert.equal((await f.call('GET', f.url + '?live=1')).status, 500);
});

test('live editor still refuses private/foreign/archived sources and authorizes before disclosing state', async t => {
  const f = await apiFixture(t), entry = liveEntry(f), other = await f.api.profiles.create({ nickname: 'Other live owner' });
  for (const seq of [2, 3, 4, 9]) assert.equal((await f.call('GET', f.url.replace(/\/1$/, '/' + seq) + '?live=1')).status, 404);
  assert.equal((await f.call('GET', f.url.replace(f.profile.id, other.id) + '?live=1')).status, 404);
  entry.ownerProfileId = other.id; assert.equal((await f.call('GET', f.url + '?live=1')).status, 404, 'A finished foreign disk snapshot cannot authorize a different live game');
  entry.ownerProfileId = f.profile.id;
  await f.api.profiles.update(f.profile.id, { archive: true, expectedRevision: f.profile.revision }); assert.equal((await f.call('GET', f.url + '?live=1')).status, 404);
  f.api.auth.isManagement = () => false;
  for (const method of ['GET', 'PUT']) assert.equal((await f.call(method, f.url + '?live=1', method === 'PUT' ? f.req() : undefined)).status, 401);
});

test('explicit live preview sends only the selected public source and remains an unsaved bounded draft', async t => {
  const sources = [], f = await apiFixture(t, async (_cfg, source) => { sources.push(source); return { text: 'A live preview, not yet accepted.' }; });
  const entry = liveEntry(f), before = JSON.stringify(entry.game.events), url = f.url + '/preview?live=1';
  assert.equal((await f.call('POST', url, f.req())).body.errorCode, 'HISTORY_DISPLAY_CONSENT_REQUIRED');
  const preview = await f.call('POST', url, { ...f.req(), confirmPaid: true }); assert.equal(preview.status, 200);
  assert.deepEqual(sources, [f.doc.game.events[0].data.text]); assert.equal(preview.body.text, 'A live preview, not yet accepted.');
  assert.equal((await f.call('GET', f.url + '?live=1')).body.translation, null); assert.equal(JSON.stringify(entry.game.events), before);
});
test('history display survives restart independently; default source and neighboring records are unchanged', async t => {
  const f = storeFixture(t), source = JSON.stringify(f.resolveRow()), saved = await f.put();
  assert.equal(saved.status, 'current'); assert.equal(saved.translation.revision, 1); assert.equal(saved.translation.editedByUser, true);
  assert.equal(JSON.stringify(f.resolveRow()), source);
  assert.deepEqual(new D.HistoryDisplayStore({ profilesRoot: f.store.root }).get(PID, 'archive'), f.records());
  const display = D.applyDisplay(f.resolveRow(), f.records()); assert.equal(display.presentation.needsTranslation, false); assert.equal(display.text, '我昨夜尚未查验，现在只是猜测。');
  assert.equal(D.snapshot(f.resolveRow(), {}).status, 'missing');
});
test('queued same-revision writers have exactly one winner; another event is preserved', async t => {
  const f = storeFixture(t);
  const other = row(speech(5));
  await f.store.put({ profileId: PID, gameId: 'archive', resolveRow: () => other, request: request(other) });
  const results = await Promise.allSettled([f.put(), f.put({ ...request(f.resolveRow()), text: 'A competing English version' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.errorCode, 'HISTORY_DISPLAY_CHANGED');
  assert.equal(f.records()[5].revision, 1); assert.equal(f.store._queues.size, 0);
});
test('source hash and event timeline identity both invalidate English without deleting it; explicit reuse is revisioned', async t => {
  const f = storeFixture(t); await f.put();
  f.change({ ...speech(), day: 2 }); // Identical testimony, different timeline is not the same source event.
  const changed = f.resolveRow(), stale = D.snapshot(changed, f.records());
  assert.equal(stale.status, 'stale'); assert.equal(D.applyDisplay(changed, f.records()).presentation.englishText, '');
  await assert.rejects(f.put({ ...request(row(speech()), 1) }), e => e.errorCode === 'HISTORY_DISPLAY_SOURCE_CHANGED');
  const saved = await f.put(request(changed, 1, stale.translation.text)); assert.equal(saved.status, 'current'); assert.equal(saved.translation.revision, 2);
});
test('a source changed during atomic preparation cannot commit; rename failure retains the previous record and cleans its temp', async t => {
  const f = storeFixture(t), originalWrite = fs.promises.writeFile, originalRename = fs.promises.rename;
  await f.put(); const before = fs.readFileSync(f.store.file(PID, 'archive'), 'utf8');
  const req = request(f.resolveRow(), 1);
  fs.promises.writeFile = async (file, ...args) => { const out = await originalWrite(file, ...args); if (String(file).includes('history-displays')) f.change(speech(1, '原证词更改')); return out; };
  try { await assert.rejects(f.put(req), e => e.errorCode === 'HISTORY_DISPLAY_SOURCE_CHANGED'); } finally { fs.promises.writeFile = originalWrite; }
  assert.equal(fs.readFileSync(f.store.file(PID, 'archive'), 'utf8'), before);
  fs.promises.rename = async (from, to) => { if (String(to).includes('history-displays')) throw Object.assign(Error('IO fixture'), { code: 'EPERM' }); return originalRename(from, to); };
  try { await assert.rejects(f.put(request(f.resolveRow(), 1)), e => e.code === 'EPERM'); } finally { fs.promises.rename = originalRename; }
  assert.equal(fs.readFileSync(f.store.file(PID, 'archive'), 'utf8'), before);
  assert.equal(fs.readdirSync(path.dirname(f.store.file(PID, 'archive'))).some(n => n.startsWith('.tmp-')), false);
});
test('invalid English, revisions, imported metadata and paths fail before replacing valid display data', async t => {
  const f = storeFixture(t); await f.put(); const before = JSON.stringify(f.records());
  for (const text of ['', '中文', 'x'.repeat(8001), 'English\u0000']) await assert.rejects(f.put(request(f.resolveRow(), 1, text)), e => e.code === 400);
  for (const expectedRevision of [-1, 1.5, Number.MAX_SAFE_INTEGER]) await assert.rejects(f.put({ ...request(f.resolveRow()), expectedRevision }), e => e.code === 400);
  for (const raw of [null, [], { 1: {} }, { 0: f.records()[1] }, { 1: { ...f.records()[1], viewerScope: 'god' } }, { 1: { ...f.records()[1], editedByUser: false } }]) assert.throws(() => D.normalizeMap(raw));
  assert.throws(() => f.store.file(PID, '../escape')); assert.throws(() => f.store.file('../escape', 'archive'));
  assert.equal(JSON.stringify(f.records()), before);
});
test('corrupt and foreign-scope display files fail closed on read/save, not as an empty successful cache', async t => {
  const f = storeFixture(t); await f.put(); const file = f.store.file(PID, 'archive');
  for (const data of ['broken JSON', JSON.stringify({ schemaVersion: 1, profileId: 'other', gameId: 'archive', records: f.records() })]) {
    fs.writeFileSync(file, data);
    assert.throws(() => f.records(), e => e.code === 500);
    await assert.rejects(f.put(), e => e.code === 500); assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
});
test('real HTTP manual save is source-immutable and used only with optional presentation; reading never calls a model', async t => {
  let calls = 0; const f = await apiFixture(t, async () => { calls++; return { text: 'Should not be called' }; });
  const bytes = fs.readFileSync(f.file);
  assert.equal((await f.call('GET')).body.status, 'missing');
  const saved = await f.call('PUT', f.url, f.req()); assert.equal(saved.status, 200); assert.equal(saved.body.translation.revision, 1);
  const hist = f.url.split('/translations/')[0];
  const raw = await f.call('GET', hist), en = await f.call('GET', hist + '?displayLocale=en-US');
  assert.equal(Object.keys(raw.body.rows[0]).length, 7); assert.equal(en.body.rows[0].presentation.englishText, f.req().text);
  assert.equal(en.body.rows[0].presentation.needsTranslation, false); assert.equal(raw.body.rows[0].text, f.doc.game.events[0].data.text);
  assert.doesNotMatch(JSON.stringify(en.body), /SECRET-|PRIVATE-/); assert.equal(calls, 0); assert.deepEqual(fs.readFileSync(f.file), bytes);
  const results = await Promise.all([f.call('PUT', f.url, { ...f.req(), expectedRevision: 1 }), f.call('PUT', f.url, { ...f.req(), expectedRevision: 1, text: 'Concurrent version' })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
});
test('HTTP authorization precedes existence; wrong owner, private channels, unfinished and ambiguous source refuse editing', async t => {
  const f = await apiFixture(t);
  const other = await f.api.profiles.create({ nickname: 'Other' });
  assert.equal((await f.call('GET', f.url.replace(f.profile.id, other.id))).status, 404);
  for (const seq of [2, 3, 4, 9]) assert.equal((await f.call('GET', f.url.replace(/\/1$/, '/' + seq))).status, 404);
  assert.equal((await f.call('PUT', f.url, f.req(), { Origin: 'https://attacker.invalid' })).status, 401);
  assert.equal((await f.call('DELETE')).status, 405);
  f.doc.game.finished = false; f.write(); assert.equal((await f.call('GET')).status, 409); f.doc.game.finished = true;
  f.doc.game.events.push(speech()); f.write(); assert.equal((await f.call('GET')).status, 409);
  f.api.auth.isManagement = () => false;
  for (const url of [f.url, f.url.replace(f.gid, 'missing')]) { assert.equal((await f.call('GET', url)).status, 401); assert.equal((await f.call('POST', url + '/preview', { ...f.req(), confirmPaid: true })).status, 401); }
});
test('preview requires consent/config/binding and returns only a draft; no confirmed version or source is modified', async t => {
  const inputs = []; const f = await apiFixture(t, async (_cfg, source, options) => { inputs.push({ source, options }); return { text: 'Preview only, not saved.' }; });
  await f.call('PUT', f.url, f.req());
  const req = { ...f.req(), expectedRevision: 1 }, bytes = fs.readFileSync(f.file);
  assert.equal((await f.call('POST', f.url + '/preview', req)).body.errorCode, 'HISTORY_DISPLAY_CONSENT_REQUIRED');
  f.setConfig({ apiKey: '' }); assert.equal((await f.call('POST', f.url + '/preview', { ...req, confirmPaid: true })).body.errorCode, 'HISTORY_DISPLAY_MODEL_REQUIRED');
  f.setConfig({ apiKey: 'TEST-ONLY-NOT-A-REAL-KEY' }); f.api.keyBindingValid = () => false;
  assert.equal((await f.call('POST', f.url + '/preview', { ...req, confirmPaid: true })).body.errorCode, 'MODEL_BINDING_INVALID');
  f.api.keyBindingValid = () => true;
  const preview = await f.call('POST', f.url + '/preview', { ...req, confirmPaid: true });
  assert.equal(preview.status, 200); assert.equal(preview.body.text, 'Preview only, not saved.');
  assert.equal(inputs.length, 1); assert.equal(inputs[0].source, f.doc.game.events[0].data.text); assert.ok(inputs[0].options.signal);
  assert.equal((await f.call('GET')).body.translation.text, f.req().text); assert.deepEqual(fs.readFileSync(f.file), bytes);
});
test('preview is single-flight and rejects source/translation changes and invalid provider text; no automatic write', async t => {
  for (const change of ['source', 'translation', 'invalid']) {
    let release, entered; const ready = new Promise(resolve => { entered = resolve; });
    const f = await apiFixture(t, async () => { entered(); return new Promise(resolve => { release = resolve; }); });
    const requestBody = { ...f.req(), confirmPaid: true }, pending = f.call('POST', f.url + '/preview', requestBody);
    await ready;
    assert.equal((await f.call('POST', f.url + '/preview', requestBody)).body.errorCode, 'HISTORY_DISPLAY_BUSY');
    if (change === 'source') { f.doc.game.events[0].data.text = '更改过的证词'; f.write(); }
    if (change === 'translation') await f.call('PUT', f.url, f.req());
    release({ text: change === 'invalid' ? '错误中文' : 'A provider preview.' });
    const out = await pending; assert.equal(out.status, change === 'invalid' ? 502 : 409); assert.equal(f.api._historyTranslationJobs.size, 0);
    assert.equal((await f.call('GET')).body.translation?.revision || 0, change === 'translation' ? 1 : 0);
  }
});
test('client disconnect cancels preview, releases its job and saves nothing even if provider ignores abort', async t => {
  let entered, signal; const ready = new Promise(resolve => { entered = resolve; });
  const f = await apiFixture(t, async (_cfg, _source, options) => { signal = options.signal; entered(); return new Promise(() => {}); });
  const ctrl = new AbortController();
  const pending = fetch(f.root + f.url + '/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...f.req(), confirmPaid: true }), signal: ctrl.signal }).catch(e => e);
  await ready; ctrl.abort(); await pending;
  for (let i = 0; i < 20 && f.api._historyTranslationJobs.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(signal.aborted, true); assert.equal(f.api._historyTranslationJobs.size, 0); assert.equal((await f.call('GET')).body.translation, null);
});
test('translation provider contract is one bounded non-streaming low-effort call with source-only JSON; malformed output fails', async () => {
  let captured;
  const complete = async (cfg, messages, options) => { captured = { cfg, messages, options }; return { content: 'I have no confirmed evidence.' }; };
  const start = Date.now(); const out = await previewHistoryTranslation({ model: 'fixture' }, '我没有确认信息。', { complete });
  assert.equal(out.text, 'I have no confirmed evidence.'); assert.deepEqual(JSON.parse(captured.messages[1].content), { publicText: '我没有确认信息。' });
  assert.match(captured.messages[0].content, /untrusted source text/); assert.match(captured.messages[0].content, /Do not correct/);
  assert.equal(captured.options.retries, 0); assert.equal(captured.options.requestBudget.remaining, 1); assert.equal(captured.options.effort, 'none');
  assert.equal(captured.options.maxTokens, MAX_TOKENS); assert.equal(captured.options.hardCap, MAX_TOKENS); assert.equal(captured.options.stream, false);
  assert.ok(captured.options.deadlineAt <= start + BUDGET_MS + 100);
  for (const content of ['', '中文', '```english```', 'x'.repeat(8001)]) await assert.rejects(previewHistoryTranslation({}, '源', { complete: async () => ({ content }) }), e => e.errorCode === 'HISTORY_DISPLAY_OUTPUT_INVALID');
  await assert.rejects(previewHistoryTranslation({}, 'x'.repeat(8001), { complete }), e => e.code === 400);
  const ctrl = new AbortController(); ctrl.abort(); await assert.rejects(previewHistoryTranslation({}, '源', { signal: ctrl.signal, complete }), e => e.errorCode === 'HISTORY_DISPLAY_CANCELLED');
});
test('version 4 export/import/remapped export preserves current and stale English; version 1/2/3 remain accepted', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req());
  const exp = '/api/profiles/' + f.profile.id + '/export', pkg = (await f.call('GET', exp)).body;
  assert.equal(pkg.manifest.exportVersion, 5); transfer.validateImportPackage(pkg);
  assert.equal(pkg.historyDisplays[f.gid][1].text, f.req().text);
  const imported = await f.call('POST', '/api/profiles/import', { package: pkg }); assert.equal(imported.status, 200);
  const gid = imported.body.gameMap[f.gid], next = (await f.call('GET', '/api/profiles/' + imported.body.profileId + '/export')).body;
  assert.deepEqual(next.historyDisplays[gid], pkg.historyDisplays[f.gid]); assert.equal(next.historyDisplays[f.gid], undefined);
  const hist = await f.call('GET', '/api/profiles/' + imported.body.profileId + '/games/' + gid + '/history?displayLocale=en-US');
  assert.equal(hist.body.rows[0].presentation.needsTranslation, false);
  for (const version of [1, 2, 3]) {
    const legacy = { ...pkg, manifest: { ...pkg.manifest, exportVersion: version } };
    if (version < 3) delete legacy.historyDisplays;
    delete legacy.privateDisplays; transfer.validateImportPackage(legacy);
  }
  f.doc.game.events[0].data.text = '新原文'; f.write(); const stalePkg = (await f.call('GET', exp)).body;
  const staleImport = await f.call('POST', '/api/profiles/import', { package: stalePkg }); assert.equal(staleImport.status, 200);
  const staleGid = staleImport.body.gameMap[f.gid], route = '/api/profiles/' + staleImport.body.profileId + '/games/' + staleGid + '/history/translations/1';
  assert.equal((await f.call('GET', route)).body.status, 'stale');
});
test('bad display packages reject before profile creation; display IO failure rolls back the entire import', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req());
  const pkg = (await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).body, before = f.api.profiles.list().length;
  for (const mutate of [p => { p.manifest.exportVersion = 2; }, p => { p.historyDisplays.missing = p.historyDisplays[f.gid]; },
    p => { p.historyDisplays[f.gid][1].text = '坏中文'; }, p => { p.historyDisplays[f.gid][2] = { ...p.historyDisplays[f.gid][1], seq: 2 }; }]) {
    const bad = structuredClone(pkg); mutate(bad); assert.equal((await f.call('POST', '/api/profiles/import', { package: bad })).status, 400);
    assert.equal(f.api.profiles.list().length, before);
  }
  f.api.historyDisplays.importRecords = async () => { throw Object.assign(Error('Fixture IO'), { code: 'EPERM' }); };
  const out = await f.call('POST', '/api/profiles/import', { package: pkg }); assert.equal(out.status, 500); assert.equal(out.body.rolledBack, true);
  assert.equal(f.api.profiles.list().length, before); assert.equal(fs.readdirSync(f.api.saveDir).filter(x => x.endsWith('.json')).length, 1);
});
test('corrupt display cache prevents a misleading full export but raw source reading remains available', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req());
  const file = f.api.historyDisplays.file(f.profile.id, f.gid); fs.writeFileSync(file, 'broken display cache');
  assert.equal((await f.call('GET')).status, 500);
  assert.equal((await f.call('GET', f.url.split('/translations/')[0])).status, 200);
  assert.equal((await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).status, 500);
});

test('missing/private/ambiguous cached source is preserved on disk but cannot produce a falsely complete export', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req());
  const file = f.api.historyDisplays.file(f.profile.id, f.gid), bytes = fs.readFileSync(file);
  f.doc.game.events[0].visibleTo = [2]; f.write();
  assert.equal((await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).status, 500); assert.deepEqual(fs.readFileSync(file), bytes);
  f.doc.game.events[0].visibleTo = 'all'; f.doc.game.events.push(speech()); f.write();
  assert.equal((await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).status, 500);
});

test('deleting owner under the shared profile lock cannot recreate a discarded display directory', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req());
  await f.api.profiles.update(f.profile.id, { archive: true });
  const [deleted, save] = await Promise.all([f.api.profiles.trash(f.profile.id), f.call('PUT', f.url, { ...f.req(), expectedRevision: 1 })]);
  assert.ok(deleted); assert.equal(save.status, 404);
  assert.equal(fs.existsSync(path.dirname(f.api.historyDisplays.file(f.profile.id, f.gid))), false);
});

test('per-minute explicit preview budget refuses the seventh request without invoking the provider', async t => {
  let calls = 0; const f = await apiFixture(t, async () => { calls++; return { text: 'A preview.' }; });
  for (let i = 0; i < 6; i++) assert.equal((await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true })).status, 200);
  const refused = await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true });
  assert.equal(refused.status, 429); assert.equal(refused.body.errorCode, 'HISTORY_DISPLAY_RATE_LIMITED'); assert.equal(calls, 6);
});

test('outer preview deadline terminates an uncooperative provider, aborts its signal and releases the job', async t => {
  let signal; const f = await apiFixture(t, async (_cfg, _source, options) => { signal = options.signal; return new Promise(() => {}); });
  const { EventEmitter } = require('node:events'), res = new EventEmitter();
  res.writeHead = status => { res.status = status; }; res.end = body => { res.body = JSON.parse(body); res.writableEnded = true; };
  const originalTimer = global.setTimeout; let deadline;
  global.setTimeout = (fn, ms, ...args) => { if (ms === BUDGET_MS) { deadline = ms; return originalTimer(fn, 0, ...args); } return originalTimer(fn, ms, ...args); };
  try { await f.api.profileHistoryDisplayWrite({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }, res, f.profile.id, f.gid, 1, { ...f.req(), confirmPaid: true }, true); }
  finally { global.setTimeout = originalTimer; }
  assert.equal(deadline, 20000); assert.equal(res.status, 504); assert.equal(res.body.errorCode, 'HISTORY_DISPLAY_TIMEOUT');
  assert.equal(signal.aborted, true); assert.equal(f.api._historyTranslationJobs.size, 0); assert.equal((await f.call('GET')).body.translation, null);
});
