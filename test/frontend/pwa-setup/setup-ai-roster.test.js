'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const Cast = require('../../../web/ai-cast'), Wizard = require('../../../web/shared/setup-wizard');
const { ALL } = require('../../../src/ai/agent/persona/names'), { PERSONALITIES, applyPersonalities } = require('../../../src/ai/agent/persona/personalities');
const { ROLES, BOARDS } = require('../../../src/engine/rules/roles');
const { DEFAULT_RULES, RULE_META } = require('../../../src/engine/rules/rules');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const meta = { names: ALL, personas: PERSONALITIES, boards: BOARDS, roles: ROLES, defaultRules: DEFAULT_RULES, ruleMeta: RULE_META };
const impl = name => new RegExp(`function ${name}\\([^\\n]*\\) \\{[^\\n]*}\\r?\\n`).exec(source)?.[0]
  || new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error('Missing actual setup function ' + name); })();
const noHan = value => assert.doesNotMatch(JSON.stringify(value), /\p{Script=Han}/u);

test('roster displays all 217 built-in names in either language without rewriting canonical source or portraits', () => {
  for (const name of ALL) {
    const r = Cast.createSetupRoster(meta, [{ seat: 3, name }]); const original = JSON.stringify(r.snapshot());
    assert.equal(r.display(3, 'name', 'zh-CN').value, name);
    assert.equal(r.display(3, 'name', 'en-US').value, Cast.displayName(name, 'en-US'));
    noHan(r.display(3, 'name', 'en-US'));
    assert.equal(r.player(3, 'en-US').name, Cast.displayName(name, 'en-US'));
    assert.equal(Cast.profileForName(r.player(3, 'en-US').name), Cast.profileForName(name));
    assert.equal(JSON.stringify(r.snapshot()), original);
    const restored = Cast.createSetupRoster(meta, [{ seat: 3, name: Cast.displayName(name, 'en-US') }]);
    assert.equal(restored.display(3, 'name', 'zh-CN').value, name);
  }
});

test('24 persona choices use localized labels but submit the stable ID and keep the original engine personality', () => {
  for (const persona of PERSONALITIES) {
    const r = Cast.createSetupRoster(meta, [{ seat: 2, name: 'Ember', personality: persona.name }]);
    assert.equal(r.display(2, 'personality', 'zh-CN').value, persona.name);
    const label = r.display(2, 'personality', 'en-US').value; noHan(label);
    r.edit(2, 'personality', label, 'en-US'); assert.equal(r.player(2, 'en-US').personality, persona.id);
    const players = [{ ...r.player(2, 'en-US'), isHuman: false }]; applyPersonalities(players);
    assert.equal(players[0].personality, persona.prompt); assert.equal(players[0].personaName, persona.name);
  }
});

test('renaming any built-in Chinese name with a custom English name replaces the built-in instead of hiding a copy behind its translation', () => {
  for (const name of ALL) {
    const r = Cast.createSetupRoster(meta, [{ seat: 2, name }]); r.edit(2, 'name', 'Guest Two', 'en-US');
    assert.equal(r.display(2, 'name', 'en-US').value, 'Guest Two'); assert.equal(r.player(2, 'en-US').name, 'Guest Two');
    assert.equal(r.snapshot()[0].name, 'Guest Two'); assert.equal(r.snapshot()[0].nameEn, '');
    assert.equal(Cast.createSetupRoster(meta, r.snapshot()).player(2, 'en-US').name, 'Guest Two');
    const legacy = Cast.createSetupRoster(meta, [{ seat: 2, name, nameEn: 'Guest Two' }]);
    assert.equal(legacy.player(2, 'en-US').name, 'Guest Two'); assert.equal(legacy.snapshot()[0].name, 'Guest Two');
  }
});

test('custom Chinese source and optional English copies survive language swaps and JSON draft restore, with explicit clearing', () => {
  const saved = [{ seat: 1, name: '私人昵称🌙', personality: '说话前整理证据，不要捏造事实。' }];
  const r = Cast.createSetupRoster(meta, saved); noHan(r.display(1, 'name', 'en-US'));
  assert.equal(r.display(1, 'name', 'en-US').originalKept, true);
  assert.equal(r.player(1, 'en-US').name, saved[0].name); // Source not erased by a missing copy.
  r.edit(1, 'name', 'Moon Reader', 'en-US'); r.edit(1, 'personality', 'Verify evidence before speaking.', 'en-US');
  assert.equal(r.player(1, 'zh-CN').name, saved[0].name); assert.equal(r.player(1, 'zh-CN').personality, saved[0].personality);
  assert.deepEqual(r.player(1, 'en-US'), { name: 'Moon Reader', personality: 'Verify evidence before speaking.' });
  const reload = Cast.createSetupRoster(meta, JSON.parse(JSON.stringify(r.snapshot())));
  assert.deepEqual(reload.snapshot(), r.snapshot()); assert.deepEqual(saved, [{ seat: 1, name: '私人昵称🌙', personality: '说话前整理证据，不要捏造事实。' }]);
  reload.edit(1, 'name', '新的原文', 'zh-CN'); assert.equal(reload.display(1, 'name', 'en-US').value, '');
  reload.clear(1, 'personality'); assert.equal(reload.player(1, 'en-US').personality, '');
});

test('randomize changes every visible name uniquely, clears their copies, keeps all personas and hidden-seat drafts', () => {
  const r = Cast.createSetupRoster(meta, Array.from({ length: 12 }, (_, i) => ({ seat: i + 1, name: ALL[i], personality: 'listener' })), () => 0.5);
  r.edit(1, 'name', '个人原文', 'zh-CN'); r.edit(1, 'name', 'My Guest', 'en-US');
  assert.equal(r.hasCustomNames([1, 2]), true); const before = r.snapshot();
  const visible = Array.from({ length: 11 }, (_, i) => i + 2); r.randomize(visible);
  const after = r.snapshot(); assert.deepEqual(after[0], before[0]);
  assert.equal(new Set(after.slice(1).map(p => p.name)).size, 11);
  after.slice(1).forEach((p, i) => { assert.notEqual(p.name, before[i + 1].name); assert.equal(p.personality, 'listener'); });
  assert.equal(r.hasCustomNames(visible), false);
});

test('untrusted and old roster drafts accept only valid seats and typed text; no HTML is interpreted or shared', () => {
  const r = Cast.createSetupRoster(meta, [{ seat: 0, name: 'bad' }, { seat: 21, name: 'bad' }, { seat: 2, name: '<img onerror=x>', personality: ['bad'], nameEn: '中文' },
    { seat: 2, name: 'duplicate' }, { seat: 3, name: 'Human', isHuman: true }, { seat: 4, name: '4号' }]);
  assert.equal(r.snapshot().length, 2); assert.equal(r.player(2, 'en-US').name, '<img onerror=x>');
  assert.equal(r.player(2, 'en-US').personality, ''); assert.equal(r.player(4, 'en-US').name, 'Guest 4');
  assert.throws(() => r.edit(0, 'name', 'bad', 'en-US'), TypeError); assert.throws(() => r.edit(1, 'secret', 'bad', 'en-US'), TypeError);
  const copy = r.snapshot(); copy[0].name = 'External change'; assert.equal(r.player(2, 'en-US').name, '<img onerror=x>');
});

function desktopFixture({ saved = [], locale = 'zh-CN' } = {}) {
  const f = mobileNotes({ locale }), s = f.scope, ids = new Map(), base = s.el;
  s.el = s.elText = (tag, cls, html = '') => { const node = base(tag, cls, html); node.value = ''; return node; };
  s.document.body = s.el('body');
  s.$ = selector => { const id = selector.slice(1); if (!ids.has(id)) { const node = s.el('div'); node.id = id; ids.set(id, node); } return ids.get(id); };
  s.document.querySelector = selector => selector.startsWith('input[name=mode]') ? null : s.$(selector);
  Object.assign(s.state, { meta, profileId: 'A', setupDraftProfileId: 'A', profiles: [{ id: 'A', nickname: 'Alice' }], setup: { mode: 'play', boardCounts: BOARDS.adv12.roles } });
  s.AICast = Cast; s.WWSetupWizard = Wizard; s.WWLocaleState = require('../../../web/shared/locale-state');
  s.boardTotal = () => Object.values(s.state.setup.boardCounts).reduce((a, b) => a + b, 0);
  s.$('#my-seat').value = 'random';
  s.ln = (tag, cls, key, vars) => s.I18N.bind(s.el(tag, cls), key, vars);
  s.lb = (cls, key, _icon, vars) => s.I18N.bind(s.ln('button', cls, key, vars), key, vars, 'aria-label');
  const wizard = Wizard.createWizard({ profileId: 'A', locale, storage: s.localStorage });
  s.wizardOf = () => wizard;
  Object.assign(s, { renderBoardTemplateSelect() {}, renderBoardEditor() {}, renderRulesEditor() {}, renderSeatsSelect() {}, renderSetupDigest() {},
    setSetupError() {}, boardNameOf: () => 'Board' });
  vm.runInContext('let setupWiz = wizardOf();\n' + ['aiSeats', 'setupAiRoster', 'captureSetupAiInputs', 'renderSetupAiFields', 'renderAiNames', 'renderPersonas', 'randomizeAiNames',
    'applySetupDraft', 'syncWizardFromSetup', 'persistSetupDraft'].map(impl).join('\n'), s);
  s.state.setupAiRoster = Cast.createSetupRoster(meta, saved, () => 0.5);
  return { ...f, ids, wizard, inputs: selector => s.$(selector).querySelectorAll('input'),
    paint() { s.renderAiNames(); s.renderPersonas(); }, change(input, text) { input.value = text; input.handlers.input(); s.persistSetupDraft(); } };
}

test('actual desktop render relocalizes 12 old Chinese names and every persona label/placeholder; no empty accessibility names', () => {
  const f = desktopFixture({ saved: Array.from({ length: 12 }, (_, i) => ({ seat: i + 1, name: ALL[i], personality: PERSONALITIES[i].name })) }); f.paint();
  const before = JSON.stringify(f.state.setupAiRoster.snapshot()); f.setLocale('en-US'); f.paint();
  for (const selector of ['#ai-names', '#ai-personas']) for (const input of f.inputs(selector)) {
    noHan([input.value, input.attrs['aria-label'], input.attrs.placeholder]); assert.ok(input.attrs['aria-label']); assert.ok(input.attrs.placeholder);
  }
  assert.equal(f.scope.$('#persona-list').children.length, 24); noHan(f.scope.$('#persona-list').children.map(n => [n.value, n.textContent]));
  assert.equal(JSON.stringify(f.state.setupAiRoster.snapshot()), before);
});

test('actual desktop edits persist AI source and copies, then restore the selected profile only before any repaint', () => {
  const f = desktopFixture(); f.paint(); const first = f.inputs('#ai-names')[0], person = f.inputs('#ai-personas')[0];
  f.change(first, 'A 私人名字'); f.change(person, 'A 私人风格'); const a = f.wizard.snapshot();
  assert.equal(a.aiRoster[0].name, 'A 私人名字'); assert.equal(a.aiRoster[0].personality, 'A 私人风格');
  f.scope.applySetupDraft({ ...a, aiRoster: [{ seat: 1, name: 'B Guest', personality: 'listener' }] });
  assert.equal(f.inputs('#ai-names')[0].value, 'B Guest'); assert.equal(f.state.setupAiRoster.player(1, 'en-US').personality, 'listener');
  assert.equal(f.state.setupAiRoster.snapshot().some(r => r.name === 'A 私人名字'), false);
  f.scope.applySetupDraft(a); assert.equal(f.inputs('#ai-names')[0].value, 'A 私人名字');
});

test('actual desktop switching a fixed human seat away and back retains the hidden AI name/persona; randomize requires consent for custom names', () => {
  const f = desktopFixture(); f.paint(); f.change(f.inputs('#ai-names')[0], 'Custom Guest'); f.change(f.inputs('#ai-personas')[0], 'A careful reader');
  f.scope.$('#my-seat').value = '1'; f.paint(); assert.equal(f.inputs('#ai-names').some(n => Number(n.dataset.seat) === 1), false);
  f.scope.$('#my-seat').value = 'random'; f.paint(); assert.equal(f.inputs('#ai-names')[0].value, 'Custom Guest');
  const original = JSON.stringify(f.state.setupAiRoster.snapshot()); f.scope.confirm = () => false; f.scope.randomizeAiNames();
  assert.equal(JSON.stringify(f.state.setupAiRoster.snapshot()), original);
  f.scope.confirm = () => true; f.scope.randomizeAiNames(); assert.notEqual(f.inputs('#ai-names')[0].value, 'Custom Guest');
  assert.equal(f.inputs('#ai-personas')[0].value, 'A careful reader');
});

test('actual English custom fields never display Chinese sources and explicit clear removes both source and English copy', () => {
  const f = desktopFixture({ locale: 'en-US', saved: [{ seat: 1, name: '个人昵称', personality: '慢慢推理' }] }); f.paint();
  assert.equal(f.inputs('#ai-names')[0].value, ''); noHan(f.inputs('#ai-names')[0].attrs.placeholder);
  f.change(f.inputs('#ai-names')[0], 'Moon Guest'); f.change(f.inputs('#ai-personas')[0], 'Take time to verify.');
  assert.equal(f.wizard.snapshot().aiRoster[0].name, '个人昵称'); assert.equal(f.wizard.snapshot().aiRoster[0].nameEn, 'Moon Guest');
  f.paint(); const clear = f.scope.$('#ai-personas').querySelectorAll('button')[0]; assert.ok(clear); clear.click();
  assert.equal(f.state.setupAiRoster.player(1, 'zh-CN').personality, ''); assert.equal(f.state.setupAiRoster.player(1, 'en-US').personality, '');
});

test('a persisted unknown creation cannot be edited or randomized by the desktop roster; UUID and frozen payload stay byte-identical', async () => {
  const f = desktopFixture({ locale: 'en-US' }); f.paint();
  f.wizard.set({ boardId: 'custom', board: { roles: { wolf: 1, villager: 3 } }, rules: {},
    players: [1, 2, 3, 4].map(seat => ({ ...f.state.setupAiRoster.player(seat, 'en-US'), isHuman: false })), playerCount: 4 }); f.wizard.goTo(4);
  await f.wizard.commit({ create: async () => { throw Error('reply lost'); } });
  assert.equal(f.wizard.submissionPhase, 'unknown'); const attempt = JSON.stringify(f.wizard.frozen);
  f.paint(); assert.ok(f.inputs('#ai-names').every(n => n.disabled)); assert.equal(f.scope.$('#btn-rand-names').disabled, true);
  f.scope.randomizeAiNames(); f.scope.syncWizardFromSetup(); assert.equal(JSON.stringify(f.wizard.frozen), attempt);
});

test('actual profile A → B → A and browser-draft reload restore names/personas from only that profile, never from old DOM', () => {
  const f = desktopFixture(); f.paint();
  f.change(f.inputs('#ai-names')[0], 'Alice Guest'); f.change(f.inputs('#ai-personas')[0], 'Alice voice');
  Object.assign(f.scope, { WWDraftStore: require('../../../web/shared/draft-store') });
  f.state.profiles.push({ id: 'B', nickname: 'Bob' }, { id: 'C', nickname: 'Carol' });
  vm.runInContext(['newWizard', 'wizardOf', 'loadSetupDraftFor'].map(impl).join('\n'), f.scope);
  f.state.profileId = 'B'; f.scope.loadSetupDraftFor('B');
  assert.notEqual(f.inputs('#ai-names')[0].value, 'Alice Guest'); assert.equal(f.inputs('#ai-personas')[0].value, '');
  f.change(f.inputs('#ai-names')[0], 'Bob Guest'); f.change(f.inputs('#ai-personas')[0], 'Bob voice');
  f.state.profileId = 'A'; f.scope.loadSetupDraftFor('A');
  assert.equal(f.inputs('#ai-names')[0].value, 'Alice Guest'); assert.equal(f.inputs('#ai-personas')[0].value, 'Alice voice');
  f.state.profileId = 'B'; f.scope.loadSetupDraftFor('B');
  assert.equal(f.inputs('#ai-names')[0].value, 'Bob Guest'); assert.equal(f.inputs('#ai-personas')[0].value, 'Bob voice');
  f.state.profileId = 'C'; f.scope.loadSetupDraftFor('C'); assert.equal(f.inputs('#ai-personas')[0].value, '');
  assert.notEqual(f.inputs('#ai-names')[0].value, 'Bob Guest');
  const reload = Wizard.createWizard({ storage: f.scope.localStorage, profileId: 'A' });
  assert.equal(reload.snapshot().aiRoster[0].name, 'Alice Guest'); assert.equal(reload.snapshot().aiRoster[0].personality, 'Alice voice');
});
