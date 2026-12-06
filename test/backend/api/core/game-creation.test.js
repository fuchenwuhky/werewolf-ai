'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { GameCreationStore, identity, specification } = require('../../../../src/platform/persistence/game-creation');
const { createConfig } = require('../../../../src/platform/config/config');
const { makeDataDir, cleanupAfter, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const uuid = () => crypto.randomUUID();
const request = (profileId, requestId = uuid(), extra = {}) => ({ profileId, requestId,
  board: { wolf: 1, seer: 1, villager: 3 }, players: Array.from({ length: 5 }, (_, i) => ({ name: `P${i + 1}` })),
  mock: true, mySeat: 'random', myName: 'Human', contentLocale: 'en-US', ...extra });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  const deadline = Date.now() + 4000;
  while (!check()) { if (Date.now() > deadline) throw Error('Fixture wait timed out'); await tick(); }
}
async function fixture(t, tag) {
  const dir = makeDataDir(tag); let api;
  terminateAfter(t, () => api, dir);
  const config = createConfig(path.join(dir, 'config.json')); config.load();
  config.save({ apiKey: 'FAKE-NEVER-SENT', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture', journal: false });
  api = makeApiIn(dir, { config }).api; await api._profileMigrationReady;
  let dropNext = false;
  const server = http.createServer((req, res) => {
    if (dropNext && req.method === 'POST' && req.url === '/api/games') {
      dropNext = false; const end = res.end.bind(res);
      res.end = body => { if (res.statusCode === 200) res.destroy(); else end(body); };
    }
    const url = new URL(req.url, 'http://localhost'); void api.handle(req, res, url.pathname, url.searchParams);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const status = body => call('GET', `/api/game-creations/${body.requestId}?profileId=${body.profileId}`);
  return { dir, config, call, status, get api() { return api; }, restart: async () => {
    api = makeApiIn(dir, { config }).api; await api._profileMigrationReady;
  }, dropResponse: () => { dropNext = true; } };
}

test('creation identity is profile-scoped, stable across object key order, and ignores client credentials', t => {
  const pid = uuid(), body = request(pid), spec = specification(body);
  assert.deepEqual(specification({ ...body, board: { villager: 3, seer: 1, wolf: 1 }, apiKey: 'DO-NOT-PERSIST', arbitrary: 'metadata' }), spec);
  assert.notEqual(specification({ ...body, myName: 'Other' }).fingerprint, spec.fingerprint);
  assert.notEqual(identity(uuid(), body.requestId).gameId, spec.gameId);
  assert.throws(() => identity(pid, '../saves'), e => e.errorCode === 'CREATE_REQUEST_INVALID');
  const dir = cleanupAfter(t, makeDataDir('creation-store')), store = new GameCreationStore(path.join(dir, 'requests'));
  assert.equal(store.read(spec), null);
  assert.throws(() => store.prepare(spec, {}), e => e.errorCode === 'CREATE_RECORD_CORRUPT');
});

test('interrupted intent writes are retained and partial/corrupt/unreadable intents fail closed', t => {
  const dir = cleanupAfter(t, makeDataDir('creation-intent')), spec = specification(request(uuid()));
  let fail = true;
  const io = { ...fs, renameSync(...args) { if (fail) throw Object.assign(Error('fixture'), { code: 'EPERM' }); return fs.renameSync(...args); } };
  const store = new GameCreationStore(path.join(dir, 'requests'), { io });
  const initialDoc = { game: { id: spec.gameId, started: false }, ownerProfileId: spec.profileId,
    tokens: { god: 'PRIVATE-FIXTURE-TOKEN' }, creationRequest: spec };
  assert.throws(() => store.prepare(spec, initialDoc), e => e.errorCode === 'CREATE_STORAGE_UNAVAILABLE');
  assert.equal(new GameCreationStore(store.root).read(spec).initialDoc.tokens.god, 'PRIVATE-FIXTURE-TOKEN');
  fail = false; store.commit(store.read(spec));
  assert.equal(store.read(spec).state, 'committed'); assert.equal(store.read(spec).initialDoc, undefined);
  fs.writeFileSync(store.file(spec), '{partial');
  assert.throws(() => store.read(spec), e => e.errorCode === 'CREATE_RECORD_CORRUPT');
  const blocked = new GameCreationStore(store.root, { io: { ...fs, readFileSync() { throw Object.assign(Error('fixture'), { code: 'EACCES' }); } } });
  assert.throws(() => blocked.read(spec), e => e.errorCode === 'CREATE_STORAGE_UNAVAILABLE');
});

test('HTTP concurrent duplicates create once; pending lookup, conflicts, separate profiles and exact receipts', async t => {
  const f = await fixture(t, 'creation-http'), body = request(f.api.defaultProfileId);
  assert.equal((await f.status(body)).body.state, 'absent');
  let release, writes = 0; const original = f.api.saveGame.bind(f.api);
  f.api.saveGame = async (...args) => { writes++; if (writes === 1) await new Promise(resolve => { release = resolve; }); return original(...args); };
  const a = f.call('POST', '/api/games', body); await until(() => release);
  const b = f.call('POST', '/api/games', body);
  assert.equal((await f.status(body)).body.state, 'pending'); release();
  const [first, second] = await Promise.all([a, b]); assert.equal(first.status, 200); assert.equal(second.status, 200);
  assert.equal(first.body.ownerProfileId, body.profileId);
  assert.equal(first.body.started, false); assert.equal(first.body.inMemory, true); assert.equal(first.body.contentLocale, body.contentLocale);
  assert.equal(first.body.gameId, second.body.gameId); assert.equal(first.body.godToken, second.body.godToken);
  assert.equal(first.body.playerToken, second.body.playerToken); assert.equal(first.body.mySeat, second.body.mySeat);
  assert.equal(f.api.loadSaveDoc(first.body.gameId).ownerHumanSeat, first.body.mySeat);
  assert.equal(writes, 1); assert.equal(f.api.games.size, 1);
  assert.equal((await f.status(body)).body.receipt.gameId, first.body.gameId);
  const conflict = await f.call('POST', '/api/games', { ...body, myName: 'Different' });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.errorCode, 'CREATE_REQUEST_CONFLICT');
  assert.equal(f.api.games.size, 1);
  const other = await f.api.profiles.create({ nickname: 'Other', englishName: 'Other' });
  const otherResult = await f.call('POST', '/api/games', { ...body, profileId: other.id });
  assert.equal(otherResult.status, 200); assert.notEqual(otherResult.body.gameId, first.body.gameId);
  const statusRaw = JSON.stringify((await f.status(body)).body);
  assert.equal(statusRaw.includes('fingerprint'), false); assert.equal(statusRaw.includes('FAKE-NEVER-SENT'), false);
  const rows = await f.call('GET', `/api/profiles/${body.profileId}/games`);
  assert.equal(JSON.stringify(rows.body).includes('creationRequest'), false); assert.equal(JSON.stringify(rows.body).includes(first.body.godToken), false);
});

test('HTTP lost response → exact lookup → restart replay preserves seed, random seat, personas and initial snapshot', async t => {
  const f = await fixture(t, 'creation-lost'), body = request(f.api.defaultProfileId);
  f.dropResponse(); await assert.rejects(f.call('POST', '/api/games', body));
  const result = await f.status(body); assert.equal(result.body.state, 'created');
  const receipt = result.body.receipt, before = f.api.games.get(receipt.gameId).game.toJSON();
  await f.restart(); const replay = await f.call('POST', '/api/games', body);
  assert.equal(replay.status, 200); assert.equal(replay.body.godToken, receipt.godToken); assert.equal(replay.body.mySeat, receipt.mySeat);
  assert.equal(f.api.games.size, 0, 'lookup/replay does not start or reconstruct a game implicitly');
  const resume = await f.call('POST', `/api/games/${receipt.gameId}/resume`, { token: receipt.godToken });
  assert.equal(resume.status, 200); assert.equal(resume.body.started, false);
  assert.deepEqual(f.api.games.get(receipt.gameId).game.toJSON(), before);
  assert.equal(f.api.games.get(receipt.gameId).running, false);
});

test('HTTP initial save failure cannot report success or start; restart retry persists the exact prepared match', async t => {
  const f = await fixture(t, 'creation-save-fail'), body = request(f.api.defaultProfileId);
  f.api.saveGame = async () => false;
  const failed = await f.call('POST', '/api/games', body);
  assert.equal(failed.status, 503); assert.equal(failed.body.errorCode, 'CREATE_SAVE_FAILED');
  const entry = [...f.api.games.values()][0], original = entry.game.toJSON(), tokens = entry.tokens;
  assert.equal((await f.status(body)).body.state, 'pending');
  assert.equal((await f.call('POST', `/api/games/${entry.game.id}/start`, { token: tokens.god })).status, 503);
  await f.restart();
  const retried = await f.call('POST', '/api/games', body); assert.equal(retried.status, 200);
  assert.equal(retried.body.gameId, original.id); assert.equal(retried.body.godToken, tokens.god);
  assert.deepEqual(f.api.games.get(original.id).game.toJSON(), original);
  assert.equal((await f.status(body)).body.state, 'created');
  const privateRecord = JSON.parse(fs.readFileSync(f.api.creations.file(specification(body)), 'utf8'));
  assert.equal(privateRecord.state, 'committed'); assert.equal(privateRecord.initialDoc, undefined);
  const legacy = await f.call('POST', '/api/games', { ...body, requestId: undefined }); assert.equal(legacy.status, 200);
});

test('HTTP confirmed model revision is checked before creation and again after waiting for the profile queue', async t => {
  const f = await fixture(t, 'creation-config'), pid = f.api.defaultProfileId;
  const rev = (await f.call('GET', '/api/config')).body.connectionStatus.revision;
  let body = request(pid, uuid(), { mock: false, expectedModelConfigRevision: rev });
  await f.call('PUT', '/api/config', { model: 'changed' });
  let rejected = await f.call('POST', '/api/games', body);
  assert.equal(rejected.status, 409); assert.equal(rejected.body.errorCode, 'MODEL_CONFIG_CHANGED');
  assert.equal(f.api.games.size, 0); assert.equal((await f.status(body)).body.state, 'absent');
  const current = (await f.call('GET', '/api/config')).body.connectionStatus.revision;
  body = request(pid, uuid(), { mock: false, expectedModelConfigRevision: current });
  const original = f.api.profiles._serialize.bind(f.api.profiles); let release, entered = false;
  f.api.profiles._serialize = operation => original(async () => { entered = true; await new Promise(resolve => { release = resolve; }); return operation(); });
  const pending = f.call('POST', '/api/games', body); await until(() => entered);
  await f.call('PUT', '/api/config', { reasoningEffort: 'low', model: 'changed-again' }); release();
  rejected = await pending; assert.equal(rejected.body.errorCode, 'MODEL_CONFIG_CHANGED'); assert.equal(f.api.games.size, 0);
  f.api.profiles._serialize = original;
  const latest = (await f.call('GET', '/api/config')).body.connectionStatus.revision;
  body = request(pid, uuid(), { mock: false, expectedModelConfigRevision: latest });
  const created = await f.call('POST', '/api/games', body); assert.equal(created.status, 200);
  const entry = f.api.games.get(created.body.gameId); entry.game.deal();
  const captured = entry.game.agentFor(1).llmCfg;
  f.config.get().apiKeys.push('FAKE-EXTRA-LATER'); f.config.get().model = 'elsewhere';
  assert.equal(captured.model, 'changed-again'); assert.deepEqual(captured.apiKeys, []);
  await f.call('PUT', '/api/config', { apiKey: 'FAKE-NEVER-SENT' });
  await f.restart(); assert.equal((await f.call('POST', '/api/games', body)).status, 200, 'replay is not a new charge or a new config decision');
  const denied = await f.call('POST', `/api/games/${created.body.gameId}/resume`, { token: created.body.godToken });
  assert.equal(denied.status, 409); assert.equal(denied.body.errorCode, 'MODEL_CONFIG_CHANGED');
});

test('HTTP A → B → A settings changes while awaiting registration still invalidate the confirmed revision', async t => {
  const f = await fixture(t, 'creation-config-aba');
  const revision = (await f.call('GET', '/api/config')).body.connectionStatus.revision;
  const body = request(f.api.defaultProfileId, uuid(), { mock: false, expectedModelConfigRevision: revision });
  const serialize = f.api.profiles._serialize.bind(f.api.profiles); let release;
  f.api.profiles._serialize = operation => serialize(async () => { await new Promise(resolve => { release = resolve; }); return operation(); });
  const creating = f.call('POST', '/api/games', body); await until(() => release);
  await f.call('PUT', '/api/config', { model: 'B' }); await f.call('PUT', '/api/config', { model: 'fixture' });
  release(); const result = await creating; f.api.profiles._serialize = serialize;
  assert.equal(result.status, 409); assert.equal(result.body.errorCode, 'MODEL_CONFIG_CHANGED');
  assert.equal(f.api.games.size, 0); assert.equal((await f.status(body)).body.state, 'absent');
});

test('HTTP actual filesystem failure in first save is retryable without a different seat or persona', async t => {
  const f = await fixture(t, 'creation-rename'), body = request(f.api.defaultProfileId), spec = specification(body);
  const blocker = path.join(f.api.saveDir, `${spec.gameId}.json.tmp`); fs.mkdirSync(blocker);
  assert.equal((await f.call('POST', '/api/games', body)).body.errorCode, 'CREATE_SAVE_FAILED');
  const before = f.api.games.get(spec.gameId).game.toJSON();
  fs.rmdirSync(blocker);
  const result = await f.call('POST', '/api/games', body); assert.equal(result.status, 200);
  assert.deepEqual(f.api.games.get(spec.gameId).game.toJSON(), before);
  assert.equal(fs.existsSync(blocker), false);
});

test('HTTP corrupt/missing records, invalid UUIDs and intent IO failure never create replacement games', async t => {
  const f = await fixture(t, 'creation-corrupt'), body = request(f.api.defaultProfileId);
  assert.equal((await f.call('POST', '/api/games', { ...body, requestId: 'bad' })).status, 400);
  const created = await f.call('POST', '/api/games', body); const spec = specification(body);
  fs.writeFileSync(path.join(f.api.saveDir, `${created.body.gameId}.json`), '{broken');
  assert.equal((await f.status(body)).body.errorCode, 'CREATE_RECORD_CORRUPT');
  assert.equal((await f.call('POST', '/api/games', body)).status, 503);
  fs.unlinkSync(path.join(f.api.saveDir, `${created.body.gameId}.json`));
  assert.equal((await f.status(body)).status, 410); assert.equal((await f.call('POST', '/api/games', body)).status, 410);
  fs.writeFileSync(f.api.creations.file(spec), '{broken');
  assert.equal((await f.status(body)).status, 503);
  f.api.creations.io = { ...fs, writeFileSync() { throw Object.assign(Error('fixture'), { code: 'EPERM' }); } };
  const fresh = request(body.profileId);
  assert.equal((await f.call('POST', '/api/games', fresh)).body.errorCode, 'CREATE_STORAGE_UNAVAILABLE');
  assert.equal(f.api.games.size, 1, 'only the first match exists');
});

test('creation lookup follows management authorization and does not reveal known or unknown attempts to unpaired clients', async t => {
  const f = await fixture(t, 'creation-auth'), body = request(f.api.defaultProfileId);
  await f.call('POST', '/api/games', body);
  f.api.auth.isManagement = () => false;
  const known = await f.status(body), unknown = await f.status({ ...body, requestId: uuid() });
  assert.equal(known.status, 401); assert.deepEqual(known, unknown);
});

test('creation receipts follow current tokens and finished state; private metadata never enters exports', async t => {
  const f = await fixture(t, 'creation-final'), body = request(f.api.defaultProfileId);
  const created = await f.call('POST', '/api/games', body), entry = f.api.games.get(created.body.gameId);
  entry.tokens = { player: 'ROTATED-PRIVATE-PLAYER', god: 'ROTATED-PRIVATE-GOD' };
  entry.game.started = true; entry.game.finished = true; entry.game.phase = 'over'; entry.game.winner = 'good';
  await f.api.saveGame(entry, { force: true });
  const found = await f.status(body); assert.equal(found.body.receipt.godToken, entry.tokens.god); assert.equal(found.body.receipt.finished, true);
  await f.restart(); const replayed = await f.call('POST', '/api/games', body);
  assert.equal(replayed.body.godToken, entry.tokens.god); assert.equal(replayed.body.finished, true); assert.equal(f.api.games.size, 0);
  const { collectExportableGames } = require('../../../../src/profiles/transfer/transfer');
  const exported = JSON.stringify(collectExportableGames(f.api.saveDir, body.profileId, { strict: true }));
  assert.equal(exported.includes('creationRequest'), false); assert.equal(exported.includes('fingerprint'), false);
  assert.equal(exported.includes('ROTATED-PRIVATE'), false); assert.equal(exported.includes(body.requestId), false);
});

test('intent compaction failure after a durable save can replay without resetting the original match', async t => {
  const f = await fixture(t, 'creation-compact'), body = request(f.api.defaultProfileId);
  f.api.creations.commit = () => { throw Error('fixture compaction failure'); };
  const created = await f.call('POST', '/api/games', body); assert.equal(created.status, 200);
  assert.equal(f.api.creations.read(specification(body)).state, 'prepared');
  await f.restart(); const replayed = await f.call('POST', '/api/games', body);
  assert.equal(replayed.body.godToken, created.body.godToken); assert.equal(replayed.body.gameId, created.body.gameId);
  assert.equal(f.api.creations.read(specification(body)).state, 'committed');
});

test('invalid model revisions and missing profiles are explicit errors with no accepted intent', async t => {
  const f = await fixture(t, 'creation-validation');
  const invalid = request(f.api.defaultProfileId, uuid(), { expectedModelConfigRevision: '1' });
  assert.equal((await f.call('POST', '/api/games', invalid)).body.errorCode, 'MODEL_CONFIG_REVISION_INVALID');
  assert.equal((await f.status(invalid)).body.state, 'absent');
  assert.equal((await f.call('POST', '/api/games', request(f.api.defaultProfileId, uuid(), { mock: false }))).body.errorCode, 'MODEL_CONFIG_REVISION_INVALID');
  const absent = request(uuid());
  assert.equal((await f.status(absent)).status, 404);
  assert.equal((await f.call('POST', '/api/games', absent)).status, 400);
});

test('null spectator player tokens never authorize starting or restoring an unstarted match', async t => {
  const f = await fixture(t, 'creation-null-token'), body = request(f.api.defaultProfileId, uuid(), { mySeat: undefined });
  let drives = 0; f.api._drive = () => { drives++; };
  const created = await f.call('POST', '/api/games', body); assert.equal(created.body.playerToken, null);
  assert.equal((await f.call('POST', `/api/games/${created.body.gameId}/start`, { token: null })).status, 403);
  assert.equal(drives, 0); await f.restart(); f.api._drive = () => { drives++; };
  assert.equal((await f.call('POST', `/api/games/${created.body.gameId}/resume`, { token: null })).status, 403);
  assert.equal(drives, 0);
  assert.equal((await f.call('POST', `/api/games/${created.body.gameId}/resume`, { token: created.body.godToken })).status, 200);
  assert.equal(drives, 0);
  const entry = f.api.games.get(created.body.gameId);
  entry.game.started = true; entry.game.paused = { kind: 'user' }; entry.game.markAnchor('night');
  assert.equal((await f.call('POST', `/api/games/${created.body.gameId}/resume`, { token: null })).status, 403);
  assert.equal(drives, 0);
});

test('a real Node process restart can find and restore an unstarted creation without an anchor', { timeout: 15000 }, async t => {
  const dir = cleanupAfter(t, makeDataDir('creation-process'));
  let child;
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) {
      const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
    }
  };
  t.after(stop);
  const code = `const http=require('node:http'),path=require('node:path');const {makeApiIn}=require('./test/helpers/helpers-tmpdir');
    const api=makeApiIn(process.argv[1]).api;if(process.argv[2]==='fail')api.saveGame=async()=>false;api._profileMigrationReady.then(()=>{
    const server=http.createServer((req,res)=>{const u=new URL(req.url,'http://localhost');void api.handle(req,res,u.pathname,u.searchParams)});
    server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port,pid:api.defaultProfileId})+String.fromCharCode(10)))});`;
  const boot = async (failSave = false) => {
    child = spawn(process.execPath, ['-e', code, dir, failSave ? 'fail' : 'normal'], { cwd: path.join(__dirname, '..', '..', '..', '..', '.'), stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
      let out = ''; const timer = setTimeout(() => reject(Error('Child start timed out')), 5000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(Error(`Fixture process exited (${code})`)); });
      child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(out.trim())); } });
    });
  };
  const call = async (port, method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  let running = await boot(true); const body = request(running.pid), failed = await call(running.port, 'POST', '/api/games', body);
  assert.equal(failed.status, 503);
  const spec = specification(body), prepared = JSON.parse(fs.readFileSync(path.join(dir, 'create-requests', `${spec.gameId}.json`), 'utf8'));
  await stop(); running = await boot();
  assert.equal((await call(running.port, 'GET', `/api/game-creations/${body.requestId}?profileId=${body.profileId}`)).body.state, 'pending');
  const first = await call(running.port, 'POST', '/api/games', body);
  assert.equal(first.status, 200); assert.equal(first.body.godToken, prepared.initialDoc.tokens.god);
  const saveFile = path.join(dir, 'saves', `${first.body.gameId}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(saveFile, 'utf8')).game, prepared.initialDoc.game);
  const saved = fs.readFileSync(saveFile, 'utf8'); await stop(); running = await boot();
  const found = await call(running.port, 'GET', `/api/game-creations/${body.requestId}?profileId=${body.profileId}`);
  assert.equal(found.body.state, 'created'); assert.equal(found.body.receipt.godToken, first.body.godToken);
  const resumed = await call(running.port, 'POST', `/api/games/${first.body.gameId}/resume`, { token: first.body.godToken });
  assert.equal(resumed.status, 200); assert.equal(resumed.body.started, false);
  assert.equal(fs.readFileSync(saveFile, 'utf8'), saved, 'read-only recovery never writes/starts the game');
  await stop();
});
