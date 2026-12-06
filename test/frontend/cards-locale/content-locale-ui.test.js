'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Content = require('../../../web/shared/content-locale');
const { ROLES, BOARDS } = require('../../../src/engine/rules/roles');
const { RULE_META, DEFAULT_RULES } = require('../../../src/engine/rules/rules');
const { validateContentLocale } = require('../../../scripts/check-i18n');
const source = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8');
const mobile = source('web/m/m.js');
const implementation = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(mobile)[0];

class Element {
  constructor(tag) { this.tagName = tag; this.attrs = {}; this.children = []; this.value = ''; this.dataset = {}; this.events = {}; this.hidden = false; this.readOnly = false; this.disabled = false; this._text = ''; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = nodes; this._text = ''; }
  set innerHTML(value) { assert.equal(value, '', 'variable content must not enter innerHTML'); this.children = []; this._text = ''; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); this.children = []; }
  get options() { return this.children.filter(n => n.tagName === 'option'); }
  addEventListener(type, fn) { this.events[type] = fn; }
  classList = { add() {}, remove() {} };
}
function sandbox() {
  const nodes = []; const named = new Map();
  const element = (tag, cls, text) => { const node = new Element(tag); node.className = cls || ''; if (text != null) node.textContent = text; nodes.push(node); return node; };
  const document = { readyState: 'loading', addEventListener() {}, getElementById: () => null,
    querySelectorAll(selector) { const attr = /^\[([^\]]+)\]$/.exec(selector)?.[1]; return nodes.filter(n => attr && n.getAttribute(attr) !== null); } };
  const scope = { Intl, document, navigator: { language: 'zh-CN' }, console, el: element, elText: element,
    $: id => { if (!named.has(id)) named.set(id, element('div')); return named.get(id); },
    state: { meta: JSON.parse(JSON.stringify({ roles: ROLES, boards: BOARDS, ruleMeta: RULE_META, defaultRules: DEFAULT_RULES })),
      rules: JSON.parse(JSON.stringify(DEFAULT_RULES)), boardCounts: { wolf: 1, villager: 3 }, profiles: [{ id: 'A12345', nickname: '月下玩家' }], profileId: 'A12345' },
    savedSeatChoice: () => 'random', saveMobileSetupDraft() {}, PHASE_LABEL: require('../../../web/shared/phase-label').PHASE_LABEL,
  };
  scope.window = scope; vm.createContext(scope);
  for (const file of ['web/shared/locale-state.js', 'web/i18n.js', 'web/shared/content-locale.js']) vm.runInContext(source(file), scope);
  scope.ln = (tag, cls, key, vars) => scope.I18N.bind(element(tag, cls), key, vars);
  scope.lb = (cls, key, icon, vars) => scope.ln('button', cls, key, vars);
  for (const name of ['getPath', 'setPath']) vm.runInContext(new RegExp('function ' + name + '\\([^\\n]+').exec(mobile)[0], scope);
  return { scope, nodes, named };
}

test('all implemented roles, boards, rule metadata/options and phases have genuine English content', () => {
  assert.deepEqual(validateContentLocale(), []);
  const bad = { ...Content, ROLES_EN: { ...Content.ROLES_EN, seer: '预言家' } };
  assert.ok(validateContentLocale(bad).includes('content en-US: invalid role.seer'));
  assert.ok(validateContentLocale({ ...Content, RULES_EN: { ...Content.RULES_EN, witchSelfSave: [] } }).length >= 6);
  for (const b of Object.values(BOARDS)) {
    assert.equal(Content.board(b.id, b, 'zh-CN').desc, b.desc);
    assert.doesNotMatch(Content.board(b.id, b, 'en-US').name, /\p{Script=Han}/u);
    const text = Content.composition(b.roles, ROLES, 'en-US');
    for (const [id, n] of Object.entries(b.roles)) assert.ok(text.includes(`${Content.ROLES_EN[id]} × ${n}`));
  }
});

test('translation preserves rule keys, enum types, defaults and evidence data without mutating engine metadata', () => {
  const before = JSON.stringify({ ROLES, BOARDS, RULE_META });
  for (const m of RULE_META) {
    const copy = Content.rule(m, 'en-US');
    assert.equal(copy.key, m.key); assert.equal(copy.path, m.path); assert.equal(copy.default, m.default);
    assert.deepEqual(copy.options?.map(o => o.value), m.options?.map(o => o.value));
    assert.doesNotMatch(copy.label + copy.desc + JSON.stringify(copy.options || []), /\p{Script=Han}/u);
    assert.equal(Content.rule(m, 'zh-CN'), m);
  }
  assert.equal(JSON.stringify({ ROLES, BOARDS, RULE_META }), before);
  assert.match(Content.board('guard12', BOARDS.guard12, 'en-US').desc, /project variant/i);
  assert.match(Content.board('quick10', BOARDS.quick10, 'en-US').desc, /not yet verified/i);
});

test('unknown IDs never leak untranslated content; dates use the UI locale and reject invalid timestamps', () => {
  assert.doesNotMatch(Content.roleName('未核', { name: '未核' }, 'en-US'), /\p{Script=Han}/u);
  assert.doesNotMatch(JSON.stringify(Content.board('未知', { name: '未知', desc: '描述' }, 'en-US')), /\p{Script=Han}/u);
  assert.doesNotMatch(JSON.stringify(Content.rule({ key: '未知', label: '中文', options: [{ value: '未知', label: '中文' }] }, 'en-US')), /"label":"[^"\n]*\p{Script=Han}/u);
  assert.doesNotMatch(Content.phase('未知', {}, 'en-US'), /\p{Script=Han}/u);
  assert.equal(Content.phase('night', { night: '夜晚' }, 'zh-CN'), '夜晚');
  assert.equal(Content.date('invalid', 'en-US'), ''); assert.equal(Content.date(null, 'zh-CN'), '');
  assert.match(Content.date('2026-10-01T12:30:00Z', 'en-US'), /Oct/);
  assert.equal(Content.boardCaption('12-player White Wolf King & Guard'), 'White Wolf King & Guard');
  assert.equal(Content.boardCaption('12人进阶场 · 守卫局（默认）'), '进阶场 · 守卫局（默认）');
});

test('actual mobile rule/seat controls change languages in place while retaining selected values and handlers', () => {
  const { scope, nodes } = sandbox();
  vm.runInContext(implementation('renderRulesList') + implementation('renderSeatSelect'), scope);
  scope.renderRulesList(); scope.renderSeatSelect();
  const selects = nodes.filter(n => n.tagName === 'select'); const original = selects[0];
  original.value = 'single'; original.events.change();
  const seat = scope.$('#m-my-seat'); seat.value = '3';
  scope.I18N.setLang('en-US');
  for (const node of nodes) assert.doesNotMatch(node.textContent + (node.getAttribute('aria-label') || ''), /\p{Script=Han}/u);
  assert.equal(selects[0], original); assert.equal(original.value, 'single'); assert.equal(scope.state.rules.badgeSwallow, 'single'); assert.equal(seat.value, '3');
  assert.equal(seat.options[0].textContent, '🎲 Random seat');
  scope.I18N.setLang('zh-CN'); assert.match(scope.$('#m-rules-list').textContent, /女巫自救/);
  assert.equal(original.value, 'single'); assert.equal(seat.value, '3');
  assert.equal(seat.options[0].textContent, '🎲 随机（推荐）');
});

test('English setup locks the source Chinese nickname without saving a fallback as the player name', () => {
  const { scope } = sandbox();
  vm.runInContext('let mobileSetupNameDraft = I18N.createProfileTextDraft(state.profiles[0]);\n' + implementation('syncMobileSetupName') + implementation('mobileSetupSourceName'), scope);
  scope.I18N.setLang('en-US'); scope.syncMobileSetupName();
  assert.equal(scope.$('#m-my-name').readOnly, true); assert.equal(scope.$('#m-my-name').value, 'Player A12345');
  assert.equal(scope.mobileSetupSourceName(), '月下玩家'); assert.equal(scope.$('#m-name-language-hint').hidden, false);
  scope.I18N.setLang('zh-CN'); scope.syncMobileSetupName(); assert.equal(scope.$('#m-my-name').value, '月下玩家');
  assert.equal(scope.$('#m-my-name').readOnly, false); assert.equal(scope.$('#m-name-language-hint').hidden, true);
});

test('actual resume summaries render phases/mode/date in English without disclosing raw Chinese owners', () => {
  const { scope } = sandbox(); vm.runInContext(implementation('resumeMetaText') + implementation('bindResumeMeta'), scope);
  const handle = { mock: true, savedAt: '2026-10-01T12:30:00Z', ownerProfileId: 'A12345', ownerNickname: '月下玩家' };
  scope.bindResumeMeta(handle, { day: 2, phase: 'sheriff', players: [{}, {}, {}, {}], inMemory: false });
  const node = scope.$('#m-resume-meta'); assert.match(node.textContent, /月下玩家/);
  scope.I18N.setLang('en-US'); assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
  assert.match(node.textContent, /Player A12345.*4-player match.*Practice.*Day 2.*Sheriff election.*Saved/);
  assert.equal(handle.ownerNickname, '月下玩家');
});

test('foreign owner confirmation cancels on dismiss and resolves once before sheet teardown on Continue', async () => {
  for (const closeBy of ['dismiss', 'keep', 'switchCancelled', 'switch']) {
    const { scope, nodes } = sandbox(); let sheet; let closes = 0;
    scope.state.profiles.push({ id: 'B67890', nickname: '原局玩家' });
    scope.closeSheet = () => { closes++; sheet.onTeardown(); };
    scope.openSheet = (_title, _body, _foot, options) => { sheet = options; };
    scope.onSelectProfile = pid => { if (closeBy !== 'switchCancelled') scope.state.profileId = pid; };
    vm.runInContext(implementation('confirmForeignOwnerM'), scope); scope.I18N.setLang('en-US');
    const promise = scope.confirmForeignOwnerM({ ownerProfileId: 'B67890', ownerNickname: '原局玩家' });
    for (const n of nodes) assert.doesNotMatch(n.textContent, /\p{Script=Han}/u);
    const buttons = nodes.filter(n => n.tagName === 'button');
    if (closeBy === 'dismiss') sheet.onTeardown();
    else if (closeBy === 'keep') buttons[1].events.click();
    else { buttons[0].events.click(); if (closeBy === 'switchCancelled') { assert.equal(closes, 0); sheet.onTeardown(); } }
    assert.equal(await promise, closeBy === 'keep' || closeBy === 'switch');
  }
});

test('actual match-page requests reject late profile results and preserve the page return origin on refresh', async () => {
  const { scope } = sandbox(); const requests = []; const rendered = [];
  const games = scope.$('#m-games'); let hidden = true;
  games.classList = { contains: () => hidden };
  for (const id of ['m-boards', 'm-player', 'm-codex', 'm-rules', 'm-game']) scope.$('#' + id).classList = { contains: () => id !== 'm-player' };
  scope.showScreen = id => { hidden = id !== 'm-games'; };
  scope.trackOverlay = () => {};
  scope.closeMyGamesDom = () => {};
  scope.loadMyGamesRows = () => new Promise(resolve => requests.push(resolve));
  scope.buildMyGamesRows = (rows, box) => { rendered.push(rows); box.append(scope.elText('p', null, rows.join(','))); };
  vm.runInContext('let myGamesRequestId = 0;\n' + implementation('openMyGamesPage'), scope);
  const old = scope.openMyGamesPage(); assert.equal(scope.state.gamesFrom, 'm-player');
  scope.state.profileId = 'B67890'; const current = scope.openMyGamesPage(); assert.equal(scope.state.gamesFrom, 'm-player');
  requests[1](['B-game']); await current;
  requests[0](['A-game']); await old;
  assert.equal(JSON.stringify(rendered), JSON.stringify([['B-game']]));
  assert.equal(scope.$('#m-games-list').textContent, 'B-game');
});
