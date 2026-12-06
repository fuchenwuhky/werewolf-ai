'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const W = require('../../../web/shared/setup-wizard');
const I18N = require('../../../web/i18n');
const Cast = require('../../../web/ai-cast');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
function fixture({ real = false, stale = false, conflict = false } = {}) {
  const w = W.createWizard({ profileId: 'A', locale: 'en-US', ownerNickname: 'Alice' });
  w.set({ boardId: 'custom', board: { roles: { wolf: 1, villager: 3 } }, rules: {}, playerCount: 4,
    mySeat: 'random', nickname: 'Alice', participation: 'play' }).goTo(4);
  if (real) w.setMode('real', { explicit: true });
  const guard = require('../../../web/shared/request-guard').createRequestGuard({ profileId: 'A' });
  const calls = []; let body;
  const state = { profileId: 'A', setup: { mode: 'play' }, cfg: { hasKey: true }, setupReviewedRevision: 7, game: null };
  const scope = { state, setupWiz: w, wizardOf: () => w, getRequestGuard: () => guard, I18N, localStorage: {},
    $: id => ({ checked: !real, value: id === '#my-seat' ? 'random' : 'Alice', querySelectorAll: () => [] }), document: { querySelectorAll: () => [] },
    boardTotal: () => 4, boardLegality: () => ({ valid: true }), persistSeatChoice() {}, setSetupError() {},
    queryDesktopWizardGames: async () => ({}), renderDesktopCreateRecovery: () => calls.push('recovery'),
    openDesktopModelRepair: () => calls.push('settings'), enterGameScreen: () => calls.push('enter'),
    WWSetupWizard: W, AICast: Cast, WWGameDraft: { writeHandle: () => calls.push('persist') },
    api: async (method, url, data) => {
      if (url === '/api/games') {
        calls.push('create'); body = data;
        if (stale) { guard.setCurrent('B'); guard.setCurrent('A'); }
        if (conflict) throw Object.assign(new Error('changed'), { status: 409, response: { errorCode: 'MODEL_CONFIG_CHANGED' } });
        return { gameId: 'original', godToken: 'fixture-god', playerToken: 'fixture-player', ownerProfileId: 'A', mock: !real, contentLocale: 'en-US' };
      }
      assert.equal(url, '/api/games/original/start'); calls.push('start'); return {};
    },
  };
  scope.window = scope; vm.createContext(scope);
  for (const name of ['setupAiRoster', 'captureSetupAiInputs', 'startGame', 'finishDesktopCreation']) vm.runInContext(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(source)[0], scope);
  return { scope, calls, w, body: () => body };
}
test('actual desktop submit sends the reviewed real revision and saves the original handle before start', async () => {
  const f = fixture({ real: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create', 'persist', 'start', 'enter']);
  assert.equal(f.body().expectedModelConfigRevision, 7); assert.equal(f.body().mock, false);
  assert.match(f.body().requestId, /^[0-9a-f-]{36}$/); assert.equal(f.scope.state.game.ownerProfileId, 'A');
});
test('actual desktop late A → B → A completion never starts/adopts the original match', async () => {
  const f = fixture({ stale: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create']); assert.equal(f.scope.state.game, null); assert.equal(f.w.submissionPhase, 'created');
});
test('actual desktop model revision conflict opens repair, keeps inputs and never silently switches to practice', async () => {
  const f = fixture({ real: true, conflict: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create', 'settings']); assert.equal(f.w.modeOf(), 'real');
  assert.equal(f.w.submissionPhase, 'editing'); assert.equal(f.w.data.nickname, 'Alice'); assert.equal(f.scope.state.game, null);
});

test('the actual desktop reload hook never automatically starts a created-but-unstarted match', async () => {
  const implementation = /initSetup\(\)\.then\(async \(\) => \{[\s\S]*?\n}\)\.catch\([\s\S]*?\n}\);/.exec(source)[0];
  for (const started of [false, true]) {
    let resumes = 0; let done;
    const scope = { initSetup: () => { const p = Promise.resolve(); done = p; return p; },
      sessionStorage: { getItem() {}, removeItem() {} }, localStorage: {}, window: { WWGameDraft: { readHandleRaw: () => '{"gameId":"original"}', parseHandle: JSON.parse } },
      api: async () => ({ started, inMemory: true, finished: false }), resumeGame: async () => { resumes++; },
      document: { body: {} }, escapeHtml: String };
    vm.createContext(scope); vm.runInContext(implementation, scope); await done; await new Promise(resolve => setImmediate(resolve));
    assert.equal(resumes, started ? 1 : 0);
  }
});
