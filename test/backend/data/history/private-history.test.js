'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { Api } = require('../../../../src/api');
const { makeDataDir, cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {}, closeGameLog() {}, query() { return []; } };
const D = require('../../../../src/profiles/display/history-displays'), P = require('../../../../src/profiles/display/private-displays');
const H = require('../../../../src/profiles/display/private-history');
const { HistoryCapabilities, TTL_MS, MAX_LEASES } = require('../../../../src/profiles/display/history-capabilities');
const events = () => [
  { seq: 1, day: 1, phase: 'night', actor: 1, type: 'deal', visibleTo: [1], data: { role: 'wolf', memory: 'NEVER-COPY-MEMORY' } },
  { seq: 2, day: 1, phase: 'night', actor: 2, type: 'wolf_propose', visibleTo: [1, 2], data: { text: '先讨论，不把猜测当事实。', target: 4, debug: 'NEVER-COPY-DEBUG' } },
  { seq: 3, day: 1, phase: 'night', actor: 3, type: 'seer_check', visibleTo: [3], data: { target: 1, isWolf: true } },
  { seq: 4, day: 1, phase: 'night', actor: 2, type: 'ai_reasoning', visibleTo: 'god', data: { text: '只有上帝能看见的推理。', prompt: 'NEVER-COPY-PROMPT' } },
  { seq: 5, day: 1, phase: 'speech', actor: 2, type: 'speech', visibleTo: 'all', data: { context: 'day', text: 'A public speech.' } },
  { seq: 6, day: 1, phase: 'night', actor: 2, type: 'llm_error', visibleTo: 'god', text: 'NEVER-COPY-KEY-OR-DIAGNOSTICS' },
];
async function fixture(t, translator = async () => ({ text: 'A private preview.' })) {
  const dataDir = cleanupAfter(t, makeDataDir('private-history'));
  let cfg = { journal: false, apiKey: 'TEST-ONLY', baseUrl: 'https://example.invalid/v1', model: 'fixture-model' };
  const api = new Api({ config: { get: () => cfg, save(patch) { cfg = { ...cfg, ...patch }; } },
    logger: silentLogger, saveDir: path.join(dataDir, 'saves'), privateTranslator: translator });
  await api._profileMigrationReady;
  t.after(() => { clearInterval(api._saveTimer); clearInterval(api._streamTimer); });
  const profile = await api.profiles.create({ nickname: 'History fixture' }), gid = 'historyWithoutTokens';
  const doc = { schemaVersion: 2, ownerProfileId: profile.id, mock: true, savedAt: Date.now(), game: {
    id: gid, started: true, finished: true, phase: 'over', day: 2, rules: {}, board: { wolf: 2, seer: 1, villager: 1 }, events: events(),
    players: [{ seat: 1, name: '测试玩家', isHuman: true, role: 'wolf', memory: 'NEVER-COPY-MEMORY' },
      { seat: 2, name: '狼队友', role: 'wolf' }, { seat: 3, name: '预言家', role: 'seer' }, { seat: 4, name: '村民', role: 'villager' }],
  } };
  const file = path.join(api.saveDir, gid + '.json'), write = () => fs.writeFileSync(file, JSON.stringify(doc)); write();
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://localhost'); api.handle(req, res, u.pathname, u.searchParams); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `/api/profiles/${profile.id}/games/${gid}/history/private`;
  const call = async (method, route = base, body, headers = {}) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route, { method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  const access = (viewerScope = 'player', extra = {}) => call('POST', base + '/access', { viewerScope, ...extra });
  return { api, profile, gid, doc, file, write, base, call, access };
}

test('finished disk history grants separate player-only access without constructing or starting a live match', async t => {
  const f = await fixture(t), original = fs.readFileSync(f.file), before = JSON.stringify(f.doc);
  assert.equal((await f.call('GET')).status, 403, 'Management alone is not private history access');
  const access = await f.access(); assert.equal(access.status, 200);
  assert.equal(access.body.viewerScope, 'player:1'); assert.ok(access.body.token); assert.ok(access.body.expiresAt > Date.now());
  const page = await f.call('GET', f.base + '?token=' + access.body.token + '&displayLocale=en-US&limit=1');
  assert.equal(page.status, 200); assert.equal(page.body.viewerScope, 'player:1');
  assert.deepEqual(page.body.rows.map(e => e.seq), [1]); assert.equal(page.body.hasMore, true); assert.equal(page.body.nextAfter, 1);
  assert.match(page.body.rows[0].presentation.englishText, /Werewolf/); assert.doesNotMatch(JSON.stringify(page.body), /NEVER-COPY|visibleTo|"tokens"|seer_check|ai_reasoning/);
  assert.equal(f.api.games.size, 0); assert.equal(JSON.stringify(f.doc), before); assert.deepEqual(fs.readFileSync(f.file), original);
  const publicRows = await f.call('GET', f.base.replace(/\/private$/, '') + '?displayLocale=en-US');
  assert.deepEqual(publicRows.body.rows.map(e => e.seq), [5]);
});

test('God history needs explicit consent; independent English writes preserve source and other player scope', async t => {
  const f = await fixture(t);
  assert.equal((await f.access('god')).status, 400);
  const player = await f.access(), god = await f.access('god', { confirmGod: true });
  assert.equal(god.status, 200); const token = god.body.token;
  const page = await f.call('GET', f.base + '?token=' + token + '&displayLocale=en-US');
  assert.deepEqual(page.body.rows.map(e => e.seq), [1, 2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(page.body), /NEVER-COPY|A public speech/);
  const route = f.base + '/translations/2';
  const source = await f.call('GET', route + '?token=' + token); assert.equal(source.body.viewerScope, 'god');
  const req = { token, viewerScope: 'god', sourceHash: source.body.sourceHash, sourceEventHash: source.body.sourceEventHash,
    expectedRevision: 0, targetLocale: D.TARGET, text: 'Discuss first. Keep assumptions separate from facts.' };
  const original = fs.readFileSync(f.file);
  assert.equal((await f.call('PUT', route, req)).status, 200);
  const mine = await f.call('GET', route + '?token=' + player.body.token); assert.equal(mine.body.translation, null);
  assert.equal(f.api.privateDisplays.get(f.profile.id, f.gid).god[2].text, req.text);
  assert.deepEqual(fs.readFileSync(f.file), original); assert.equal(f.api.games.size, 0);
  assert.equal(P.projectPrivateDisplayRow(f.doc.game.events[1], f.doc.game, true, 'god').presentation.sourceEventHash, source.body.sourceEventHash);
});

test('history capability storage is bounded, hash-only, scoped, expiring and explicitly revocable', () => {
  let now = 100; const store = new HistoryCapabilities({ clock: () => now });
  const spec = { profileId: 'owner', gameId: 'match', scope: 'player:1', sourceIdentity: 'source' }, first = store.issue(spec);
  assert.equal(first.token.length, 43); assert.equal(first.expiresAt, 100 + TTL_MS);
  assert.ok(!JSON.stringify([...store.leases]).includes(first.token));
  assert.equal(store.read(first.token, 'owner', 'match').scope, 'player:1');
  for (const [token, pid, gid] of [[null, 'owner', 'match'], ['bad', 'owner', 'match'], [first.token, 'other', 'match'], [first.token, 'owner', 'other']]) {
    assert.throws(() => store.read(token, pid, gid), e => e.code === 403);
  }
  store.revoke(first.token, 'other', 'match'); assert.equal(store.leases.size, 1);
  store.revoke(first.token, 'owner', 'match'); store.revoke(first.token, 'owner', 'match'); assert.equal(store.leases.size, 0);
  for (let i = 0; i < MAX_LEASES; i++) store.issue(spec);
  assert.throws(() => store.issue(spec), e => e.code === 429); now += TTL_MS;
  assert.throws(() => store.read(first.token, 'owner', 'match'), e => e.code === 403);
  const next = store.issue(spec); assert.equal(store.leases.size, 1); now += TTL_MS;
  assert.throws(() => store.read(next.token, 'owner', 'match'), e => e.code === 403); assert.equal(store.leases.size, 0);
});

test('structured private facts use typed whitelists and deterministic English; damaged results are not guessed', () => {
  const source = { players: [{ seat: 1, name: '中文', isHuman: true }, { seat: 2, name: '中文' }], rules: { crowVoteBonus: 1 } };
  const cases = [['deal', { role: 'seer' }], ['teammates', { seats: [2] }], ['vote_cast', { target: 0 }],
    ['seer_check', { target: 2, isWolf: false }], ['witch_info', { killTarget: 0 }], ['witch_action', { killTarget: 2, antidote: true, poison: 0 }],
    ['night_guard', { target: 0 }], ['night_dream', { target: 2, consecutive: true }], ['wolfbeauty_charm', { target: 2 }],
    ['crow_curse', { target: 2, voteBonus: 1 }], ['admirer_crush', { target: 2 }], ['wolf_kill', { target: 2 }],
    ['wolf_kill_vote', { target: 2 }], ['role_reveal', { seat: 1, role: 'seer' }], ['system', { code: 'wolf_discussion', params: { round: 1, total: 2 } }]];
  for (const [type, data] of cases) {
    const event = { seq: 1, actor: 1, day: 1, phase: 'night', type, visibleTo: [1], data: { ...data, memory: 'NEVER-COPY' } };
    const before = JSON.stringify([event, source]), row = H.projectPrivateHistoryRow(event, source, 'player:1');
    assert.ok(row.presentation.englishText, type); assert.equal(row.presentation.editable, false); assert.equal(row.presentation.invalidPayload, false);
    assert.doesNotMatch(row.presentation.englishText, /\p{Script=Han}|undefined|NaN/u); assert.doesNotMatch(JSON.stringify(row), /NEVER-COPY/);
    assert.equal(JSON.stringify([event, source]), before); assert.equal(H.projectPrivateHistoryRow(event, source, 'player:2'), null);
  }
  for (const data of [{ target: 2 }, { target: 2, isWolf: 'false' }, { target: 0, isWolf: false }]) {
    const row = H.projectPrivateHistoryRow({ seq: 1, type: 'seer_check', actor: 1, visibleTo: [1], data }, source, 'player:1');
    assert.equal(row.presentation.englishText, ''); assert.equal(row.presentation.invalidPayload, true);
  }
  for (const event of [null, { ...events()[0], visibleTo: 'all' }, { ...events()[0], visibleTo: [] },
    { ...events()[0], visibleTo: [1, 1] }, { ...events()[0], seq: 0 }, events()[5], { ...events()[0], type: 'ai_thinking' },
    { ...events()[1], type: 'speech', data: { context: 'day', text: 'Not a wolf message' } }, { ...events()[3], visibleTo: [1] }]) {
    assert.equal(H.isPrivateHistoryEvent(event, 'god'), false);
  }
  const wolf = H.projectPrivateHistoryRow(events()[1], source, 'player:1'); assert.equal(wolf.presentation.editable, true); assert.equal(wolf.presentation.targetSeat, 4);
  assert.equal(H.projectPrivateHistoryRow(events()[3], source, 'god').presentation.editable, true);
});

test('read/edit leases cannot cross profile, game, scope, Origin or management-session boundaries', async t => {
  const f = await fixture(t), lease = (await f.access()).body, route = f.base + '/translations/2';
  const original = await f.call('GET', route + '?token=' + lease.token);
  const req = { token: lease.token, viewerScope: 'god', sourceHash: original.body.sourceHash, sourceEventHash: original.body.sourceEventHash,
    expectedRevision: 0, targetLocale: D.TARGET, text: 'A player copy.' };
  assert.equal((await f.call('PUT', route, req)).status, 400);
  assert.equal((await f.call('PUT', route, { ...req, viewerScope: 'player:1' }, { Origin: 'https://attacker.invalid' })).status, 401);
  assert.equal((await f.access('player:2')).status, 400);
  const other = await f.api.profiles.create({ nickname: 'Other' });
  assert.equal((await f.call('GET', f.base.replace(f.profile.id, other.id) + '?token=' + lease.token)).status, 403);
  assert.equal((await f.call('GET', f.base.replace(f.gid, 'other-match') + '?token=' + lease.token)).status, 403);
  assert.equal((await f.call('GET', f.base + '?token=' + lease.token + '&viewerScope=god')).body.viewerScope, 'player:1');
  const auth = f.api.auth.isManagement; f.api.auth.isManagement = () => false;
  const existing = await f.call('GET', f.base + '?token=' + lease.token), missing = await f.call('GET', f.base.replace(f.gid, 'missing') + '?token=' + lease.token);
  assert.equal(existing.status, 401); assert.deepEqual(existing, missing);
  assert.equal((await f.call('POST', f.base + '/access', { viewerScope: 'player' })).status, 401);
  f.api.auth.isManagement = auth;
  assert.equal((await f.call('GET', f.base + '/access')).status, 405);
  assert.equal((await f.call('POST', route + '/wrong', req)).status, 404);
});

test('expiry, revocation, source edits, archive and unfinished memory invalidate access without mutating records', async t => {
  const f = await fixture(t); let now = Date.now(); f.api.historyCapabilities.clock = () => now;
  const read = token => f.call('GET', f.base + '?token=' + token);
  let lease = (await f.access()).body; now += TTL_MS; assert.equal((await read(lease.token)).status, 403);
  lease = (await f.access()).body; assert.equal((await f.call('DELETE', f.base + '/access', { token: lease.token })).status, 200);
  assert.equal((await read(lease.token)).status, 403); assert.equal((await f.call('DELETE', f.base + '/access', { token: lease.token })).status, 200);
  lease = (await f.access()).body; f.doc.game.events[1].data.text += '源记录改变。'; f.write(); assert.equal((await read(lease.token)).status, 403);
  lease = (await f.access()).body; f.api.games.set(f.gid, { ownerProfileId: f.profile.id, game: { ...f.doc.game, finished: false } });
  assert.equal((await read(lease.token)).status, 409); assert.equal((await f.access()).status, 409); f.api.games.delete(f.gid);
  const p = f.api.profiles.get(f.profile.id); await f.api.profiles.update(f.profile.id, { expectedRevision: p.revision, archive: true });
  assert.equal((await read(lease.token)).status, 404); assert.equal(f.api.privateDisplays.get(f.profile.id, f.gid).god, undefined);
});

test('multiple/absent human seats are not guessed; old anchor event streams are read without a live game', async t => {
  const f = await fixture(t); f.doc.game.players[1].isHuman = true; f.write(); assert.equal((await f.access()).status, 404);
  f.doc.game.players.forEach(p => { p.isHuman = false; }); f.write(); assert.equal((await f.access()).status, 404);
  assert.equal((await f.access('god', { confirmGod: true })).status, 200);
  f.doc.game.players[0].isHuman = true; f.doc.anchor = { events: f.doc.game.events }; f.doc.game.events = []; f.write();
  const lease = (await f.access()).body, result = await f.call('GET', f.base + '?token=' + lease.token);
  assert.deepEqual(result.body.rows.map(row => row.seq), [1, 2]); assert.equal(f.api.games.size, 0);
  assert.equal((await f.call('GET', f.base + '?token=' + lease.token + '&after=-1')).status, 400);
  assert.equal((await f.call('GET', f.base + '?token=' + lease.token + '&displayLocale=fr')).status, 400);
  f.doc.anchor.events.push({ ...f.doc.anchor.events[0] }); f.write(); const bad = (await f.access()).body;
  assert.equal((await f.call('GET', f.base + '?token=' + bad.token)).status, 409);
  assert.equal((await f.call('GET', f.base + '/translations/1?token=' + bad.token)).status, 409);
});

test('simultaneous history edits have one winner and preserve independent source-bound English after API restart', async t => {
  const f = await fixture(t), lease = (await f.access()).body, route = f.base + '/translations/2';
  const base = (await f.call('GET', route + '?token=' + lease.token)).body;
  const req = { token: lease.token, viewerScope: lease.viewerScope, sourceHash: base.sourceHash, sourceEventHash: base.sourceEventHash,
    expectedRevision: 0, targetLocale: D.TARGET, text: 'The player’s confirmed English version.' };
  const results = await Promise.all([f.call('PUT', route, req), f.call('PUT', route, { ...req, text: 'A competing English version.' })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const stored = f.api.privateDisplays.get(f.profile.id, f.gid)['player:1'][2]; assert.equal(stored.revision, 1);
  const restarted = new Api({ config: { get: () => ({ journal: false, apiKey: '', model: '' }), save() {} }, logger: silentLogger, saveDir: path.dirname(f.file) });
  await restarted._profileMigrationReady; t.after(() => { clearInterval(restarted._saveTimer); clearInterval(restarted._streamTimer); });
  assert.throws(() => restarted._privateHistorySource(f.profile.id, f.gid, lease.token), e => e.code === 403);
  assert.equal(restarted.privateDisplays.get(f.profile.id, f.gid)['player:1'][2].text, stored.text); assert.equal(restarted.games.size, 0);
});

test('preview rechecks lease/session/source after the model returns and never saves automatically', async t => {
  for (const scenario of ['revoke', 'source', 'session', 'success']) {
    let release, count = 0;
    const f = await fixture(t, async () => { count++; return new Promise(resolve => { release = resolve; }); });
    const lease = (await f.access()).body, route = f.base + '/translations/2', source = (await f.call('GET', route + '?token=' + lease.token)).body;
    const body = { token: lease.token, viewerScope: lease.viewerScope, sourceHash: source.sourceHash, sourceEventHash: source.sourceEventHash,
      expectedRevision: 0, targetLocale: D.TARGET, confirmPaid: true };
    assert.equal((await f.call('POST', route + '/preview', { ...body, confirmPaid: false })).status, 400);
    const pending = f.call('POST', route + '/preview', body);
    for (let wait = 0; wait < 200 && !release; wait++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(typeof release, 'function', 'Fake preview must actually start; no unbounded wait');
    if (scenario === 'revoke') await f.call('DELETE', f.base + '/access', { token: lease.token });
    else if (scenario === 'source') { f.doc.game.events[1].data.text += '改变。'; f.write(); }
    else if (scenario === 'session') f.api.auth.isManagement = () => false;
    release({ text: 'A preview only.' }); const result = await pending;
    assert.equal(result.status, scenario === 'success' ? 200 : 403, scenario); assert.equal(count, 1);
    assert.deepEqual(f.api.privateDisplays.get(f.profile.id, f.gid), {}, scenario);
    assert.equal(f.api.games.size, 0); assert.equal(f.api._historyTranslationJobs.size, 0);
  }
});

test('v4 export/import remaps a finished game and makes its private copy readable using freshly granted history access', async t => {
  const f = await fixture(t), lease = (await f.access()).body, row = P.projectPrivateDisplayRow(f.doc.game.events[1], f.doc.game, true, lease.viewerScope);
  await f.api.privateDisplays.put({ profileId: f.profile.id, gameId: f.gid, scope: lease.viewerScope, resolveRow: () => row,
    request: { targetLocale: D.TARGET, viewerScope: lease.viewerScope, expectedRevision: 0, sourceHash: row.presentation.sourceHash,
      sourceEventHash: row.presentation.sourceEventHash, text: 'The confirmed private English survives transfer.' } });
  const exported = await f.call('GET', '/api/profiles/' + f.profile.id + '/export'); assert.equal(exported.status, 200);
  const imported = await f.api.importApplyRes(exported.body); assert.equal(imported.status, 200);
  const pid = imported.body.profileId, gid = imported.body.gameMap[f.gid], base = `/api/profiles/${pid}/games/${gid}/history/private`;
  assert.notEqual(gid, f.gid); const access = await f.call('POST', base + '/access', { viewerScope: 'player' }); assert.equal(access.status, 200);
  assert.equal((await f.call('GET', base + '?token=' + lease.token)).status, 403);
  const page = await f.call('GET', base + '?token=' + access.body.token + '&displayLocale=en-US'); assert.equal(page.status, 200);
  assert.equal(page.body.rows.find(row => row.seq === 2).presentation.englishText, 'The confirmed private English survives transfer.');
  assert.equal(f.api.games.size, 0);
});
