'use strict';
// Inert under node --test discovery. Only the dedicated child-process test starts this worker.
async function boot() {
  const http = require('node:http'), path = require('node:path');
  const { makeApiIn } = require('./helpers-tmpdir'), { Game } = require('../../src/engine/game/game');
  const { createRequestHandler } = require('../../src/platform/request/handler');
  const dataDir = process.argv[3], mode = process.argv[4];
  if (!path.basename(dataDir).startsWith('ww-review-process-')) throw Error('QA_DATA_SCOPE');
  const { api } = makeApiIn(dataDir); await api._profileMigrationReady; api.keyBindingValid = () => true;
  let calls = 0;
  require('../../src/ai/gateway/llm/llm').chatCompletion = () => { calls++; return mode === 'complete-recovery' ? Promise.resolve({ content: 'A completed durable result from the first process.' }) : new Promise(() => {}); };
  if (mode === 'dispatch' || mode === 'complete-recovery') {
    const game = new Game({ id: 'process-review', contentLocale: 'en-US', board: { wolf: 1, villager: 3 },
      players: [{ name: 'QA Player', isHuman: true }, { name: 'Two' }, { name: 'Three' }, { name: 'Four' }] });
    game.players.forEach((p, i) => { p.role = i === 1 ? 'wolf' : 'villager'; p.alive = i !== 1; });
    Object.assign(game, { started: true, finished: true, winner: 'good', day: 2, phase: 'over', events: [] });
    api.games.set(game.id, { game, mock: false, ownerProfileId: api.defaultProfileId, tokens: { player: 'qa-token', god: 'qa-god' } });
    if (mode === 'complete-recovery') {
      const save = api.saveGame.bind(api); api.saveGame = (entry, options) => entry.review?.status === 'done' ? Promise.resolve(false) : save(entry, options);
    }
  }
  const handler = createRequestHandler({ api, logger: { error() {} }, serveWeb() {} });
  const server = http.createServer((req, res) => {
    if (req.url === '/qa/status') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ calls, live: api.games.size })); }
    return handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.send({ port: server.address().port, owner: api.defaultProfileId });
}
if (process.send && process.argv[2] === '--review-qa-child') boot().catch(error => { process.send({ error: error.message }); process.exitCode = 1; });
module.exports = { boot };
