'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Game } = require('../../../../src/engine/game/game'), Session = require('../../../../web/shared/session-model');
const { makeDataDir, makeApiIn, terminateApi, silentLogger } = require('../../../helpers/helpers-tmpdir');
async function fixture(t) {
  const dir = makeDataDir('paused-http'), { api } = makeApiIn(dir, { config: { get: () => ({ apiKey: '', journal: false }), save() {} } });
  await api._profileMigrationReady;
  const game = new Game({ id: 'paused-A', board: { wolf: 1, seer: 1, villager: 3 },
    players: Array.from({ length: 5 }, (_, n) => ({ name: 'Guest ' + (n + 1), isHuman: n === 0 })), logger: silentLogger });
  game.deal(); game.started = true; game.day = 1; game.phase = 'speech'; game.markAnchor('speech'); game.pause({ kind: 'network', message: 'Endpoint unavailable' });
  const entry = { game, mock: true, tokens: { player: 'p', god: 'g' }, ownerProfileId: api.defaultProfileId };
  api.games.set(game.id, entry); let drives = 0;
  api._drive = next => { drives++; next.running = false; next.game.pause({ kind: 'quota', code: '1308', message: 'Quota unavailable after recovery' }); };
  const server = http.createServer((req, res) => { const u = new URL(req.url, 'http://localhost'); api.handle(req, res, u.pathname, u.searchParams); });
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await terminateApi(api, dir); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const request = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}` + route, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json(); if (!res.ok) throw Object.assign(Error(data.error || 'Request failed'), { status: res.status, errorCode: data.code }); return data;
  };
  return { api, entry, game, request, get drives() { return drives; } };
}
test('real HTTP: two same-epoch recovery requests drive once even when the new runtime pauses immediately', async t => {
  const f = await fixture(t), route = `/api/games/${f.game.id}`;
  const before = await f.request('GET', route + '/view?token=p&after=0');
  const results = await Promise.allSettled([1, 2].map(() => f.request('POST', route + '/resume', { token: 'p', expectedEpoch: before.observation.epoch })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(f.drives, 1);
  const failure = results.find(r => r.status === 'rejected'); assert.equal(failure.reason.status, 409); assert.equal(failure.reason.errorCode, 'RESUME_CONTEXT_CHANGED');
  const after = await f.request('GET', route + '/view?token=p&after=0'); assert.notEqual(after.observation.epoch, before.observation.epoch); assert.equal(after.paused.kind, 'quota');
});
test('real HTTP: token checks precede epoch checks; stale or malformed epochs have no journal/drive side effects', async t => {
  const f = await fixture(t), route = `/api/games/${f.game.id}/resume`; let forgets = 0;
  f.api.journal.forget = () => { forgets++; };
  await assert.rejects(f.request('POST', route, { token: 'wrong', expectedEpoch: 'wrong' }), { status: 403 });
  for (const epoch of ['wrong', '', null, 12]) await assert.rejects(f.request('POST', route, { token: 'p', expectedEpoch: epoch }), { status: 409, errorCode: 'RESUME_CONTEXT_CHANGED' });
  assert.equal(f.drives, 0); assert.equal(forgets, 0); assert.equal(f.api.games.get(f.game.id), f.entry);
});
test('real HTTP: shared paused transaction observes the new runtime, preserves ownership/language and reads without repeated recovery', async t => {
  const f = await fixture(t), handle = { gameId: f.game.id, playerToken: 'p', ownerProfileId: f.api.defaultProfileId };
  const result = await Session.preparePaused(f.request, handle, handle.ownerProfileId, () => true);
  assert.equal(result.outcome, 'continued'); assert.equal(result.handle.contentLocale, 'zh-CN'); assert.equal(result.handle.ownerProfileId, handle.ownerProfileId); assert.equal(f.drives, 1);
  const checked = await Session.preparePaused(f.request, result.handle, handle.ownerProfileId, () => true, { checkOnly: true });
  assert.equal(checked.outcome, 'paused'); assert.equal(f.drives, 1); assert.equal(f.api.games.get(f.game.id).game.paused.kind, 'quota');
});
