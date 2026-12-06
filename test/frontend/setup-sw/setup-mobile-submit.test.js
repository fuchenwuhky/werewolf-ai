'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const W = require('../../../web/shared/setup-wizard');
const I18N = require('../../../web/i18n');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
const implementation = /async function startGame\(\) \{[\s\S]*?\n}\n/.exec(source)[0];

function fixture({ failStart = false, locale = 'zh-CN', names = ['Guest'], lateProfileChange = false, failHandle = false } = {}) {
  const wizard = W.createWizard({ profileId: 'A', ownerNickname: 'Alice', locale });
  wizard.set({ boardId: 'custom', board: { roles: { wolf: 1, villager: 3 } }, playerCount: 4,
    rules: { sheriff: false }, mySeat: 'random', nickname: 'Alice', participation: 'play' }).goTo(3);
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { disabled: false, value: id === '#m-my-seat' ? 'random' : 'Alice', textContent: '',
      setAttribute() {}, removeAttribute() {}, classList: { add() {}, remove() {} } });
    return nodes.get(id);
  };
  const calls = []; let requestBody;
  const guard = require('../../../web/shared/request-guard').createRequestGuard({ profileId: 'A' });
  const state = { profileId: 'A', profiles: [{ id: 'A', nickname: 'Alice' }], boardCounts: { wolf: 1, villager: 3 },
    meta: { roles: { wolf: { team: 'wolf' }, villager: { team: 'good' } }, names }, game: null };
  const scope = {
    state, I18N, AICast: require('../../../web/ai-cast'), mobileSetupWizard: wizard, mobileWizardOf: () => wizard, saveMobileSetupDraft() {}, mobileSetupSourceName: () => 'Alice', localStorage: {},
    getRequestGuard: () => guard, WWSetupWizard: W, localizedSessionError: e => I18N.displayText(e.message),
    $: node, shuffle: list => list, flash: () => calls.push('flash'), queryMobileWizardGames: async () => ({ rows: [] }),
    confirmMobileSetup: async w => { w.goTo(4); w.freeze(); return true; },
    showMobileCreateRecovery: async () => calls.push('unknown'), showScreen: () => calls.push('home'), loadResumeCard: async () => calls.push('resume'),
    persistGameHandle: () => calls.push('persist'), enterGame: () => calls.push('enter'),
    WWGameDraft: { writeSeat() {}, writeHandle() { calls.push('persist'); if (failHandle) throw new Error('full'); } }, WWIcons: { mountNode() {} },
    api: async (method, url, body) => {
      if (method === 'POST' && url === '/api/games') {
        calls.push('create'); requestBody = body;
        if (lateProfileChange) { state.profileId = 'B'; guard.setCurrent('B'); state.profileId = 'A'; guard.setCurrent('A'); }
        return { gameId: 'g', playerToken: 'fixture-player', godToken: 'fixture-god', ownerProfileId: 'A', mock: true, contentLocale: body.contentLocale };
      }
      if (url.endsWith('/start')) { calls.push('start'); if (failStart) throw new Error('offline'); return {}; }
      throw new Error('Unexpected request: ' + method + ' ' + url);
    },
  };
  scope.window = scope; vm.createContext(scope);
  vm.runInContext(/async function finishMobileCreation\([^\n]+\n[\s\S]*?\n}\n/.exec(source)[0], scope);
  for (const name of ['mobileAiSeats', 'mobileAiRoster', 'mobileAiLocked', 'mobileAiSummary', 'renderMobileAiSummary']) {
    vm.runInContext(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[^\\n]*}\\r?\\n|function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n').exec(source)[0], scope);
  }
  vm.runInContext(implementation, scope);
  return { scope, calls, body: () => requestBody, wizard };
}

test('real mobile submit consumes frozen roles/rules/owner and writes the handle before starting', async () => {
  const f = fixture(); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create', 'persist', 'start', 'enter']);
  assert.equal(f.body().profileId, 'A');
  assert.match(f.body().requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.body().board, { wolf: 1, villager: 3 });
  assert.deepEqual(f.body().rules, { sheriff: false });
  assert.equal(f.scope.state.game.ownerProfileId, 'A');
  assert.equal(f.scope.state.game.ownerNickname, 'Alice');
});

test('actual mobile submit uses the edited roster in frozen match language and excludes only the fixed human seat', async () => {
  const f = fixture({ locale: 'en-US', names: require('../../../src/ai/agent/persona/names').ALL });
  f.scope.$('#m-my-seat').value = '4';
  f.wizard.set({ mySeat: '4', aiRoster: [{ seat: 1, name: '私人昵称', nameEn: 'Moon Guest', personality: '原文风格', personalityEn: 'Verify evidence first.' },
    { seat: 2, name: 'Ember', personality: 'listener' }, { seat: 4, name: 'Hidden AI', personality: 'Keep this draft.' }] });
  f.scope.state.meta.personas = require('../../../src/ai/agent/persona/personalities').PERSONALITIES;
  I18N.setLang('zh-CN'); await f.scope.startGame();
  assert.deepEqual(f.body().players[0], { name: 'Moon Guest', personality: 'Verify evidence first.', isHuman: false });
  assert.equal(f.body().players[1].personality, 'listener');
  assert.deepEqual(f.body().players[3], { name: 'Alice', isHuman: true }); assert.equal(f.body().contentLocale, 'en-US');
  assert.deepEqual(f.calls, ['create', 'persist', 'start', 'enter']);
  assert.equal(f.scope.state.setupAiRoster.player(4, 'en-US').name, 'Hidden AI');
});

test('back from actual mobile confirmation keeps the same names and never builds a match', async () => {
  const f = fixture({ names: require('../../../src/ai/agent/persona/names').ALL });
  f.scope.confirmMobileSetup = async () => false; await f.scope.startGame();
  const first = JSON.stringify(f.wizard.data.players); await f.scope.startGame();
  assert.equal(JSON.stringify(f.wizard.data.players), first); assert.deepEqual(f.calls, []);
});

test('a late A → B → A response keeps A’s creation checkpoint but never adopts or starts it', async () => {
  const f = fixture({ lateProfileChange: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create']); assert.equal(f.scope.state.game, null);
  assert.equal(f.wizard.submissionPhase, 'created'); assert.ok(f.wizard.frozen.requestId);
});

test('handle storage failure never starts the created match or discards its checkpoint', async () => {
  const f = fixture({ failHandle: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create', 'persist', 'unknown']); assert.equal(f.scope.state.game, null);
  assert.equal(f.wizard.submissionPhase, 'unknown');
});

test('a failed start preserves the created game and points to continue instead of creating another', async () => {
  const f = fixture({ failStart: true }); await f.scope.startGame();
  assert.deepEqual(f.calls, ['create', 'persist', 'start', 'flash', 'home', 'resume']);
  assert.equal(f.scope.state.game.gameId, 'g');
  assert.equal(f.wizard.submissionPhase, 'created');
});

test('actual mobile new match picks English built-in AI names from the frozen content locale, not a changed UI locale', async () => {
  const names = require('../../../src/ai/agent/persona/names').ALL.slice();
  const f = fixture({ locale: 'en-US', names });
  I18N.setLang('zh-CN'); await f.scope.startGame();
  assert.equal(f.body().contentLocale, 'en-US');
  assert.equal(f.body().players.length, 4); assert.equal(new Set(f.body().players.map(p => p.name)).size, 4);
  for (const p of f.body().players) assert.equal(/\p{Script=Han}/u.test(p.name), false);
  assert.deepEqual(names, require('../../../src/ai/agent/persona/names').ALL);
});

test('real setup page wiring starts one persistent wizard before submission and maps four steps', () => {
  const desktop = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
  assert.match(source, /addEventListener\('click', beginMobileSetup\)/);
  assert.match(source, /storage: localStorage, profileId: state\.profileId/);
  assert.doesNotMatch(implementation, /createWizard\(/, 'submit must reuse the wizard from preparation');
  assert.match(source, /wizard\.goTo\(4\)/);
  assert.match(desktop, /w\.goTo\(n \+ 1\)/);
  assert.match(desktop, /ownerProfileId: wiz\.profileId/);
  assert.match(source, /WWSetupWizard\.restoreBoardRules\(draft, state\.meta\)/);
  assert.match(desktop, /WWSetupWizard\.restoreBoardRules\(d, state\.meta\)/);
});

test('both actual rule editors retain numeric enum types after JSON metadata transport', () => {
  const { DEFAULT_RULES, RULE_META, mergeRules } = require('../../../src/engine/rules/rules');
  const meta = JSON.parse(JSON.stringify({ defaultRules: DEFAULT_RULES, ruleMeta: RULE_META.filter(m => m.key === 'sheriffVoteWeight') }));
  for (const [file, fn] of [['web/m/m.js', 'renderRulesList'], ['web/app.js', 'renderRulesEditor']]) {
    const text = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', '.', file), 'utf8');
    const nodes = [];
    const element = tag => {
      const handlers = new Map();
      const node = { tag, style: {}, children: [], value: '', innerHTML: '', setAttribute() {},
        append(...nodes) { this.children.push(...nodes); },
        appendChild(child) { this.children.push(child); return child; },
        addEventListener: (name, callback) => handlers.set(name, callback), handlers };
      nodes.push(node); return node;
    };
    const rules = JSON.parse(JSON.stringify(DEFAULT_RULES)); const box = element('div');
    const Content = require('../../../web/shared/content-locale');
    const scope = { state: { meta, rules, setup: { rules } }, $: () => box, el: element, elText: element, I18N,
      ln: (tag) => element(tag), window: { WWContentLocale: Content }, saveMobileSetupDraft() {} };
    vm.createContext(scope);
    const implementation = new RegExp('function ' + fn + '\\(\\) \\{[\\s\\S]*?\\n}\\n').exec(text)[0];
    const paths = ['getPath', 'setPath'].map(name => new RegExp('function ' + name + '\\([^\\n]+').exec(text)[0]);
    vm.runInContext(paths.join('\n') + '\n' + implementation, scope);
    scope[fn](); const select = nodes.find(n => n.tag === 'select');
    select.value = '2'; select.handlers.get('change')();
    assert.equal(rules.sheriffVoteWeight, 2, file);
    assert.equal(mergeRules(rules).sheriffVoteWeight, 2, 'server must accept the selected value');
  }
});

test('desktop profile hydration cannot inherit the old seat selector or installation-wide preference', () => {
  const text = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
  const nodes = new Map(); const options = [];
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { value: '', dataset: {}, checked: false, replaceChildren() {}, classList: { toggle() {} } });
    return nodes.get(selector);
  };
  const seat = node('#my-seat'); seat.value = '7'; seat.options = options;
  seat.appendChild = option => { options.push(option); return option; };
  Object.defineProperty(seat, 'innerHTML', { set: () => { options.length = 0; } });
  const state = { profileId: 'B', profiles: [{ id: 'B', nickname: 'Bobby' }], setup: {},
    meta: { boards: { adv12: { roles: { wolf: 1, villager: 7 } } }, roles: { wolf: {}, villager: {} }, defaultRules: {} } };
  const scope = { state, window: { WWSetupWizard: W, AICast: require('../../../web/ai-cast'), WWLocaleState: require('../../../web/shared/locale-state') }, I18N, $: node, el: () => {
    let value = ''; return { get value() { return value; }, set value(next) { value = String(next); } };
  },
    document: { querySelector: () => ({ checked: false }) }, boardTotal: () => 8, tr: () => '',
    renderBoardTemplateSelect() {}, renderBoardEditor() { scope.renderSeatsSelect(); }, renderRulesEditor() {}, renderAiNames() {}, renderPersonas() {}, renderSetupDigest() {}, setSetupError() {} };
  vm.createContext(scope);
  for (const name of ['renderSeatsSelect', 'applySetupDraft']) {
    vm.runInContext(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n').exec(text)[0], scope);
  }
  scope.applySetupDraft({ mode: 'mock', participation: 'play' });
  assert.equal(seat.value, 'random'); assert.equal(state.setup.mySeat, 'random');
  seat.value = '7'; scope.applySetupDraft({ mode: 'mock', participation: 'play', mySeat: '3' });
  assert.equal(seat.value, '3'); assert.equal(state.setup.mySeat, '3');
  assert.equal(node('#my-name').value, 'Bobby');
});

test('a synchronous language repaint during desktop selection cannot write the outgoing form into the new profile', () => {
  const text = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
  const items = new Map(); const storage = { getItem: key => items.get(key), setItem: (key, value) => items.set(key, value), removeItem: key => items.delete(key) };
  const fresh = W.createWizard({ profileId: 'B', storage }); fresh.set({ nickname: 'Bobby', mySeat: '3' }).goTo(3);
  const old = W.createWizard({ profileId: 'A', storage }); old.set({ nickname: 'Alice', mySeat: '7' });
  const state = { profileId: 'A', setupDraftProfileId: 'A', game: {}, setup: { boardId: 'adv12', boardCounts: { wolf: 1, villager: 3 }, rules: {}, mode: 'play' }, profiles: [{ id: 'A' }, { id: 'B' }] };
  const scope = { state, setupWiz: old, localStorage: storage,
    $: id => ({ value: id === '#my-seat' ? '7' : id === '#my-name' ? 'Alice' : '', checked: true, dataset: {} }),
    window: { WWSwitchGuard: { SELF: 'self', decideSwitch: () => ({ action: 'allow' }) },
      WWProfileState: { selectProfile: cfg => { cfg.state.profileId = cfg.profileId; } } },
    hasUnsavedDraft: () => false, getRequestGuard: () => ({ setCurrent() {} }), applyProfilePrefs() {}, currentProfilePrefs: () => ({}), renderHomeProfile() {}, renderTopbarIdentity() {},
    boardNameOf: () => 'Board', boardTotal: () => 4,
    wizardOf: () => { if (scope.setupWiz.profileId !== state.profileId) scope.setupWiz = W.createWizard({ profileId: state.profileId, storage }); return scope.setupWiz; },
    getProfileLocaleController: () => ({ activate: () => { scope.syncWizardFromSetup(); } }),
    loadSetupDraftFor: id => { state.setupDraftProfileId = id; scope.setupWiz = W.createWizard({ profileId: id, storage }); },
    applySetupStep() {},
  };
  vm.createContext(scope);
  for (const name of ['syncWizardFromSetup', 'persistSetupDraft', 'onSelectProfile']) vm.runInContext(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n').exec(text)[0], scope);
  scope.onSelectProfile('B');
  const b = JSON.parse(storage.getItem(W.draftKey('B'))); const a = JSON.parse(storage.getItem(W.draftKey('A')));
  assert.equal(b.nickname, 'Bobby'); assert.equal(b.mySeat, '3'); assert.equal(b.step, 3);
  assert.equal(a.nickname, 'Alice'); assert.equal(a.mySeat, '7');
});

test('the real desktop language handler does not re-render or persist setup before ownership hydration', () => {
  const text = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
  const handlerSource = /document.addEventListener\('ww:languagechange', event => \{[\s\S]*?\n}\);/.exec(text)[0];
  let handler; let renders = 0; let steps = 0;
  const state = { profileId: 'B', setupDraftProfileId: 'A', meta: {}, game: {}, cfg: null };
  const scope = { state, I18N, document: { addEventListener: (_, fn) => { handler = fn; } },
    $: id => id === '#pairing-status' ? null : { dataset: { view: 'wizard', step: '2' }, textContent: '' },
    getProfileLocaleController: () => ({ changed() {} }), ensureCardBacks() {}, refreshGameLanguage() {}, renderProfileStrip() {}, renderAbout() {},
    renderBoardTemplateSelect() {}, renderBoardEditor: () => { renders++; }, renderRulesEditor() {}, renderAiNames() {}, renderPersonas() {}, renderSetupDigest() {}, updateWizardMode() {},
    applySetupStep: () => { steps++; } };
  vm.createContext(scope); vm.runInContext(handlerSource, scope);
  handler({ detail: { locale: 'en-US', source: 'profile' } });
  assert.equal(renders, 0); assert.equal(steps, 0);
  state.setupDraftProfileId = 'B'; handler({ detail: { locale: 'en-US', source: 'user' } });
  assert.equal(renders, 1); assert.equal(steps, 1);
});
