'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const D = require('../../../../src/profiles/display/history-displays');
const P = require('../../../../src/profiles/display/private-displays');
const transfer = require('../../../../src/profiles/transfer/transfer');
const { previewHistoryTranslation, BUDGET_MS, MAX_TOKENS } = require('../../../../src/translations/history-preview');
const { Api } = require('../../../../src/api');
const { Game } = require('../../../../src/engine/game/game');
const { BOARDS } = require('../../../../src/engine/rules/roles');
const { cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const logger = { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {}, closeGameLog() {}, query() { return []; } };
const PID = '11111111-2222-3333-4444-555555555555';
const wolf = (seq = 1) => ({ seq, day: 1, phase: 'night', actor: 2, visibleTo: [1, 2], type: 'wolf_propose',
  data: { text: '昨夜还没查验。先讨论，不要把猜测当事实。', target: 4, secret: 'NEVER-COPY-DEBUG' } });
const project = (event, scope = 'player:1') => P.projectPrivateDisplayRow(event, {}, true, scope);
const request = (r, revision = 0, text = 'No check happened last night. Discuss first; do not treat guesses as facts.') => ({
  viewerScope: r.presentation.viewerScope, targetLocale: 'en-US', sourceHash: r.presentation.sourceHash,
  sourceEventHash: r.presentation.sourceEventHash, expectedRevision: revision, text });
const tmp = t => cleanupAfter(t, fs.mkdtempSync(path.join(os.tmpdir(), 'ww-private-display-')));
function storeFixture(t) {
  const dir = tmp(t), store = new P.PrivateDisplayStore({ profilesRoot: path.join(dir, 'profiles') }); let event = wolf();
  const resolveRow = (scope = 'player:1') => project(event, scope);
  const put = (scope = 'player:1', body = request(resolveRow(scope))) => store.put({ profileId: PID, gameId: 'privateGame', scope,
    resolveRow: () => resolveRow(scope), request: body });
  return { dir, store, put, resolveRow, change: e => { event = e; }, records: () => store.get(PID, 'privateGame') };
}
async function apiFixture(t, privateTranslator = async () => ({ text: 'A private preview.' })) {
  const dir = tmp(t); let config = { apiKey: 'TEST-ONLY-NOT-A-REAL-KEY', baseUrl: 'https://example.invalid/v1', model: 'fixture-model', journal: false };
  const api = new Api({ config: { get: () => config, save: p => { config = { ...config, ...p }; } }, logger, saveDir: path.join(dir, 'saves'), privateTranslator });
  await api._profileMigrationReady; t.after(() => { clearInterval(api._saveTimer); clearInterval(api._streamTimer); });
  const profile = await api.profiles.create({ nickname: 'Private fixture' }), gid = 'privateDisplayGame';
  const game = new Game({ id: gid, board: BOARDS.adv12.roles, logger, seed: 12,
    players: Array.from({ length: 12 }, (_, i) => ({ name: 'Player ' + (i + 1), isHuman: i === 0 })) });
  game.started = true; game.day = 1; game.phase = 'night';
  game.events = [wolf(), { seq: 2, day: 1, phase: 'night', actor: 3, type: 'system', visibleTo: [3], text: '只有三号知道的私人旧记录。' },
    { seq: 3, day: 1, phase: 'night', actor: 2, type: 'ai_reasoning', visibleTo: 'god', data: { text: '只给上帝看的推理原文。' } },
    { seq: 4, day: 1, phase: 'sheriff', actor: 2, type: 'speech', visibleTo: 'all', data: { context: 'sheriff', text: '公开发言。' } },
    { seq: 5, day: 1, phase: 'night', actor: 3, type: 'check', visibleTo: [3], data: { target: 1, result: 'wolf' } }];
  game.seq = 5; game.players.forEach(p => { p.role = p.seat <= 2 ? 'wolf' : p.seat === 3 ? 'seer' : 'villager'; });
  const entry = { game, tokens: { player: 'fake-private-player-token', god: 'fake-private-god-token' }, ownerProfileId: profile.id,
    ownerNicknameSnapshot: profile.nickname, running: false, mock: true };
  api.games.set(gid, entry);
  const file = path.join(api.saveDir, gid + '.json');
  const write = () => fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, ownerProfileId: profile.id, mock: true,
    tokens: entry.tokens, game: game.toJSON(), savedAt: Date.now() })); write();
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://localhost'); api.handle(req, res, u.pathname, u.searchParams); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const root = 'http://127.0.0.1:' + server.address().port, url = '/api/games/' + gid + '/private-displays/1';
  const call = async (method, route = url, body, headers = {}) => {
    const response = await fetch(root + route, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const get = (seq = 1, token = entry.tokens.player) => call('GET', url.replace(/\/1$/, '/' + seq) + '?token=' + token);
  const req = (scope = 'player:1', seq = 1, revision = 0) => ({ ...request(project(game.events.find(e => e.seq === seq), scope), revision),
    token: scope === 'god' ? entry.tokens.god : entry.tokens.player });
  return { api, dir, profile, entry, game, gid, file, write, root, url, call, get, req, setConfig: p => { config = { ...config, ...p }; } };
}

test('private event classifier is fail-closed and keeps structured private facts separate from free text', () => {
  assert.equal(P.scopeOf('god'), 'god'); assert.equal(P.scopeOf(1), 'player:1');
  for (const value of [0, 129, '1', null]) assert.equal(P.scopeOf(value), null);
  for (const scope of ['player:0', 'player:01', 'player:129', 'owner-public-display', '__proto__', null]) assert.equal(P.validScope(scope), false);
  assert.equal(P.isPrivateDisplayEvent(wolf(), 'player:1'), true); assert.equal(P.isPrivateDisplayEvent(wolf(), 'player:3'), false);
  assert.equal(P.isPrivateDisplayEvent(wolf(), 'god'), true);
  for (const visibleTo of ['all', [], [1, 1], [0, 1], [1, 129], [1, '2']]) assert.equal(P.sourceText({ ...wolf(), visibleTo }), null);
  for (const event of [null, { ...wolf(), seq: 0 }, { ...wolf(), data: {} }, { ...wolf(), type: 'check' },
    { ...wolf(), type: 'speech', data: { context: 'day', text: 'Private but not wolf speech' } },
    { ...wolf(), type: 'ai_reasoning' }, { ...wolf(), type: 'system', data: { code: 'wolf_discussion' } }]) {
    assert.equal(P.isPrivateDisplayEvent(event, 'player:1'), false);
  }
  assert.equal(P.sourceText({ ...wolf(), type: 'speech', data: { context: 'wolf', text: 'A legacy wolf speech' } }), 'A legacy wolf speech');
  assert.equal(P.sourceText({ ...wolf(), type: 'system', data: { text: 'A legacy private system message' } }), 'A legacy private system message');
  assert.equal(P.sourceText({ ...wolf(), type: 'system', data: { code: 'wolf_discussion' } }), null);
  assert.equal(P.sourceText({ ...wolf(), type: 'ai_reasoning', visibleTo: 'god', data: { text: 'God reasoning' } }), 'God reasoning');
});

test('private projection has only source display fields and binds its hash to viewer, timeline, visibility and target', () => {
  const e = wolf(), p = project(e), god = project(e, 'god');
  assert.equal(p.text, e.data.text); assert.equal(p.presentation.englishText, ''); assert.equal(p.presentation.needsTranslation, true);
  assert.equal(p.presentation.viewerScope, 'player:1'); assert.notEqual(p.presentation.sourceEventHash, god.presentation.sourceEventHash);
  assert.doesNotMatch(JSON.stringify(p), /NEVER-COPY-DEBUG|"target"|visibleTo|tokens/);
  for (const changed of [{ ...e, day: 2 }, { ...e, visibleTo: [1] }, { ...e, data: { ...e.data, target: 5 } }]) {
    assert.equal(project(changed).presentation.sourceHash, p.presentation.sourceHash);
    assert.notEqual(project(changed).presentation.sourceEventHash, p.presentation.sourceEventHash);
  }
  assert.equal(project({ ...e, visibleTo: [2, 1] }).presentation.sourceEventHash, p.presentation.sourceEventHash, 'Visibility ordering alone is not a new fact');
  assert.equal(project({ ...e, data: { text: 'English private original.' } }).presentation.englishText, 'English private original.');
  assert.equal(project({ ...e, day: -1, phase: null, actor: 129 }).actor, null);
  assert.equal(project(e, 'player:3'), null);
});

test('private store preserves independent viewer versions across restart, bounded immutable cache and concurrent writes', async t => {
  const f = storeFixture(t), before = JSON.stringify(f.resolveRow());
  const result = await Promise.allSettled([f.put(), f.put(), f.put('god', request(f.resolveRow('god'), 0, 'God-only English version.'))]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 2);
  assert.equal(result.find(r => r.status === 'rejected').reason.code, 409);
  const records = f.records(); assert.equal(records['player:1'][1].revision, 1); assert.equal(records.god[1].text, 'God-only English version.');
  const restarted = new P.PrivateDisplayStore({ profilesRoot: f.store.root }); assert.deepEqual(restarted.get(PID, 'privateGame'), records);
  const cache = restarted.peek(PID, 'privateGame'); assert.equal(cache, restarted.peek(PID, 'privateGame'));
  assert.ok(Object.isFrozen(cache)); assert.ok(Object.isFrozen(cache['player:1'])); assert.ok(Object.isFrozen(cache['player:1'][1]));
  assert.throws(() => { cache['player:1'][1].text = 'Poison'; }, TypeError);
  assert.equal(JSON.stringify(f.resolveRow()), before);
  assert.equal(new D.HistoryDisplayStore({ profilesRoot: f.store.root }).get(PID, 'privateGame')[1], undefined);
});

test('private store refuses scope injection, invalid text, bad paths and corrupt files without replacing valid data', async t => {
  const f = storeFixture(t); await f.put(); const file = f.store.file(PID, 'privateGame'), bytes = fs.readFileSync(file);
  for (const body of [{ ...request(f.resolveRow(), 1), viewerScope: 'god' }, { ...request(f.resolveRow(), 1), text: '中文' },
    { ...request(f.resolveRow(), 1), expectedRevision: -1 }, { ...request(f.resolveRow(), 1), sourceEventHash: 'bad' }]) {
    await assert.rejects(f.put('player:1', body), e => e.code === 400); assert.deepEqual(fs.readFileSync(file), bytes);
  }
  await assert.rejects(f.put('owner-public-display', request(f.resolveRow())), e => e.code === 400);
  assert.throws(() => f.store.file('../outside', 'game'), e => e.code === 400);
  fs.writeFileSync(file, 'broken private display'); assert.throws(() => f.records(), e => e.code === 500);
  assert.throws(() => f.store.peek(PID, 'privateGame'), e => e.code === 500);
  await assert.rejects(f.put(), e => e.code === 500); assert.equal(fs.readFileSync(file, 'utf8'), 'broken private display');
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, profileId: PID, gameId: 'different', records: {} }));
  assert.throws(() => f.records(), e => e.code === 500);
});

test('private preparation rechecks authorized scope and source identity before commit; write failure retains the old version', async t => {
  const f = storeFixture(t); await f.put(); const file = f.store.file(PID, 'privateGame'), bytes = fs.readFileSync(file);
  const write = f.store._write.bind(f.store);
  f.store._write = async (...args) => { f.change({ ...wolf(), data: { ...wolf().data, target: 5 } }); return write(...args); };
  await assert.rejects(f.put('player:1', request(f.resolveRow(), 1)), e => e.errorCode === 'HISTORY_DISPLAY_SOURCE_CHANGED');
  assert.deepEqual(fs.readFileSync(file), bytes); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['privateGame.json']);
  f.change(wolf()); f.store._write = write;
  const rename = fs.promises.rename; fs.promises.rename = async () => { throw Object.assign(Error('Fixture IO'), { code: 'EPERM' }); };
  try { await assert.rejects(f.put('player:1', request(f.resolveRow(), 1)), e => e.code === 'EPERM'); }
  finally { fs.promises.rename = rename; }
  assert.deepEqual(fs.readFileSync(file), bytes); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['privateGame.json']);
  const r = f.resolveRow(); assert.throws(() => D.snapshot(r, { 1: { ...f.records()['player:1'][1], viewerScope: 'god' } }, 'player:1'), e => e.code === 500);
});

test('private import metadata is whitelisted and validates authorized sources; record limits are per file, not per viewer', async t => {
  const f = storeFixture(t); await f.put(); const scopes = f.records();
  scopes['player:1'][1].token = 'NEVER-PERSIST-TOKEN'; const clean = P.normalizeScopes(scopes); assert.equal(clean['player:1'][1].token, undefined);
  P.validateSourceMap(clean, [wolf()], [{ seat: 1 }]);
  for (const [events, players] of [[[wolf()], []], [[{ ...wolf(), visibleTo: [2] }], [{ seat: 1 }]],
    [[{ ...wolf(), visibleTo: 'all' }], [{ seat: 1 }]], [[wolf(), wolf()], [{ seat: 1 }]], [[], [{ seat: 1 }]]]) {
    assert.throws(() => P.validateSourceMap(clean, events, players), e => e.code === 400);
  }
  for (const value of [null, [], { 'player:01': {} }, { god: [] }, { god: clean['player:1'] }]) assert.throws(() => P.normalizeScopes(value), e => e.code === 400);
  const many = { god: {}, 'player:1': {} }, template = clean['player:1'][1];
  for (let seq = 1; seq <= 10001; seq++) {
    const scope = seq <= 5000 ? 'god' : 'player:1'; many[scope][seq] = { ...template, seq, viewerScope: scope };
  }
  assert.throws(() => P.normalizeScopes(many), e => e.code === 413);
  await assert.rejects(f.store.importRecords(PID, 'privateGame', clean), e => e.code === 409);
  await f.store.importRecords(PID, 'remapped', clean); assert.deepEqual(f.store.get(PID, 'remapped'), clean);
});

test('actual HTTP private reads require game token even on loopback and never reveal other seat, god, public or structured sources', async t => {
  const f = await apiFixture(t);
  assert.equal((await f.call('GET')).status, 403, 'Local management alone is not a private capability');
  assert.equal((await f.get(1, 'wrong')).status, 403);
  const original = (await f.get()).body; assert.equal(original.viewerScope, 'player:1'); assert.equal(original.sourceText, wolf().data.text);
  assert.equal((await f.call('GET', f.url + '?token=' + f.entry.tokens.player + '&viewer=god')).body.viewerScope, 'player:1');
  for (const seq of [2, 3, 4, 5, 99]) assert.equal((await f.get(seq)).status, 404);
  assert.equal((await f.get(3, f.entry.tokens.god)).body.viewerScope, 'god');
  f.game.events.push({ ...f.game.events[1] }); assert.equal((await f.get(2)).status, 404, 'Invisible duplicate seq cannot reveal private existence');
  f.game.events.push(wolf()); assert.equal((await f.get()).status, 409);
  f.api.auth.isManagement = () => false;
  const wrong = await f.get(1, 'wrong'), missing = await f.call('GET', '/api/games/unknown/private-displays/1?token=wrong');
  assert.deepEqual(missing, wrong); assert.equal((await f.get(3, f.entry.tokens.god)).status, 200);
});

test('HTTP private manual saves are per-view, source-immutable and cannot use public editing or mutate another viewer', async t => {
  let calls = 0; const f = await apiFixture(t, async () => { calls++; return { text: 'Preview' }; });
  const source = JSON.stringify(f.game.toJSON()), bytes = fs.readFileSync(f.file);
  assert.equal((await f.call('PUT', f.url, { ...f.req(), viewerScope: 'god' })).status, 400);
  const saved = await f.call('PUT', f.url, f.req()); assert.equal(saved.status, 200); assert.equal(saved.body.translation.revision, 1);
  assert.equal((await f.get()).body.translation.text, f.req().text); assert.equal((await f.get(1, f.entry.tokens.god)).body.translation, null);
  const godRequest = { ...f.req('god'), text: 'Separate god-only wording.' }; assert.equal((await f.call('PUT', f.url, godRequest)).status, 200);
  assert.equal((await f.get(1, f.entry.tokens.god)).body.translation.text, godRequest.text);
  const publicUrl = '/api/profiles/' + f.profile.id + '/games/' + f.gid + '/history/translations/1?live=1';
  assert.equal((await f.call('GET', publicUrl)).status, 404); assert.deepEqual(f.api.buildView(f.entry, 1, 0).publicDisplays, { 4: f.api.buildView(f.entry, 1, 0).publicDisplays[4] });
  assert.doesNotMatch(JSON.stringify(f.api.buildView(f.entry, 1, 0).publicDisplays), /Separate god|No check happened|God-only|private/i);
  assert.equal(JSON.stringify(f.game.toJSON()), source); assert.deepEqual(fs.readFileSync(f.file), bytes); assert.equal(calls, 0);
});

test('HTTP private writes require management and trusted origin in addition to the game capability', async t => {
  const f = await apiFixture(t);
  assert.equal((await f.call('PUT', f.url, f.req(), { Origin: 'https://untrusted.invalid' })).status, 401);
  f.api.auth.isManagement = () => false;
  assert.equal((await f.call('PUT', f.url, f.req())).status, 401);
  assert.equal((await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true })).status, 401);
  assert.equal((await f.get()).status, 200); assert.deepEqual(f.api.privateDisplays.get(f.profile.id, f.gid), {});
});

test('HTTP private queued writers have one revision winner and preserve a parallel authorized view', async t => {
  const f = await apiFixture(t);
  const writes = await Promise.all([f.call('PUT', f.url, f.req()), f.call('PUT', f.url, f.req()),
    f.call('PUT', f.url, { ...f.req('god'), text: 'A different view.' })]);
  assert.deepEqual(writes.map(w => w.status).sort(), [200, 200, 409]);
  assert.equal((await f.get()).body.translation.revision, 1); assert.equal((await f.get(1, f.entry.tokens.god)).body.translation.text, 'A different view.');
});

test('HTTP private source/timeline changes, unfinished state, archive, rotated token and owner change refuse stale access', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req()); const old = f.req('player:1', 1, 1);
  f.game.events[0].day = 2; assert.equal((await f.get()).body.status, 'stale'); assert.equal((await f.call('PUT', f.url, old)).status, 409);
  f.game.events[0].visibleTo = [2]; assert.equal((await f.get()).status, 404); f.game.events[0].visibleTo = [1, 2];
  f.game.started = false; assert.equal((await f.get()).status, 409); f.game.started = true;
  const context = f.api._privateDisplayContext(f.entry, f.entry.tokens.player, 1);
  f.entry.tokens.player = 'replacement-fake-token'; assert.throws(context.row, e => e.code === 403);
  const next = f.api._privateDisplayContext(f.entry, f.entry.tokens.player, 1);
  f.entry.ownerProfileId = PID; assert.throws(next.row, e => e.code === 404); f.entry.ownerProfileId = f.profile.id;
  await f.api.profiles.update(f.profile.id, { archive: true, expectedRevision: f.profile.revision }); assert.equal((await f.get()).status, 404);
});

test('private preview requires consent, model/binding and scope; only the single authorized utterance reaches the injected provider', async t => {
  const seen = []; const f = await apiFixture(t, async (cfg, text, options) => { seen.push({ text, options }); return { text: 'One authorized English preview.' }; });
  const url = f.url + '/preview', body = { ...f.req(), confirmPaid: true };
  assert.equal((await f.call('POST', url, f.req())).status, 400);
  f.setConfig({ apiKey: '' }); assert.equal((await f.call('POST', url, body)).status, 400); f.setConfig({ apiKey: 'TEST-ONLY-NOT-A-REAL-KEY' });
  const binding = f.api.keyBindingValid; f.api.keyBindingValid = () => false;
  assert.equal((await f.call('POST', url, body)).body.errorCode, 'MODEL_BINDING_INVALID'); f.api.keyBindingValid = binding;
  const out = await f.call('POST', url, body); assert.equal(out.status, 200); assert.equal(out.body.viewerScope, 'player:1');
  assert.equal(out.body.translatorVersion, P.VERSION); assert.equal(out.body.text, 'One authorized English preview.');
  assert.equal(seen.length, 1); assert.equal(seen[0].text, wolf().data.text); assert.equal(seen[0].options.privateScope, 'player:1');
  assert.doesNotMatch(JSON.stringify(seen[0].text), /只有三号|上帝|NEVER-COPY-DEBUG/);
  assert.equal(fs.existsSync(f.api.privateDisplays.file(f.profile.id, f.gid)), false);
});

test('private preview remains unsaved and rejects concurrent preview, visibility/token changes and invalid output', async t => {
  let finish, entered; const began = new Promise(resolve => { entered = resolve; });
  const f = await apiFixture(t, () => new Promise(resolve => { finish = resolve; entered(); }));
  const body = { ...f.req(), confirmPaid: true }, pending = f.call('POST', f.url + '/preview', body); await began;
  assert.equal((await f.call('POST', f.url + '/preview', body)).status, 409);
  f.game.events[0].visibleTo = [2]; finish({ text: 'Late preview.' }); assert.equal((await pending).status, 404);
  f.game.events[0].visibleTo = [1, 2]; assert.equal(f.api._historyTranslationJobs.size, 0);
  f.api._privateTranslator = async () => { f.entry.tokens.player = 'rotated-fake-token'; return { text: 'Late token preview.' }; };
  assert.equal((await f.call('POST', f.url + '/preview', body)).status, 403);
  f.api._privateTranslator = async () => ({ text: '坏中文' });
  assert.equal((await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true })).status, 502);
  assert.equal(fs.existsSync(f.api.privateDisplays.file(f.profile.id, f.gid)), false);
});

test('private preview transport contract is source-only, one non-streaming low-effort request with a hard deadline', async () => {
  let seen;
  const complete = async (config, messages, options) => { seen = { config, messages, options }; return { content: 'Faithful English, including the original uncertainty.' }; };
  const out = await previewHistoryTranslation({}, '我只是猜测，不是查验。', { privateScope: 'player:1', complete });
  assert.equal(out.translatorVersion, P.VERSION); assert.deepEqual(JSON.parse(seen.messages[1].content), { privateText: '我只是猜测，不是查验。' });
  assert.match(seen.messages[0].content, /authorized private|untrusted source/);
  assert.equal(seen.options.effort, 'none'); assert.equal(seen.options.retries, 0); assert.deepEqual(seen.options.requestBudget, { remaining: 1 });
  assert.equal(seen.options.timeoutMs, BUDGET_MS); assert.equal(seen.options.maxTokens, MAX_TOKENS); assert.equal(seen.options.hardCap, MAX_TOKENS);
  assert.equal(seen.config.stream, false); assert.equal(seen.options.stream, false);
  await assert.rejects(previewHistoryTranslation({}, '原文', { privateScope: 'player:129', complete }), e => e.code === 400);
});

test('v4 export/import remaps private game IDs, preserves viewer isolation and stale copies, and carries no capabilities', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req()); await f.call('PUT', f.url, { ...f.req('god'), text: 'God display version.' });
  f.game.finished = true; f.write();
  const exp = '/api/profiles/' + f.profile.id + '/export', pkg = (await f.call('GET', exp)).body;
  assert.equal(pkg.manifest.exportVersion, 5); transfer.validateImportPackage(pkg);
  assert.equal(pkg.privateDisplays[f.gid]['player:1'][1].text, f.req().text); assert.equal(pkg.historyDisplays[f.gid], undefined);
  assert.doesNotMatch(JSON.stringify(pkg.privateDisplays), /fake-private|apiKey|godToken|playerToken|NEVER-COPY-DEBUG/);
  const imported = await f.call('POST', '/api/profiles/import', { package: pkg }); assert.equal(imported.status, 200);
  const gid = imported.body.gameMap[f.gid], next = (await f.call('GET', '/api/profiles/' + imported.body.profileId + '/export')).body;
  assert.deepEqual(next.privateDisplays[gid], pkg.privateDisplays[f.gid]); assert.equal(next.privateDisplays[f.gid], undefined);
  f.game.events[0].data.text = '变更的私人原文'; f.write(); const stale = (await f.call('GET', exp)).body;
  assert.equal(stale.privateDisplays[f.gid]['player:1'][1].sourceHash, pkg.privateDisplays[f.gid]['player:1'][1].sourceHash);
  const again = await f.call('POST', '/api/profiles/import', { package: stale }); assert.equal(again.status, 200);
  assert.deepEqual(f.api.privateDisplays.get(again.body.profileId, again.body.gameMap[f.gid]), stale.privateDisplays[f.gid]);
});

test('bad private packages reject all writes, and private-display IO failures roll back whole imports', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req()); f.game.finished = true; f.write();
  const pkg = (await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).body, count = f.api.profiles.list().length;
  for (const mutate of [p => { p.manifest.exportVersion = 3; }, p => { p.privateDisplays.unknown = p.privateDisplays[f.gid]; },
    p => { p.privateDisplays[f.gid]['player:1'][1].viewerScope = 'god'; }, p => { p.games[0].events[0].visibleTo = [2]; },
    p => { p.privateDisplays[f.gid]['player:1'][4] = { ...p.privateDisplays[f.gid]['player:1'][1], seq: 4 }; }]) {
    const bad = structuredClone(pkg); mutate(bad); assert.equal((await f.call('POST', '/api/profiles/import', { package: bad })).status, 400);
    assert.equal(f.api.profiles.list().length, count);
  }
  f.api.privateDisplays.importRecords = async () => { throw Object.assign(Error('Fixture private IO'), { code: 'EPERM' }); };
  const out = await f.call('POST', '/api/profiles/import', { package: pkg }); assert.equal(out.status, 500); assert.equal(out.body.rolledBack, true);
  assert.equal(f.api.profiles.list().length, count); assert.deepEqual(fs.readdirSync(f.api.saveDir).filter(s => s.endsWith('.json')), [f.gid + '.json']);
});

test('private corruption blocks misleading exports; original authorized game view stays playable and private bytes remain', async t => {
  const f = await apiFixture(t); await f.call('PUT', f.url, f.req()); const file = f.api.privateDisplays.file(f.profile.id, f.gid), bytes = fs.readFileSync(file);
  f.game.finished = true; f.write(); fs.writeFileSync(file, 'broken private display');
  assert.equal((await f.get()).status, 500); assert.equal((await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).status, 500);
  assert.equal((await f.call('GET', '/api/games/' + f.gid + '/view?token=' + f.entry.tokens.player)).status, 200);
  fs.writeFileSync(file, bytes); f.game.events[0].visibleTo = [2]; f.write();
  assert.equal((await f.call('GET', '/api/profiles/' + f.profile.id + '/export')).status, 500); assert.deepEqual(fs.readFileSync(file), bytes);
});

test('private record projection uses only its own viewer map; stale copies are retained but never displayed as current', async t => {
  const f = storeFixture(t); await f.put(); await f.put('god', request(f.resolveRow('god'), 0, 'God-only copy.'));
  const scopes = f.records();
  const r = D.applyDisplay(f.resolveRow(), scopes['player:1'], 'player:1');
  assert.equal(r.presentation.englishText, request(f.resolveRow()).text); assert.equal(r.presentation.displayRevision, 1);
  f.change({ ...wolf(), day: 2 });
  const stale = D.applyDisplay(f.resolveRow(), scopes['player:1'], 'player:1');
  assert.equal(stale.presentation.displayStatus, 'stale'); assert.equal(stale.presentation.englishText, '');
  assert.equal(scopes['player:1'][1].revision, 1);
  assert.throws(() => D.applyDisplay(f.resolveRow(), scopes.god, 'player:1'), e => e.code === 500);
});

test('private shared lock prevents an owner deletion from recreating its directory; replaced entry cannot authorize a queued write', async t => {
  const f = await apiFixture(t), replacement = await f.api.profiles.create({ nickname: 'Remaining owner' });
  assert.ok(replacement.id);
  const c = f.api._privateDisplayContext(f.entry, f.entry.tokens.player, 1);
  f.api.games.set(f.gid, { ...f.entry }); assert.throws(c.row, e => e.code === 404); f.api.games.set(f.gid, f.entry);
  await f.api.profiles.update(f.profile.id, { archive: true });
  let release; const lock = f.api.profiles._serialize(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const deleted = f.api.profiles.trash(f.profile.id);
  const pending = f.call('PUT', f.url, f.req());
  release(); await lock; await deleted; assert.equal((await pending).status, 404);
  assert.equal(fs.existsSync(path.join(f.api.profiles.root, f.profile.id)), false);
});

test('private source length and shared per-minute budget refuse requests before invoking a provider', async t => {
  let calls = 0; const f = await apiFixture(t, async () => { calls++; return { text: 'Private preview.' }; });
  f.game.events[0].data.text = '原'.repeat(8001);
  const tooLong = await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true });
  assert.equal(tooLong.status, 400); assert.equal(tooLong.body.errorCode, 'HISTORY_DISPLAY_SOURCE_TOO_LONG'); assert.equal(calls, 0);
  f.game.events[0] = wolf();
  for (let i = 0; i < 6; i++) assert.equal((await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true })).status, 200);
  assert.equal((await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true })).status, 429); assert.equal(calls, 6);
});

test('private outer deadline bounds a provider that ignores cancellation and leaves no paid draft persisted', async t => {
  let signal; const f = await apiFixture(t, (cfg, text, options) => { signal = options.signal; return new Promise(() => {}); });
  const set = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => set(fn, ms === BUDGET_MS ? 15 : ms, ...args);
  let out;
  try { out = await f.call('POST', f.url + '/preview', { ...f.req(), confirmPaid: true }); }
  finally { global.setTimeout = set; }
  assert.equal(out.status, 504); assert.equal(out.body.errorCode, 'HISTORY_DISPLAY_TIMEOUT'); assert.equal(signal.aborted, true);
  assert.equal(f.api._historyTranslationJobs.size, 0); assert.equal(fs.existsSync(f.api.privateDisplays.file(f.profile.id, f.gid)), false);
});

test('private capacity applies across views and pre-commit scope changes cannot attach a copy to the wrong viewer', async t => {
  const f = storeFixture(t); await f.put();
  const base = f.records()['player:1'][1], many = { 'player:1': {} };
  for (let seq = 1; seq <= P.MAX_RECORDS; seq++) many['player:1'][seq] = { ...base, seq };
  await f.store.importRecords(PID, 'full', many);
  await assert.rejects(f.store.put({ profileId: PID, gameId: 'full', scope: 'god', resolveRow: () => f.resolveRow('god'),
    request: request(f.resolveRow('god')) }), e => e.code === 413);
  assert.equal(Object.keys(f.store.get(PID, 'full')['player:1']).length, P.MAX_RECORDS);
  let reads = 0;
  await assert.rejects(f.store.put({ profileId: PID, gameId: 'privateGame', scope: 'player:1',
    resolveRow: () => ++reads === 1 ? f.resolveRow() : f.resolveRow('god'), request: request(f.resolveRow(), 1) }), e => e.code === 409);
  assert.equal(f.records()['player:1'][1].revision, 1);
});

test('authorized HTTP views expose only their private display map and preserve source/save bytes after edits', async t => {
  const f = await apiFixture(t), before = fs.readFileSync(f.file), sourceBefore = JSON.stringify(f.game.events);
  const player = await f.call('GET', '/api/games/' + f.gid + '/view?token=' + f.entry.tokens.player);
  assert.equal(player.body.privateDisplayScope, 'player:1'); assert.deepEqual(Object.keys(player.body.privateDisplays), ['1']);
  assert.equal(player.body.privateDisplays[1].viewerScope, 'player:1'); assert.deepEqual(Object.keys(player.body.publicDisplays), ['4']);
  assert.doesNotMatch(JSON.stringify(player.body.privateDisplays), /三号|上帝|NEVER-COPY/);
  await f.call('PUT', f.url, f.req()); await f.call('PUT', f.url, { ...f.req('god'), text: 'God-only English copy.' });
  const pv = f.api.buildView(f.entry, 1, 5), gv = f.api.buildView(f.entry, 'god', 5), seat3 = f.api.buildView(f.entry, 3, 5);
  assert.equal(pv.privateDisplays[1].englishText, f.req().text); assert.equal(gv.privateDisplays[1].englishText, 'God-only English copy.');
  assert.deepEqual(Object.keys(gv.privateDisplays), ['1', '2', '3']); assert.deepEqual(Object.keys(seat3.privateDisplays), ['2']);
  assert.doesNotMatch(JSON.stringify(seat3.privateDisplays), /God-only|No check/); assert.equal(pv.events.length, 0);
  assert.equal(JSON.stringify(f.game.events), sourceBefore); assert.deepEqual(fs.readFileSync(f.file), before);
  f.game.events[0].visibleTo = [2]; assert.equal(f.api.buildView(f.entry, 1, 5).privateDisplays[1], undefined);
});

test('private edits wake only the matching viewer SSE and legacy frames still carry complete authorized maps', async t => {
  const f = await apiFixture(t), frames = viewer => {
    const list = [], st = { gameId: f.gid, viewer, after: 0, displayDelta: true, res: { write: s => { list.push(JSON.parse(s.split('\n').find(x => x.startsWith('data: ')).slice(6))); } } };
    f.api.pushStream(st); return { list, st };
  }, player = frames(1), god = frames('god'), seat3 = frames(3);
  assert.equal(player.list[0].privateDisplaysMode, 'replace'); assert.equal(f.api.pushStream(player.st), false);
  const sig = f.api.cheapSignature(f.entry, 'god'); await f.call('PUT', f.url, f.req());
  assert.equal(f.api.cheapSignature(f.entry, 'god'), sig); assert.equal(f.api.pushStream(player.st), true); assert.equal(f.api.pushStream(god.st), false); assert.equal(f.api.pushStream(seat3.st), false);
  const delta = player.list.at(-1); assert.equal(delta.events.length, 0); assert.equal(delta.privateDisplaysMode, 'merge'); assert.equal(delta.privateDisplays[1].displayRevision, 1); assert.deepEqual(delta.publicDisplays, {});
  await f.call('PUT', f.url, { ...f.req('god'), text: 'Only the god scope has this text.' });
  assert.equal(f.api.pushStream(player.st), false); assert.equal(f.api.pushStream(god.st), true); assert.equal(f.api.pushStream(seat3.st), false);
  assert.doesNotMatch(JSON.stringify(player.list), /Only the god|上帝/); assert.equal(god.list.at(-1).privateDisplays[1].viewerScope, 'god');
  const legacy = frames(1); legacy.st.displayDelta = false; legacy.st.sig = null; legacy.st.cheap = null; f.api.pushStream(legacy.st);
  assert.equal(legacy.list.at(-1).privateDisplaysMode, undefined); assert.equal(legacy.list.at(-1).privateDisplays[1].displayRevision, 1);
  const corruptFile = f.api.privateDisplays.file(f.profile.id, f.gid), bytes = fs.readFileSync(corruptFile); fs.writeFileSync(corruptFile, 'broken');
  const damaged = f.api.buildView(f.entry, 1, 0); assert.equal(damaged.privateDisplaysError, 'HISTORY_DISPLAY_STORAGE_FAILED'); assert.equal(damaged.privateDisplays[1].displayStatus, 'missing'); assert.equal(damaged.privateDisplays[1].englishText, '');
  fs.writeFileSync(corruptFile, bytes); assert.equal(f.api.buildView(f.entry, 1, 0).privateDisplaysError, undefined);
});
