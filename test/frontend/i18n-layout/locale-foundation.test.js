'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ProfileStore } = require('../../../src/profiles/catalog/store');
const { makeDataDir, cleanupAfter } = require('../../helpers/helpers-tmpdir');
const Locale = require('../../../web/shared/locale-state');
const { createPrefsQueue } = require('../../../web/shared/prefs-queue');

function loadI18n(scope = false) {
  const sandbox = { console, navigator: { language: 'zh-CN' } };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const localeFile = path.join(__dirname, '..', '..', '..', 'web', 'shared', 'locale-state.js');
  if (fs.existsSync(localeFile)) vm.runInContext(fs.readFileSync(localeFile, 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'i18n.js'), 'utf8'), sandbox);
  return scope ? sandbox : sandbox.I18N;
}

test('英文昵称为纯展示别名：中文原文不改写，emoji 与英文名原样保留', () => {
  const i18n = loadI18n();
  const p = { id: 'abcdef12-3456', nickname: '月🌙' };
  i18n.setLang('en-US');
  assert.equal(i18n.profileName(p), 'Player ABCDEF');
  assert.equal(p.nickname, '月🌙');
  assert.equal(i18n.profileName({ nickname: 'Moon 🌙' }), 'Moon 🌙');
  assert.equal(i18n.profileName({ nickname: '中文', id: '<bad>' }), 'Player BAD');
  assert.equal(i18n.profileName(null), 'Local player');
  i18n.setLang('zh-CN');
  assert.equal(i18n.profileName(p), '月🌙');
});

test('系统 SVG 与头像徽记的无障碍名称随语言更新，不改字形与 id', () => {
  const scope = loadI18n(true);
  for (const file of ['icons.js', 'avatar-badge.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', file), 'utf8'), scope);
  }
  scope.I18N.setLang('en-US');
  for (const id of scope.WWIcons.ICON_IDS) {
    const label = scope.I18N.t(`icons.${id}`);
    assert.equal(/\p{Script=Han}/u.test(label), false);
    assert.ok(scope.WWIcons.iconMarkup(id).includes(`aria-label="${label}"`));
  }
  for (const id of scope.WWAvatarBadge.AVATAR_IDS) {
    const label = scope.I18N.t(`avatars.${id}`);
    assert.equal(scope.WWAvatarBadge.nameOf(id), label);
    assert.equal(scope.WWAvatarBadge.textLabel(id), label);
    assert.ok(scope.WWAvatarBadge.badgeMarkup(id).includes(`aria-label="${label}"`));
  }
  scope.I18N.setLang('zh-CN');
  assert.equal(scope.WWAvatarBadge.nameOf('scholar'), '学者');
  assert.ok(scope.WWIcons.iconMarkup('settings').includes('aria-label="设置"'));
});

test('表单重排保留翻译标记，英文字段和高级标题不再被强制改回中文', () => {
  const scope = loadI18n(true);
  scope.I18N.setLang('en-US');
  const make = tag => ({ tagName: tag.toUpperCase(), attrs: {}, children: [], textContent: '',
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    appendChild(n) { this.children.push(n); }, append(...nodes) { this.children.push(...nodes); },
  });
  const labels = ['baseurl', 'model', 'key'].map(id => {
    const caption = make('span'); caption.setAttribute('data-i18n', `api.${id}`);
    return { tagName: 'LABEL', id, caption, querySelector: () => caption };
  });
  const container = make('div'); container.children = labels.slice();
  container.querySelector = selector => {
    const label = labels.find(n => selector === `#cfg-${n.id}`);
    return label ? { closest: () => label } : null;
  };
  scope.document = { createElement: make, documentElement: {}, getElementById: () => null,
    querySelectorAll: selector => selector === '[data-i18n]' ? labels.map(l => l.caption) : [] };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'presentation.js'), 'utf8'), scope);
  scope.WWPresentation.modelForm(container, 'cfg');
  assert.deepEqual(labels.map(l => l.caption.textContent), ['Base URL', 'Main model', 'API key']);
  assert.deepEqual(labels.map(l => l.caption.attrs['data-i18n']), ['api.addressShort', 'api.modelShort', 'api.keyShort']);
  const advanced = container.children.find(n => n.tagName === 'DETAILS');
  assert.equal(advanced.children[0].textContent, 'Advanced configuration');
  scope.I18N.setLang('zh-CN');
  assert.deepEqual(labels.map(l => l.caption.textContent), ['接口地址', '主模型', 'API 密钥']);
});

test('语言契约接受旧 en 值，但内部与 HTML 使用 en-US', () => {
  const i18n = loadI18n();
  assert.equal(i18n.setLang('en-US'), true);
  assert.equal(i18n.getLocale(), 'en-US');
  assert.equal(i18n.getLang(), 'en', '旧业务调用仍兼容');
  assert.equal(i18n.setLang('fr-FR'), false);
  assert.equal(i18n.getLocale(), 'en-US');
});

test('手机模型重排返回同一组操作按钮，可移入独立底栏且不再依赖悬浮高度补偿', () => {
  const scope = loadI18n(true), observers = [];
  const make = tag => ({ tagName: tag.toUpperCase(), children: [], textContent: '',
    setAttribute() {}, appendChild(n) { this.children.push(n); }, append(...nodes) { this.children.push(...nodes); } });
  const actions = make('div'); actions.classList = { add() {} };
  const container = make('fieldset'); container.children = [actions];
  container.querySelector = selector => selector === '#ms-save' ? { closest: () => actions } : null;
  scope.document = { createElement: make, documentElement: {}, getElementById: () => null };
  scope.ResizeObserver = class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(element) { this.element = element; }
    disconnect() { this.disconnected = true; }
  };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'presentation.js'), 'utf8'), scope);
  assert.equal(scope.WWPresentation.modelForm(container, 'ms'), actions);
  assert.equal(observers.length, 0, '独立底栏不需要尺寸观察器，也不能遗留观察器');
});

test('英文缺键不回落中文，也不把中文原文保留在已标记 DOM', () => {
  const i18n = loadI18n();
  i18n.DICT['zh-CN']['test.zhOnly'] = '中文兜底';
  i18n.setLang('en');
  assert.equal(i18n.lookup('test.zhOnly', 'en'), null);
  assert.equal(i18n.t('test.zhOnly'), 'Text unavailable');
  const el = { textContent: '原文中文', getAttribute: () => 'test.zhOnly' };
  const doc = { documentElement: {}, querySelectorAll: s => s === '[data-i18n]' ? [el] : [] };
  i18n.applyI18n(doc);
  assert.equal(el.textContent, 'Text unavailable');
  assert.equal(doc.documentElement.lang, 'en-US');
});

test('英文错误按稳定码翻译，不展示厂商中文或任意错误参数', () => {
  const i18n = loadI18n();
  i18n.setLang('en');
  assert.equal(i18n.errorMessage({ errorCode: 'PLAYER_COUNT_MISMATCH', error: '人数不匹配', params: { actual: 3, expected: 12 } }, 400),
    'The player count (3) does not match the board (12).');
  assert.equal(i18n.errorMessage({ error: '服务商中文机密信息', errorCode: 'UNKNOWN_PROVIDER_ERROR' }, 401),
    'Authentication failed. Check your credentials and permissions.');
  assert.equal(i18n.errorMessage({ error: '不可直接显示', errorCode: 'HTTP_400', params: { detail: '中文' } }, 400), 'The request is invalid. Check your input.');
});

test('档案语言白名单持久化、局部外观更新不清语言、revision 仍防冲突', async t => {
  const dir = makeDataDir('locale-profile');
  cleanupAfter(t, dir);
  const store = new ProfileStore({ dataDir: dir });
  const p = await store.create({ nickname: 'English', preferences: { uiLocale: 'en', audioLocale: 'en-US' } });
  assert.equal(p.preferences.uiLocale, 'en-US');
  assert.equal(p.preferences.audioLocale, 'en-US');
  const updated = await store.update(p.id, { expectedRevision: p.revision, preferences: { fontScale: 1.2 } });
  assert.equal(updated.preferences.uiLocale, 'en-US');
  assert.equal(updated.preferences.fontScale, 1.2);
  assert.equal(new ProfileStore({ dataDir: dir }).get(p.id).preferences.audioLocale, 'en-US');
  await assert.rejects(store.update(p.id, { expectedRevision: p.revision, preferences: { uiLocale: 'zh-CN' } }), e => e.code === 409);
});

test('无效语言不覆盖既有偏好，新档默认值明确，未知偏好不进入档案', async t => {
  const dir = makeDataDir('locale-invalid');
  cleanupAfter(t, dir);
  const store = new ProfileStore({ dataDir: dir });
  const p = await store.create({ nickname: 'Default' });
  assert.equal(p.preferences.uiLocale, 'zh-CN');
  assert.equal(p.preferences.audioLocale, 'zh-CN');
  const en = await store.update(p.id, { preferences: { uiLocale: 'en-US', audioLocale: 'en-US' } });
  const out = await store.update(en.id, { preferences: { uiLocale: 'fr-FR', audioLocale: 42, apiKey: 'must-not-persist' } });
  assert.equal(out.preferences.uiLocale, 'en-US');
  assert.equal(out.preferences.audioLocale, 'en-US');
  assert.equal(Object.hasOwn(out.preferences, 'apiKey'), false);
});

function localeController(profiles, legacyLocale = 'en') {
  let selected = profiles[0];
  const applied = [], pending = [], failures = [];
  const controller = Locale.createProfileLocaleController({
    legacyLocale, getProfile: () => selected,
    setLocale: (locale, source) => applied.push({ locale, source }),
    save: (pid, prefs) => new Promise(resolve => pending.push({ pid, prefs, resolve })),
    onFailure: out => failures.push(out),
  });
  return { controller, applied, pending, failures, select: p => { selected = p; } };
}

test('旧档案只继承启动时旧语言，切档与重复加载不会覆盖已有偏好或重复迁移', async () => {
  const a = { id: 'a', preferences: { uiLocale: 'zh-CN', audioLocale: 'zh-CN' } };
  const b = { id: 'b', preferences: { fontScale: 1.2 } };
  const c = localeController([a, b]);
  await c.controller.activate(a);
  assert.equal(c.applied.at(-1).locale, 'zh-CN');
  assert.equal(c.pending.length, 0, '已设置语言的档案不迁移');
  c.select(b);
  const migration = c.controller.activate(b);
  await c.controller.activate(b);
  assert.equal(c.pending.length, 1);
  assert.deepEqual(c.pending[0].prefs, { uiLocale: 'en-US', audioLocale: 'en-US' });
  c.pending[0].resolve({ status: 'saved', profile: { revision: 2, preferences: { ...b.preferences, ...c.pending[0].prefs } } });
  await migration;
  await c.controller.activate(b);
  assert.equal(c.pending.length, 1, '保存成功后不重复初始化');
  c.select(a); await c.controller.activate(a);
  assert.equal(c.applied.at(-1).locale, 'zh-CN');
});

test('A→B→A 后旧失败不回写页面；晚到成功只更新原档案缓存', async () => {
  const a = { id: 'a', revision: 1, preferences: { uiLocale: 'zh-CN', audioLocale: 'zh-CN' } };
  const b = { id: 'b', revision: 1, preferences: { uiLocale: 'en-US', audioLocale: 'en-US' } };
  const c = localeController([a, b]);
  await c.controller.activate(a);
  const first = c.controller.changed('en-US');
  c.select(b); await c.controller.activate(b);
  c.select(a); await c.controller.activate(a);
  const n = c.applied.length;
  c.pending[0].resolve({ status: 'error', error: new Error('offline') });
  await first;
  assert.equal(c.applied.length, n);
  assert.equal(c.failures.length, 0);
  const next = c.controller.changed('en-US');
  c.select(b); await c.controller.activate(b);
  c.pending[1].resolve({ status: 'saved', profile: { revision: 2, preferences: { uiLocale: 'en-US', audioLocale: 'en-US' } } });
  await next;
  assert.equal(a.preferences.uiLocale, 'en-US');
  assert.equal(b.preferences.uiLocale, 'en-US');
});

test('连切语言时过期失败不回滚最新选择，当前冲突才提示并回显服务端值', async () => {
  const a = { id: 'a', revision: 1, preferences: { uiLocale: 'zh-CN', audioLocale: 'zh-CN' } };
  const c = localeController([a]);
  await c.controller.activate(a);
  const old = c.controller.changed('en');
  const fresh = c.controller.changed('zh-CN');
  c.pending[0].resolve({ status: 'error' }); await old;
  assert.equal(c.failures.length, 0);
  c.pending[1].resolve({ status: 'conflict', profile: { revision: 2, preferences: { uiLocale: 'en-US', audioLocale: 'en-US' } } });
  await fresh;
  assert.equal(c.failures.length, 1);
  assert.deepEqual(c.applied.at(-1), { locale: 'en-US', source: 'profile' });
  await c.controller.changed('en-US', 'profile');
  assert.equal(c.pending.length, 2, '回显语言不再次写偏好');
});

test('迁移失败保留启动语言、允许重试；存储缺失、无档案与不支持语言不崩溃', async () => {
  const a = { id: 'a', preferences: {} };
  const c = localeController([a]);
  const job = c.controller.activate(a);
  c.pending[0].resolve({ status: 'error' }); await job;
  assert.equal(c.applied.at(-1).locale, 'en-US');
  const retry = c.controller.activate(a);
  c.pending[1].resolve({ status: 'saved', profile: { preferences: c.pending[1].prefs, revision: 2 } }); await retry;
  c.select(null); await c.controller.activate(null);
  await c.controller.changed('en');
  assert.equal(c.pending.length, 2);
  assert.equal(Locale.normalizeLocale('fr-FR'), null);
  assert.equal(Locale.detectLocale('unsupported', 'en-GB'), 'en-US');
  assert.deepEqual(Locale.normalizePrefs({ fontScale: Infinity }), { ...Locale.DEFAULT_PREFS });
});

test('真实偏好队列：旧档初始化遇并发语言更新时不覆盖，控制器回显服务端并保留本地草稿', async () => {
  const profile = { id: 'old', revision: 1, preferences: { fontScale: 1 } };
  const fresh = { id: 'old', revision: 2, preferences: { fontScale: 1, uiLocale: 'zh-CN', audioLocale: 'zh-CN' } };
  let calls = 0;
  const queue = createPrefsQueue({
    baseOf: () => profile.preferences, revisionOf: () => profile.revision,
    patch: async () => { calls++; const error = new Error('conflict'); error.status = 409; throw error; },
    reload: async () => fresh,
  });
  const applied = [], failures = [];
  const controller = Locale.createProfileLocaleController({
    legacyLocale: 'en-US', getProfile: () => profile,
    setLocale: locale => applied.push(locale), save: (id, patch) => queue.submit(id, patch),
    onFailure: out => failures.push(out),
  });
  const out = await controller.activate(profile);
  assert.equal(calls, 1, '并发窗口已明确设置语言，初始化不得再发一次覆盖请求');
  assert.equal(out.status, 'conflict');
  assert.deepEqual(out.profile, fresh, '实际队列必须返回重读结果，不只是模拟返回');
  assert.equal(applied.at(-1), 'zh-CN');
  assert.equal(profile.preferences.uiLocale, 'zh-CN');
  assert.equal(profile.revision, 2);
  assert.equal(failures.length, 1);
  assert.deepEqual(queue.pendingOf('old'), { uiLocale: 'en-US', audioLocale: 'en-US' });
});

test('词典门禁拒绝缺键、英文汉字、参数漂移与引用不存在的键', () => {
  const { validateI18n } = require('../../../scripts/check-i18n');
  assert.deepEqual(validateI18n(), []);
  const valid = { 'zh-CN': { greet: '你好 {name}' }, 'en-US': { greet: 'Hello {name}' } };
  const mutations = [
    d => { delete d['en-US'].greet; },
    d => { d['en-US'].greet = 'Hello 中文 {name}'; },
    d => { d['en-US'].greet = 'Hello {other}'; },
    d => { d['zh-CN'].greet = ''; },
  ];
  for (const mutate of mutations) {
    const copy = JSON.parse(JSON.stringify(valid)); mutate(copy);
    assert.ok(validateI18n(copy, []).length > 0);
  }
  assert.ok(validateI18n(valid, [{ name: 'example.html', text: '<button data-i18n="missing">中文</button>' }]).length > 0);
  assert.ok(validateI18n(valid, [{ name: 'example.js', text: 'I18N.t("missing")' }]).length > 0);
});

test('词典门禁覆盖手机 ln/lb 字面量，避免确认框出现 Text unavailable', () => {
  const { validateI18n } = require('../../../scripts/check-i18n');
  const valid = { 'zh-CN': { greet: '你好' }, 'en-US': { greet: 'Hello' } };
  for (const text of ["lb('btn', 'missing')", "ln('h3', null, 'missing')", "ln('p', 'hint', 'missing', vars)", "I18N.bind(node, 'missing')", "I18N.bind($('#player-page-back'), 'missing')"]) {
    assert.ok(validateI18n(valid, [{ name: 'web/m/m.js', text }]).some(e => e.includes('missing literal key missing')));
  }
  assert.deepEqual(validateI18n(valid, [{ name: 'web/m/m.js', text: "lb('btn', 'greet'); ln('p', null, 'greet'); ln('p', 'hint', 'greet')" }]), []);
  assert.deepEqual(validateI18n(valid, [{ name: 'example.js', text: "I18N.bind(node, 'greet'); I18N.bind($('#id'), 'greet'); I18N.bind(el('p', 'hint'), dynamicKey); I18N.bind(node, 'dynamic.' + suffix)" }]), []);
});
