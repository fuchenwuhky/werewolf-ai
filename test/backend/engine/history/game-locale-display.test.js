'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const L = require('../../../../web/shared/game-locale');
const I18N = require('../../../../web/i18n');
const { ROLES } = require('../../../../src/engine/rules/roles');
const { EVENT_VISIBILITY } = require('../../../../src/engine/rules/visibility');
const { computeScores } = require('../../../../src/engine/resolution/score');
const { Game } = require('../../../../src/engine/game/game');
const { runGame } = require('../../../../src/engine/phases/flow');
const { makeMockAgentFactory, auditIsolation } = require('../../../../scripts/mock-agent');
const Connection = require('../../../../web/shared/connection-state');
const read = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');
const mobile = read('web/m/m.js');
const impl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(mobile)[0];
const view = { me: { seat: 1 }, players: [{ seat: 1, name: '月下👤' }, { seat: 2, name: 'Raven 🐦' }], roles: ROLES, rules: {} };
const event = (type, data = {}, extra = {}) => ({ type, data, actor: 1, day: 2, phase: 'speech', ...extra });
const en = e => L.event(view, e, 'en-US');
const noHan = text => assert.doesNotMatch(text, /\p{Script=Han}/u);

test('game copy is complete, parameter-identical and attached to the actual i18n dictionaries', () => {
  for (const [key, [zh, english]] of Object.entries(L.COPY)) {
    assert.ok(zh && english); noHan(english);
    assert.deepEqual([...zh.matchAll(/\{\w+\}/g)].map(m => m[0]).sort(), [...english.matchAll(/\{\w+\}/g)].map(m => m[0]).sort(), key);
    assert.equal(I18N.lookup(key, 'en-US'), english);
    assert.equal(I18N.lookup(key, 'zh-CN'), zh);
  }
  assert.throws(() => L.t('en-US', 'not-a-key'), /Missing game translation/);
  assert.equal(L.t('en-US', 'game.day', { n: 3 }), 'Day 3');
});

test('all implemented roles have English ability briefs without changing original metadata', () => {
  const original = JSON.stringify(ROLES);
  assert.deepEqual(Object.keys(L.ROLE_SHORT_EN).sort(), Object.keys(ROLES).sort());
  for (const [id, role] of Object.entries(ROLES)) {
    assert.equal(L.short(id, role, 'zh-CN'), role.short); noHan(L.short(id, role, 'en-US'));
    assert.ok(L.short(id, role, 'en-US').length > 30);
  }
  assert.equal(JSON.stringify(ROLES), original);
  noHan(L.short('unknown', null, 'en-US')); assert.equal(L.short('unknown', null, 'zh-CN'), '');
});

const samples = {
  phase: { code: 'night' }, night_step: { step: 'seer', index: 2, total: 3 },
  system: { code: 'wolf_discussion', params: { round: 2, total: 3 } },
  speech: { text: 'I suspect Seat 2 🐺.', context: 'day' }, wolf_propose: { text: 'Attack Seat 2.', target: 2 },
  deaths: { deaths: [{ seat: 2, cause: 'wolf_kill' }] }, deal: { role: 'seer' }, teammates: { seats: [2] },
  role_reveal: { seat: 2, role: 'wolf' }, sheriff_run: { run: true }, withdraw: {}, sheriff_elected: { seat: 2 }, sheriff_none: {},
  badge_pass: { to: 2 }, direction: { by: 1, startSeat: 2, direction: 'cw' }, vote_cast: { target: 2 },
  vote_reveal: { votes: [{ seat: 1, target: 2, weight: 1.5 }, { seat: 2, target: 0, weight: 1 }], tally: { 0: 1, 2: 2.5 }, curseBonus: { 2: 1 } },
  wolf_kill_vote: { target: 2 }, wolf_kill: { target: 2 }, seer_check: { target: 2, isWolf: true }, witch_info: { killTarget: 2 },
  witch_action: { antidote: true, killTarget: 2, poison: 0 }, night_guard: { target: 2 }, night_dream: { target: 2, consecutive: true },
  wolfbeauty_charm: { target: 2 }, crow_curse: { target: 2, voteBonus: 1 }, admirer_crush: { target: 2 }, idiot_save: { seat: 2 },
  duel: { target: 2 }, explode: { target: 2 }, shoot: { target: 2 },
  gargoyle_check: { target: 2, role: 'seer' }, gravedigger_info: { exiledSeat: 2, isWolf: true },
  game_over: { winner: 'good', reason: '所有狼人已出局，好人阵营获胜！' }, game_paused: { kind: 'quota' },
  ai_status: {}, ai_reasoning: { text: 'Only publicly known evidence.' },
};
for (const [type, data] of Object.entries(samples)) test(`English event presentation: ${type}`, () => {
  const input = event(type, data); const before = JSON.stringify(input);
  const text = en(input); assert.ok(text); noHan(text); assert.equal(JSON.stringify(input), before);
});
test('event inventory accounts explicitly for intentionally invisible noise and unsupported events', () => {
  const invisible = ['vote_progress', 'claim', 'ai_thinking', 'llm_error'];
  assert.deepEqual([...Object.keys(samples), ...invisible].sort(), Object.keys(EVENT_VISIBILITY).sort());
  for (const type of invisible) assert.equal(en(event(type)), null);
  assert.equal(en(event('new-unknown-type')), null);
  assert.equal(L.event(view, event('deal', { role: 'wolf' }), 'zh-CN'), null);
});

test('all semantic system codes translate only structured public parameters', () => {
  for (const code of Object.keys(L.SYSTEM_EN)) {
    noHan(en(event('system', { code, params: { round: 1, total: 2, seat: 1, target: 2, start: 2, role: 'whitewolfking', seats: [1, 2] } })));
  }
  assert.match(en(event('system', { code: 'explode_dead_target', params: { seat: 1, target: 2, role: '白狼王' } })), /White Wolf King/);
  assert.equal(en(event('system', { code: 'speech_order', params: { start: 0 } })), 'No daytime speakers.');
  assert.equal(en(event('system', { code: 'sheriff_candidates', params: { seats: [] } })), 'No candidates. There will be no Sheriff this match.');
  assert.match(en(event('system', { code: 'unmapped' })), /unavailable/);
});

test('legacy system matching is anchored, never translates arbitrary speech and never rewrites events', () => {
  const lines = [
    '狼队讨论：第 1/2 轮（按座位顺序发言）', '1号（你）本轮选择不发话。', '狼队讨论：人类队友追加了一轮发言机会。',
    '警徽被吞掉，本局不再有警长。', '警长竞选被打断，今日直接天黑；警徽保留，明日重新竞选。',
    '⚠️ 1号（白狼王）自爆：原目标 2号 已出局，本次自爆不带人，天黑了。',
    '⚔️ 决斗成功：2号 是狼人，立即出局，天黑了。', '⚔️ 决斗失败：2号 是好人，骑士以死谢罪，白天继续。',
    '⚠️ 1号（骑士）的决斗目标已出局，本次决斗取消。', '🎩 上警名单：1、2 号', '🎩 无人上警，本局没有警长。',
    '警长竞选平票，1、2 号 PK 后重新投票。', '今天从 2号 开始顺时针依次发言。', '全员弃票，今天无人被放逐。',
    '平票！1、2 号进行 PK 发言。', 'PK 后仍未分出胜负，今天无人被放逐。',
  ];
  for (const text of lines) { assert.ok(L.legacySystem(text), text); noHan(en(event('system', {}, { text }))); assert.equal(L.legacySystem('said: ' + text), null); }
  assert.equal(L.sourceText('I suspect 🐺 Seat 2.', 'en-US'), 'I suspect 🐺 Seat 2.');
  assert.equal(L.sourceText('旧发言👤', 'zh-CN'), '旧发言👤');
  assert.match(L.sourceText('旧发言👤', 'en-US'), /Translation needed/);
  assert.equal(L.seatName(1, '月下👤', 'zh-CN'), '1号 月下👤');
  assert.equal(L.seatName(1, '月下👤', 'en-US'), 'Seat 1');
  assert.equal(L.seatName(2, 'Raven 🐦', 'en-US'), 'Seat 2 · Raven 🐦');
});

test('hidden-role rules suppress death causes; no additional secrets are derived from players', () => {
  const e = event('deaths', { deaths: [{ seat: 2, cause: 'poison' }] });
  assert.doesNotMatch(L.event({ ...view, rules: { revealOnDeath: false }, players: [{ seat: 2, role: 'wolf' }] }, e, 'en-US'), /poison|wolf/);
  assert.match(en(e), /poison/); assert.match(en(event('deaths')), /peaceful/);
  assert.match(en(event('seer_check', { target: 2, isWolf: false })), /good/);
  assert.match(en(event('witch_action', {})), /no antidote.*no poison/);
  assert.match(en(event('badge_pass', {})), /discards/);
  assert.match(en(event('shoot', {})), /does not shoot/);
  assert.match(en(event('direction', { by: 1, startSeat: 2, direction: 'ccw' })), /counterclockwise/);
});

test('phase, result, night and task helpers cover old data without changing its fields', () => {
  for (const phase of ['setup', 'night', 'speech', 'sheriff', 'vote', 'finished']) noHan(L.phaseTitle(event('phase', {}, { phase }), 'en-US'));
  assert.equal(L.phaseTitle(event('phase', { code: 'setup', params: { count: 10 } }), 'en-US'), 'Match begins · 10 players');
  for (const winReason of ['所有狼人已出局，好人阵营获胜！', '所有神职出局，狼人屠边成功！', '所有平民出局，狼人屠边成功！', '玩家手动终止对局', '对局未开始即被终止', '对局终止', '其他原因']) noHan(L.reason({ winReason }, 'en-US'));
  assert.match(L.reason({ winReason: '预算', terminationReason: 'call_budget' }, 'en-US'), /budget/);
  assert.match(L.reason({ winReason: '手动', terminationReason: 'manual' }, 'en-US'), /player/);
  assert.equal(L.reason({ winReason: 'Source result.' }, 'en-US'), 'Source result.');
  for (const winner of ['good', 'wolf', 'draw', null]) noHan(L.winner(winner, 'en-US'));
  for (const id of Object.keys(L.NIGHT_EN)) noHan(L.nightStep(id, '原标签', 'en-US'));
  for (const id of Object.keys(L.TASK_EN)) noHan(L.task(id, {}, 'en-US'));
  for (const id of Object.keys(L.TARGET_EN)) for (const label of L.targets(id, {}, 'en-US').filter(Boolean)) noHan(label);
  assert.equal(L.nightStep('x', '原标签', 'zh-CN'), '原标签'); noHan(L.nightStep('x', '', 'en-US'));
  assert.equal(L.task('x', { x: '原任务' }, 'zh-CN'), '原任务'); noHan(L.task('x', {}, 'en-US'));
  assert.deepEqual(L.targets('x', { x: ['原目标'] }, 'zh-CN'), ['原目标']);
});

function mockGame() {
  return new Game({ id: 'display-fixture', board: { wolf: 1, seer: 1, villager: 2 }, players: [1, 2, 3, 4].map(i => ({ name: '玩家' + i })), contentLocale: 'en-US', seed: 4, stepPauseMs: 0,
    agentFactory: makeMockAgentFactory(() => 0.7, { runRate: 0, explodeRate: 0 }),
    logger: { debug() {}, info() {}, warn() {}, error() {}, openGameLog() {} }, rules: { sheriff: false } });
}
test('real complete English Mock game: new events and score fields render without translating source data or weakening isolation', async () => {
  const g = mockGame(); await runGame(g);
  assert.equal(g.finished, true); assert.deepEqual(auditIsolation(g), []);
  assert.ok(g.events.some(e => e.type === 'speech'));
  assert.ok(g._agents.size > 0); assert.ok(g.events.every(e => e.type !== 'ai_status'), 'real Mock decisions must not silently fall back');
  const original = JSON.stringify(g.events);
  const v = { ...view, players: g.players, rules: g.rules };
  for (const e of g.events) {
    const text = L.event(v, e, 'en-US');
    if (text) { noHan(text); assert.doesNotMatch(text, /translation.*unavailable|Translation needed/i, e.type); }
  }
  assert.equal(JSON.stringify(g.events), original);
  const scores = computeScores(g);
  for (const row of scores.rows) {
    assert.equal(row.score, row.detailEntries.reduce((n, e) => n + e.points, 0));
    assert.deepEqual(row.detailEntries.map(e => L.scoreDetail(e, 'zh-CN')), row.details);
    for (const entry of row.detailEntries) { assert.ok(L.SCORE_EN[entry.code]); noHan(L.scoreDetail(entry, 'en-US')); }
  }
  for (const code of Object.keys(L.SCORE_EN)) noHan(L.scoreDetail({ code, points: -5, params: { n: 2 } }, 'en-US'));
  assert.match(L.scoreDetail({ code: 'unknown' }, 'en-US'), /unavailable/);
});

test('actual mobile renderer and action dock cannot disclose authorized private role data before explicit reveal', () => {
  const named = new Map(); const nodes = () => ({ dataset: {}, classList: { add() {}, remove() {} }, setAttribute() {}, innerHTML: '', textContent: '' });
  const scope = { state: { roleRevealed: false, view: { me: { seat: 1, role: 'wolf' } } }, I18N: { getLang: () => 'en', t: key => L.t('en-US', key) },
    $: id => { if (!named.has(id)) named.set(id, nodes()); return named.get(id); }, renderEnglishGameEvent: e => e.type };
  vm.createContext(scope); vm.runInContext(impl('renderEventNode') + impl('updateActionbar'), scope);
  assert.equal(scope.renderEventNode(event('deal', { role: 'wolf' }, { visibleTo: [1] })), null);
  assert.equal(scope.renderEventNode(event('teammates', { seats: [2] }, { visibleTo: [1] })), null);
  scope.updateActionbar({ me: { role: 'wolf' }, pending: { task: 'wolf_kill' } });
  assert.equal(named.get('#m-keys').innerHTML, ''); assert.equal(named.get('#m-dialog').innerHTML, '');
  assert.equal(named.get('#m-pending-hint').textContent, 'Tap or press Enter to reveal your role');
  scope.state.roleRevealed = true; assert.equal(scope.renderEventNode(event('deal', { role: 'wolf' }, { visibleTo: [1] })), 'deal');
});

test('actual small identity card remains neutral, including title and mount arguments, until revealed', () => {
  const calls = []; const box = { dataset: {}, classList: { add() {}, remove() {} }, querySelector: () => ({}), setAttribute(k, v) { this[k] = v; } };
  const scope = { state: { roleRevealed: false }, $: () => box, I18N: { getLocale: () => 'en-US', t: (key, vars) => L.t('en-US', key, vars) },
    roleArtHtml: () => '<neutral-host>', roleInfo: () => ({ name: 'Werewolf' }), mountRoleArt: (_box, id) => calls.push({ id }),
    window: { CardFrame: { SIZES: { phone: 52 }, mount: (_host, options) => calls.push(options) } } };
  vm.createContext(scope); vm.runInContext(impl('renderMyCard'), scope);
  scope.renderMyCard({ me: { role: 'wolf', seat: 1, alive: true } });
  assert.equal(box.title, 'My role card'); assert.equal(box['aria-label'], 'My role card');
  assert.equal(calls[0].revealed, false); assert.equal(calls[0].roleId, undefined); assert.doesNotMatch(box.dataset.sig, /wolf/);
  scope.state.roleRevealed = true; scope.renderMyCard({ me: { role: 'wolf', seat: 1, alive: true } });
  assert.equal(calls[1].id, 'wolf'); assert.match(box.title, /Werewolf/);
});

test('mobile review action delegates only to its mounted reader; lifecycle behavior is covered by review-reader-ui.test', async () => {
  let generates = 0;
  const scope = { document: { getElementById: () => ({ _reviewReader: { generate: async () => { generates++; } } }) } };
  vm.createContext(scope); vm.runInContext(impl('requestReview'), scope); await scope.requestReview(); assert.equal(generates, 1);
  scope.document.getElementById = () => null; await scope.requestReview(); assert.equal(generates, 1);
  assert.match(read('web/m/m.css'), /\.m-review-body\s*\{[^}]*white-space:\s*pre-line/);
});

test('live status language changes without changing the existing clock and Chinese status contract', () => {
  assert.equal(Connection.liveStatus({ text: 'Text' }, true), '✍ 正在发言');
  for (const live of [{}, { status: 'queued' }, { status: 'retrying', attempt: 2 }, { text: 'Text' }]) noHan(Connection.liveStatus(live, true, 'en-US'));
  assert.equal(Connection.liveStatus({ text: 'private' }, false, 'en-US'), 'Deciding');
});

test('same task type with a new pending ID renews the actual action handlers; an unchanged task does not erase input', () => {
  let builds = 0; const named = new Map();
  const scope = { state: { roleRevealed: true }, $: id => { if (!named.has(id)) named.set(id, { dataset: {}, innerHTML: '', classList: {}, textContent: '' }); return named.get(id); },
    I18N: { t: () => '' }, buildActionUI: () => { builds++; }, mountExplodeBtn() {}, mountDuelBtn() {}, updateSeats() {} };
  vm.createContext(scope); vm.runInContext('let actionState = {};\n' + impl('updateActionbar'), scope);
  const v = { pending: { pendingId: 'first', task: 'vote', candidates: [1, 2] } };
  scope.updateActionbar(v); scope.updateActionbar(v); assert.equal(builds, 1);
  scope.updateActionbar({ pending: { ...v.pending, pendingId: 'next' } }); assert.equal(builds, 2);
});

test('actual unified menu has translated danger text, preserves reveal gating and confirms leaving separately', () => {
  for (const active of [true, false]) {
    const nodes = []; const calls = [];
    const el = (tag, cls, text = '') => { const n = { tag, className: cls || '', textContent: text, children: [], events: {},
      setAttribute() {}, append(...children) { this.children.push(...children); }, appendChild(child) { this.append(child); }, addEventListener(type, fn) { this.events[type] = fn; } }; nodes.push(n); return n; };
    const scope = { getAudioUI: () => ({ mount() {} }), state: { game: active ? { gameId: 'fixture' } : null, view: { me: { role: 'wolf' }, players: [{ alive: true }], day: 1, phase: 'night' }, roleRevealed: false },
      I18N: { getLocale: () => 'en-US', t: (key, vars) => I18N.lookup(key, 'en-US')?.replace(/\{(\w+)\}/g, (_, name) => vars?.[name] ?? '') },
      el, ln: (tag, cls, key, vars) => el(tag, cls, typeof vars === 'function' ? vars().text : I18N.lookup(key, 'en-US')), lb: (cls, key) => el('button', cls, I18N.lookup(key, 'en-US')),
      window: { WWContentLocale: require('../../../../web/shared/content-locale'), WWIcons: { mount() {} } }, PHASE_LABEL: {}, roleInfo: () => { throw Error('hidden role must not be read'); },
      closeModalTop: () => calls.push('close'), closeModalDom() {}, openCodex() {}, openMobileSettings() {}, openPlayerCenter() {}, toggleLang() {}, openModal() {},
      showMyCard: () => calls.push('reveal-gated-card'), askTerminate: () => calls.push('confirm-end'), askLeaveGame: () => calls.push('confirm-leave') };
    vm.createContext(scope); vm.runInContext(impl('openSettingsModal'), scope); scope.openSettingsModal();
    for (const n of nodes) { assert.equal(typeof n.textContent, 'string'); noHan(n.textContent); }
    const end = nodes.find(n => n.tag === 'button' && n.className.includes('danger'));
    assert.equal(!!end, active);
    if (end) { assert.equal(end.textContent, I18N.lookup('game.terminate', 'en-US')); end.events.click(); assert.deepEqual(calls.splice(0), ['close', 'confirm-end']); }
    const lobby = nodes.find(n => n.tag === 'button' && n.textContent === 'Back to lobby');
    lobby.events.click(); assert.deepEqual(calls.splice(0), ['close', 'confirm-leave']);
    const card = nodes.find(n => n.tag === 'button' && n.textContent === 'View my role card');
    assert.equal(!!card, active); if (card) { card.events.click(); assert.deepEqual(calls, ['close', 'reveal-gated-card']); }
  }
});

test('actual end confirmation has translated cancel and never terminates on cancellation', () => {
  const nodes = [], calls = []; let modalOptions;
  const el = (tag, cls, text = '') => { const node = { tag, className: cls || '', textContent: text, events: {},
    setAttribute() {}, appendChild() {}, append() {}, addEventListener(type, fn) { this.events[type] = fn; } }; nodes.push(node); return node; };
  const scope = { el, ln: (tag, cls, key) => el(tag, cls, I18N.lookup(key, 'en-US')),
    WWIcons: { mount() {} }, lb: (cls, key) => el('button', cls, I18N.lookup(key, 'en-US')), openModal(_body, options) { modalOptions=options; },
    closeModalTop: () => { calls.push('close'); modalOptions?.onTeardown?.(); }, terminateGame: confirmed => calls.push(confirmed) };
  scope.window=scope;
  vm.createContext(scope); vm.runInContext(impl('makeDecisionPromptM')+'\n'+impl('askTerminate'), scope); scope.askTerminate();
  for (const node of nodes) { assert.equal(typeof node.textContent, 'string'); noHan(node.textContent); }
  nodes.find(n => n.textContent === 'Cancel').events.click(); assert.deepEqual(calls.splice(0), ['close']);
  nodes.find(n => n.textContent === 'End match').events.click(); assert.deepEqual(calls, [], 'a detached confirmation cannot end a cancelled match');
  scope.askTerminate(); nodes.findLast(n => n.textContent === 'End match').events.click(); assert.deepEqual(calls, ['close', true]);
});

test('actual language repaint preserves draft, selection, focus, flags and a still-legal target', () => {
  for (const busy of [false, true]) {
    const old = { value: 'Draft 🐺 text', selectionStart: 2, selectionEnd: 7 }; let next;
    const scope = { state: { submitting: busy, view: { pending: { task: 'speech' } } }, document: { activeElement: old },
      $: selector => selector === '#m-dialog textarea' ? next || old : selector.includes('withdraw') ? null : { dataset: {} }, Event: class {},
      updateActionbar() { next = { value: '', dispatchEvent() {}, focus() { this.focused = true; }, setSelectionRange(a, b) { this.selection = [a, b]; } }; vm.runInContext('actionState = { target: null, candidates: [2], needTarget: true };', scope); },
      setTarget(n) { vm.runInContext(`actionState.target = ${n};`, scope); }, refreshCanvas() {} };
    vm.createContext(scope);
    vm.runInContext('let actionState = { target: 2, candidates: [2], needTarget: true, explode: true, withdraw: true };\n' + impl('relocalizeActionbarM') + '\nfunction currentAction() { return actionState; }', scope);
    scope.relocalizeActionbarM();
    if (busy) { assert.equal(scope.state.gameLanguageRefreshPending, true); assert.equal(next, undefined); }
    else {
      assert.equal(next.value, old.value); assert.deepEqual(next.selection, [2, 7]); assert.equal(next.focused, true);
      assert.equal(scope.currentAction().target, 2); assert.equal(scope.currentAction().explode, true); assert.equal(scope.currentAction().withdraw, true);
    }
  }
});
