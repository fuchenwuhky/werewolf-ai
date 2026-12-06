'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ProfileState = require('../../../../web/shared/profile-state');
const src = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');

class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.style = {}; this.dataset = {}; this.events = {}; this.value = ''; this.hidden = false; this._text = ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set innerHTML(v) { this._html = v; this.children = []; }
  get innerHTML() { return this._html || ''; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); return node; }
  addEventListener(type, fn) { (this.events[type] ||= []).push(fn); }
  async fire(type) { for (const fn of this.events[type] || []) await fn({ target: this }); }
  focus() { this.focused = true; }
  classList = { toggle() {} };
}

function sandbox() {
  const nodes = [], events = new Map();
  const document = { readyState: 'loading', documentElement: {}, getElementById: () => null,
    addEventListener(type, fn) { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(fn); },
    removeEventListener(type, fn) { events.get(type)?.delete(fn); },
    dispatchEvent(event) { for (const fn of [...(events.get(event.type) || [])]) fn(event); },
    createElement(tag) { const node = new Element(tag); nodes.push(node); return node; },
    querySelectorAll(selector) { const attr = /^\[([^\]]+)\]$/.exec(selector)?.[1]; return attr ? nodes.filter(n => n.getAttribute(attr) !== null) : []; },
  };
  const scope = { console, document, navigator: { language: 'zh-CN' }, CustomEvent: class { constructor(type, cfg) { this.type = type; this.detail = cfg.detail; } } };
  scope.window = scope;
  vm.createContext(scope);
  for (const file of ['web/shared/locale-state.js', 'web/i18n.js', 'web/shared/avatar-image.js', 'web/shared/avatar-badge.js', 'web/shared/stats-bucket.js', 'web/shared/switch-guard.js', 'web/shared/export-status.js']) vm.runInContext(src(file), scope);
  return { scope, nodes, events };
}

test('动态绑定双向换语言保留节点、参数、只读属性；插值只写 textContent', () => {
  const { scope, nodes } = sandbox();
  const name = scope.document.createElement('span'), label = scope.document.createElement('button');
  const p = { id: 'abcdef12', nickname: '月🌙' };
  scope.I18N.bind(name, 'profile.name', () => ({ name: scope.I18N.profileName(p) }));
  scope.I18N.bind(label, 'profile.exportHint', () => ({ name: scope.I18N.profileName(p) }), 'title');
  scope.I18N.setLang('en-US');
  assert.equal(name.textContent, 'Player ABCDEF');
  assert.equal(label.getAttribute('title'), 'Export “Player ABCDEF” with records and notes');
  scope.I18N.bind(name, 'profile.text', { text: '<img src=x onerror=alert(1)>' });
  assert.equal(name.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(name.innerHTML, '');
  scope.I18N.setLang('zh-CN');
  assert.equal(label.getAttribute('title'), '导出「月🌙」为档案包（含战绩/笔记）');
  assert.equal(nodes[0], name, '切语言不能换节点，事件和焦点必须保留');
  assert.throws(() => scope.I18N.bind(name, 'profile.text', null, 'href'), /Unsupported/);
});

test('清空已绑定的错误后，换语言不会复活旧报错', () => {
  const { scope } = sandbox();
  const line = scope.document.createElement('p');
  scope.I18N.bind(line, 'profile.nameRequired');
  assert.ok(line.textContent);
  scope.I18N.clear(line);
  scope.I18N.setLang('en-US');
  assert.equal(line.textContent, '');
  assert.equal(line.getAttribute('data-i18n'), null);
});

test('真实手机弹层：中文打开后切英文，关闭按钮的无障碍标签随语言更新且保留图标接线', () => {
  const { scope, nodes } = sandbox();
  const root = scope.document.createElement('div');
  const create = (tag, cls, text) => { const n = scope.document.createElement(tag); n.className = cls; if (text != null) n.innerHTML = text; return n; };
  scope.document.createTextNode = text => { const n = new Element('span'); n.textContent = text; return n; };
  Object.assign(scope, { $: () => root, el: create, ico: () => '<svg></svg>',
    WWIcons: { plainLabel: value => value }, sheetViewportCleanup: null, sheetTeardown: null,
    runSheetTeardown() {}, forgetOverlayDirty() {}, trackOverlay() {}, sheetDismiss() {}, closeSheetDom() {},
  });
  vm.runInContext(/function openSheet\(title, bodyEl, footEl, opts\) \{[\s\S]*?\n}\n/.exec(src('web/m/m.js'))[0], scope);
  scope.openSheet('资料', null, null);
  const close = nodes.find(n => n.getAttribute('data-ww-icon') === 'close');
  assert.ok(close, '换语言重新挂载 SVG 时必须能找到关闭按钮');
  assert.equal(close.getAttribute('aria-label'), '关闭');
  scope.I18N.setLang('en-US');
  assert.equal(close.getAttribute('aria-label'), 'Close');
  scope.I18N.setLang('zh-CN');
  assert.equal(close.getAttribute('aria-label'), '关闭');
});

test('手机大字号覆盖主屏外的资料/裁切弹层，不仅覆盖 #m-app', () => {
  const css = src('web/shared/nocturne-mobile.css');
  assert.match(css, /html\[data-pref-font="lg"\] :is\(#m-app, #m-sheet, #m-modal, #m-flip\) \{ --ng-control-font: 18px;/);
  assert.match(css, /:is\(#m-sheet, #m-modal, #m-flip\) :is\([^\n]+textarea[^\n]+\{ font-size: var\(--ng-control-font\);/);
});

test('中文姓名和简介的编辑草稿与显示回退严格分开，切回中文可恢复原文', () => {
  const { scope } = sandbox();
  const p = { id: 'abcdef12', nickname: '月🌙', bio: '原始简介' };
  const draft = scope.I18N.createProfileTextDraft(p);
  scope.I18N.setLang('en-US');
  assert.equal(draft.view('nickname').value, 'Player ABCDEF');
  assert.equal(draft.view('bio').locked, true);
  assert.equal(draft.set('nickname', 'Player ABCDEF'), false, '不能将显示回退写入原文');
  assert.equal(draft.snapshot().nickname, '月🌙');
  assert.equal(scope.I18N.profileBio(p), 'No English bio yet. The original is preserved.');
  scope.I18N.setLang('zh-CN');
  assert.equal(draft.view('nickname').value, '月🌙');
  draft.set('bio', '编辑草稿');
  scope.I18N.setLang('en-US');
  assert.equal(draft.snapshot().bio, '编辑草稿');
  assert.equal(p.bio, '原始简介');
  assert.equal(scope.I18N.displayText('Original 🌙'), 'Original 🌙');
});

test('头像类型、大小、解码、编码及 HTTP 错误随当前语言显示，不回显任意中文错误', async () => {
  const { scope } = sandbox();
  const Image = scope.WWAvatarImage;
  scope.I18N.setLang('en-US');
  const failures = [Image.classifyFile({ type: '中文类型', size: 1 }), Image.classifyFile({ type: 'image/png', size: 0 }),
    Image.classifyFile({ type: 'image/png', size: 11 * 1048576 }), Image.classifyDimensions({ width: 9000, height: 512 }),
    await Image.decodeSource({}), Image.checkEncodedSize(0), Image.checkEncodedSize(3 * 1048576)];
  for (const failure of failures) { assert.equal(failure.ok, false); assert.equal(/\p{Script=Han}/u.test(failure.message), false); }
  await assert.rejects(Image.putAvatar(async () => ({ ok: false, status: 409, json: async () => ({ error: '服务端原文', errorCode: 'CONFLICT' }) }), { profileId: 'p' }), error => error.status === 409 && !/\p{Script=Han}/u.test(error.message));
  scope.I18N.setLang('zh-CN');
  assert.ok(/请选择/.test(Image.checkEncodedSize(3 * 1048576).message), '文案不能冻结在模块加载时的语言');
});

test('统计和归档守卫显示英文，但胜率分母、桶优先级和阻止规则不变', () => {
  const { scope } = sandbox();
  scope.I18N.setLang('en-US');
  const text = scope.WWStatsBucket.formatAggregate({ real: 3, wins: 1, losses: 1, draws: 1, total: 7, byBucket: { mock: 2, spectate: 1, terminated: 1 } });
  assert.ok(text.includes('denominator 2'));
  assert.ok(text.includes('win rate 50%'));
  assert.ok(text.includes('1 drawn/unjudged'));
  assert.equal(/\p{Script=Han}/u.test(text), false);
  assert.equal(scope.WWStatsBucket.rateText(null, 0), 'No data');
  const guard = scope.WWSwitchGuard;
  assert.equal(guard.decideSwitch({ dirty: true, source: guard.OTHER_WINDOW }).action, 'defer');
  assert.equal(/\p{Script=Han}/u.test(guard.archiveBlockReason({ unfinished: 1, usableCount: 3 })), false);
  assert.equal(guard.archiveBlockReason({ unfinished: 0, usableCount: 3 }), null);
});

test('英文导入预览与三臂导出状态无中文残留；不能把浏览器下载改报保存，路径和包原文不变', () => {
  const { scope } = sandbox();
  scope.I18N.setLang('en-US');
  const S = scope.WWTransferStatus;
  const saved = { status: 'saved', path: 'D:/玩家/备份.json' };
  for (const result of [saved, { status: 'cancelled' }, { status: 'started' }, { status: 'failed', error: '磁盘失败' }, { status: 'saved' }]) {
    assert.equal(/\p{Script=Han}/u.test(S.formatOutcome(result)), false);
  }
  assert.equal(saved.path, 'D:/玩家/备份.json');
  assert.match(S.formatOutcome({ status: 'started' }), /cannot confirm/);
  assert.equal(S.normalizeResult({ status: 'saved' }).status, 'failed');
  const pv = { nickname: '月🌙', games: 2, notes: 1 };
  const text = S.describePreview(pv, S.MAX_EXPORT_BYTES + 1);
  assert.equal(/\p{Script=Han}/u.test(text), false);
  assert.match(text, /Finished matches: 2/);
  assert.match(text, /exceeds the 20.00 MB limit/);
  assert.equal(pv.nickname, '月🌙');
  assert.equal(S.humanBytes(-1), 'Unknown size');
  scope.I18N.setLang('zh-CN');
  assert.match(S.describePreview(pv, 1), /档案：月🌙/);
});

function mobileEditor(p, client = 'mobile') {
  const { scope, nodes, events } = sandbox();
  scope.I18N.setLang('en-US');
  const create = (tag, cls, text) => { const n = scope.document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  Object.assign(scope, { el: create, elText: create, state: { profiles: p ? [p] : [] },
    formErrorLine: () => create('p'), renderAvatarInto() {},
    WWProfileState: ProfileState, WWIcons: { mount() {} },
    getProfileLocaleController: () => ({ whenSettled: async () => {} }),
    loadProfiles: async () => {}, openProfileManager() { scope.managed = true; },
    rawFetch() { throw new Error('未操作头像不应调用头像接口'); }, onSelectProfile: async () => {},
    avatarRequest: fn => fn(), api: async (method, url, body) => { scope.saved = { method, url, body }; return { profile: { ...p, revision: 2 } }; },
    openSheet(title, body, foot, opts) { scope.sheet = { title, body, foot, opts }; },
    openModal(wrap, opts) { scope.modal = { wrap, opts }; },
    closeModal() { scope.modal?.opts.onTeardown?.(); },
  });
  const helper = /const ln = [\s\S]*?\n}\n/.exec(src('web/m/m.js'))[0];
  vm.runInContext(helper, scope);
  const editor = /function openProfileEdit\(existing, draft\) \{[\s\S]*?\n}\n/.exec(src(client === 'mobile' ? 'web/m/m.js' : 'web/app.js'))[0];
  vm.runInContext(editor, scope);
  scope.openProfileEdit(p);
  return { scope, nodes, events, field: id => nodes.find(n => n.id === id) };
}

test('真实手机编辑函数：英文空草稿可编辑，未填写时仍保留原始姓名/简介，绝不保存占位提示', async () => {
  const p = { id: 'abcdef12', nickname: '月🌙', bio: '原文简介', avatarId: 'scholar', revision: 1 };
  const { scope, field } = mobileEditor(p);
  assert.equal(field('profile-form-nick').readOnly, false);
  assert.equal(field('profile-form-nick').value, '');
  assert.match(field('profile-form-nick').placeholder, /Moonlight/);
  assert.equal(scope.state.profileFormDirty(), false);
  await scope.sheet.foot.children[1].fire('click');
  assert.equal(scope.saved.method, 'PATCH');
  assert.equal(scope.saved.body.nickname, '月🌙');
  assert.equal(scope.saved.body.bio, '原文简介');
  assert.equal(p.nickname, '月🌙');
});

test('双语言编辑草稿独立；英文编辑对应的原文不会被之后的中文修改自动重置', () => {
  const { scope } = sandbox();
  const p = { nickname: '月影', bio: '旧简介', englishName: 'Moon', englishBio: { text: 'Old bio', sourceBio: '旧简介' } };
  scope.I18N.setLang('en-US');
  const draft = scope.I18N.createLocalizedProfileTextDraft(p);
  draft.set('nickname', 'Moon 🌙'); draft.set('bio', 'English draft');
  scope.I18N.setLang('zh-CN');
  assert.equal(draft.view('nickname').value, '月影');
  draft.set('bio', '更新简介');
  assert.equal(draft.bioStale(), true);
  assert.equal(draft.payload().englishBioSource, '旧简介');
  scope.I18N.setLang('en-US');
  assert.equal(draft.view('bio').value, 'English draft');
  draft.confirmBio();
  assert.equal(draft.payload().englishBioSource, '更新简介');
  assert.equal(draft.bioStale(), false);
  assert.equal(p.bio, '旧简介');
});

test('英文显示名优先于原文和占位名；简介过期可见，原文与元数据都不变', () => {
  const { scope } = sandbox();
  scope.I18N.setLang('en-US');
  const p = { id: 'abcdef12', nickname: '月影', bio: '新简介', englishName: 'Moon 🌙', englishBio: { text: 'Old bio', sourceBio: '旧简介' } };
  assert.equal(scope.I18N.profileName(p), 'Moon 🌙');
  assert.match(scope.I18N.profileBio(p), /Old bio.*original changed/i);
  assert.equal(scope.I18N.createProfileTextDraft(p).view('nickname').value, 'Moon 🌙', '开局旧源稿仍只读，但展示已保存别名');
  assert.equal(scope.I18N.profileName({ ...p, englishName: '非法中文' }), 'Player ABCDEF');
  scope.I18N.setLang('zh-CN');
  assert.equal(scope.I18N.profileName(p), '月影'); assert.equal(scope.I18N.profileBio(p), '新简介');
});

for (const client of ['mobile', 'desktop']) {
  test(`${client} 真实编辑器：等待本窗口语言保存，只在资料完全相同的已确认偏好写入后接续 revision`, async () => {
    const p = { id: 'abcdef12', nickname: '月影', bio: '原文', avatarId: 'scholar', revision: 1 };
    const { scope, field } = mobileEditor(p, client);
    let settled;
    scope.getProfileLocaleController = () => ({ whenSettled: () => new Promise(resolve => { settled = resolve; }) });
    field('profile-form-nick').value = 'Moon'; await field('profile-form-nick').fire('input');
    const save = client === 'mobile' ? scope.sheet.foot.children[1] : field('profile-save');
    const saving = save.fire('click');
    assert.equal(scope.saved, undefined); assert.equal(save.disabled, true);
    scope.document.dispatchEvent(new scope.CustomEvent('ww:profilepreferencesaved', { detail: { profile: { ...p, preferences: { uiLocale: 'en-US' }, revision: 3 } } }));
    settled(); await saving;
    assert.equal(scope.saved.body.expectedRevision, 3);
    assert.equal(scope.saved.body.nickname, '月影'); assert.equal(scope.saved.body.englishName, 'Moon');
    assert.equal(scope.managed, true);
  });

  test(`${client} 真实编辑器：偏好队列重读到别人修改的资料也不能升级编辑基准、覆盖它`, async () => {
    const p = { id: 'abcdef12', nickname: '月影', bio: '原文', avatarId: 'scholar', revision: 1 };
    const { scope, field } = mobileEditor(p, client);
    scope.document.dispatchEvent(new scope.CustomEvent('ww:profilepreferencesaved', { detail: { profile: { ...p, bio: '他人新简介', revision: 3 } } }));
    await (client === 'mobile' ? scope.sheet.foot.children[1] : field('profile-save')).fire('click');
    assert.equal(scope.saved.body.expectedRevision, 1, '仍由服务端 409 保护外部资料，不能盲目追新版本');
  });

  test(`${client} 真实编辑器：英文别名与简介保存不改原文，冲突不关窗且保留输入`, async () => {
    const p = { id: 'abcdef12', nickname: '月🌙', bio: '原文简介', avatarId: 'scholar', revision: 1 };
    const { scope, field } = mobileEditor(p, client);
    const name = field('profile-form-nick'), bio = field('profile-form-bio');
    name.value = 'Moon 🌙'; await name.fire('input');
    bio.value = 'Reads the room.'; await bio.fire('input');
    const save = client === 'mobile' ? scope.sheet.foot.children[1] : field('profile-save');
    let calls = 0;
    scope.api = async (method, url, body) => { scope.saved = { method, url, body }; if (++calls === 1) throw Object.assign(new Error('Conflict'), { status: 409 }); return { profile: { ...p, ...body, revision: 2 } }; };
    await save.fire('click');
    assert.equal(save.disabled, false); assert.equal(scope.managed, undefined);
    assert.equal(name.value, 'Moon 🌙'); assert.equal(bio.value, 'Reads the room.');
    assert.equal(scope.state.profileFormDirty(), true);
    await save.fire('click');
    assert.equal(scope.saved.body.nickname, p.nickname); assert.equal(scope.saved.body.bio, p.bio);
    assert.equal(scope.saved.body.englishName, 'Moon 🌙'); assert.equal(scope.saved.body.englishBio, 'Reads the room.');
    assert.equal(scope.saved.body.englishBioSource, p.bio); assert.equal(scope.saved.body.expectedRevision, 1);
    assert.equal(scope.managed, true);
  });

  test(`${client} 真实编辑器：头像选图携带中英文草稿；迟到解码不能重开已关闭编辑器`, async () => {
    const p = { id: 'abcdef12', nickname: '月影', bio: '原文', avatarId: 'scholar', revision: 1 };
    const { scope, field, nodes } = mobileEditor(p, client);
    field('profile-form-nick').value = 'Moon'; await field('profile-form-nick').fire('input');
    field('profile-form-bio').value = 'A quiet player.'; await field('profile-form-bio').fire('input');
    let finish, crop;
    scope.WWAvatarImage.prepareSource = () => new Promise(resolve => { finish = resolve; });
    scope.openAvatarCrop = cfg => { crop = cfg; };
    const file = field('av-file'); file.files = [{}]; const pick = file.fire('change');
    finish({ ok: true, bitmap: {} }); await pick;
    crop.onCancel();
    assert.equal(scope.state.profileFormDirty(), true);
    // Save the newly reopened form and inspect the actual request, not just the crop callback.
    const nextSave = client === 'mobile' ? scope.sheet.foot.children[1] : scope.modal.wrap.children[1].children.find(n => n.id === 'profile-save');
    await nextSave.fire('click');
    assert.equal(scope.saved.body.nickname, '月影'); assert.equal(scope.saved.body.englishName, 'Moon');
    assert.equal(scope.saved.body.englishBio, 'A quiet player.');
    assert.equal(scope.saved.body.bio, '原文');
    const released = [], previousCrop = crop;
    scope.WWAvatarImage.releaseBitmap = bitmap => released.push(bitmap);
    const nextFile = nodes.filter(n => n.id === 'av-file').at(-1); nextFile.files = [{}];
    const late = nextFile.fire('change');
    (client === 'mobile' ? scope.sheet.opts : scope.modal.opts).onTeardown();
    finish({ ok: true, bitmap: 'late-after-close' }); await late;
    assert.equal(crop, previousCrop); assert.deepEqual(released, ['late-after-close']);
  });

  test(`${client} 真实编辑器：无效英文仅报错、不写盘、不丢草稿`, async () => {
    const p = { id: 'abcdef12', nickname: '月影', bio: '原文', avatarId: 'scholar', revision: 1 };
    const { scope, field } = mobileEditor(p, client);
    field('profile-form-nick').value = '英文里不应有中文'; await field('profile-form-nick').fire('input');
    await (client === 'mobile' ? scope.sheet.foot.children[1] : field('profile-save')).fire('click');
    assert.equal(scope.saved, undefined); assert.equal(scope.managed, undefined);
    assert.equal(field('profile-form-nick').value, '英文里不应有中文');
    assert.equal(scope.state.profileFormDirty(), true);
  });
}

test('编辑器 revision 接续保护姓名、简介、英文版本、头像与归档，拒绝错档、过期或坏版本', () => {
  const p = { id: 'A', nickname: '月', bio: '原文', avatarId: 'scholar', revision: 2 };
  const advance = ProfileState.advanceEditorRevision;
  assert.equal(advance(p, { ...p, revision: 3, preferences: { uiLocale: 'en-US' } }, 2), 3);
  for (const next of [null, { ...p, id: 'B', revision: 3 }, { ...p, revision: 1 }, { ...p, revision: 2.5 },
    { ...p, nickname: '改名', revision: 3 }, { ...p, bio: '新简介', revision: 3 }, { ...p, englishName: 'New', revision: 3 },
    { ...p, englishBio: { text: 'New' }, revision: 3 }, { ...p, avatarId: 'wolf', revision: 3 },
    { ...p, customAvatar: { sha256: 'new' }, revision: 3 }, { ...p, archivedAt: 'now', revision: 3 }]) {
    assert.equal(advance(p, next, 2), 2);
  }
  assert.equal(advance(null, p, 2), 2);
  const copy = { ...p, englishBio: { text: 'Bio', sourceBio: '原文', sourceHash: 'hash', revision: 1, editedByUser: true }, customAvatar: { sha256: 'hash', mime: 'image/png', bytes: 12 } };
  assert.equal(advance(copy, { ...copy, revision: 4 }, 2), 4);
});

test('手机头像解码晚到或两次选图逆序完成：关闭后不重开弹层，旧位图释放且不会覆盖新选择', async () => {
  const p = { id: 'abcdef12', nickname: 'English', bio: '', avatarId: 'scholar', revision: 1 };
  const { scope, field } = mobileEditor(p);
  const pending = [], released = [], crops = [];
  scope.WWAvatarImage.prepareSource = () => new Promise(resolve => pending.push(resolve));
  scope.WWAvatarImage.releaseBitmap = bitmap => released.push(bitmap);
  scope.openAvatarCrop = cfg => crops.push(cfg);
  const file = field('av-file');
  file.files = [{}];
  const first = file.fire('change'), second = file.fire('change');
  pending[1]({ ok: true, bitmap: 'second' }); await second;
  pending[0]({ ok: true, bitmap: 'first' }); await first;
  assert.equal(crops.length, 1);
  assert.equal(crops[0].source.bitmap, 'second');
  assert.deepEqual(released, ['first']);
  const late = file.fire('change');
  scope.sheet.opts.onTeardown();
  pending[2]({ ok: true, bitmap: 'after-close' }); await late;
  assert.equal(crops.length, 1);
  assert.deepEqual(released, ['first', 'after-close']);
});

test('新建资料成功但上传头像失败后重试：只新建一次，复用 ID/revision，全部落盘后才选用', async () => {
  const { scope, field } = mobileEditor(null);
  const calls = [], selected = [];
  scope.api = async (method, url, body) => {
    calls.push({ method, url, body });
    return { profile: { id: 'created-once', nickname: body.nickname, bio: body.bio, avatarId: body.avatarId, revision: calls.length } };
  };
  scope.onSelectProfile = async id => selected.push(id);
  let uploads = 0;
  scope.WWAvatarImage.putAvatar = async (_fetch, cfg) => {
    uploads++;
    assert.equal(cfg.profileId, 'created-once');
    if (uploads === 1) throw new Error('Upload failed');
    assert.equal(cfg.revision, 2);
    return { profile: { id: 'created-once', revision: 3 }, avatarUrl: '/avatar?v=3' };
  };
  // Re-open as a crop return with a real pending image, without a pre-existing player ID.
  scope.openProfileEdit(null, { nickname: 'English', bio: 'Draft', pendingBlob: {} });
  const save = scope.sheet.foot.children[1];
  await save.fire('click');
  assert.equal(scope.state.profileFormDirty(), true, '部分成功仍有未上传草稿，不能视作已全部保存');
  assert.equal(selected.length, 0);
  assert.equal(save.disabled, false);
  await save.fire('click');
  assert.deepEqual(calls.map(c => c.method), ['POST', 'PATCH']);
  assert.equal(calls[1].url, '/api/profiles/created-once');
  assert.equal(calls[1].body.expectedRevision, 1);
  assert.deepEqual(selected, ['created-once']);
  assert.equal(scope.managed, true);
  assert.equal(scope.state.profileFormDirty, null);
  assert.ok(field('profile-form-nick'));
});

test('真实手机编辑函数：明确切中文后编辑，再切英文仍保留草稿与节点；关闭摘掉语言监听', async () => {
  const p = { id: 'abcdef12', nickname: '月🌙', bio: '原文简介', avatarId: 'scholar', revision: 1 };
  const { scope, field, events } = mobileEditor(p);
  const name = field('profile-form-nick');
  await field('profile-edit-original').fire('click');
  assert.equal(scope.I18N.getLocale(), 'zh-CN');
  assert.equal(name.value, '月🌙');
  name.value = 'English 🌙'; await name.fire('input');
  scope.I18N.setLang('en-US');
  assert.equal(name.value, '', '英文稿与中文编辑草稿独立，不能用源稿冒充英文稿');
  assert.equal(field('profile-form-bio').readOnly, false);
  name.value = 'Moon 🌙'; await name.fire('input');
  assert.equal(scope.state.profileFormDirty(), true);
  await scope.sheet.foot.children[1].fire('click');
  assert.equal(scope.saved.body.nickname, 'English 🌙');
  assert.equal(scope.saved.body.bio, '原文简介');
  assert.equal(scope.saved.body.englishName, 'Moon 🌙');
  scope.sheet.opts.onTeardown();
  assert.equal(events.get('ww:languagechange').size, 0);
});

for (const client of ['mobile', 'desktop']) test(`${client} 旧资料保存晚到：不得摘掉新表单的 dirty 守卫，也不得重新打开档案弹层`, async () => {
  const p = { id: 'p', nickname: 'English', bio: '', avatarId: 'scholar', revision: 1 };
  const { scope, field } = mobileEditor(p, client);
  let finish;
  scope.api = () => new Promise(resolve => { finish = resolve; });
  const saving = (client === 'mobile' ? scope.sheet.foot.children[1] : field('profile-save')).fire('click');
  await new Promise(setImmediate); // The editor now waits for language persistence before starting PATCH.
  assert.equal(typeof finish, 'function');
  (client === 'mobile' ? scope.sheet.opts : scope.modal.opts).onTeardown();
  const newDraft = () => true;
  scope.state.profileFormDirty = newDraft;
  finish({ profile: { ...p, revision: 2 } });
  await saving;
  assert.equal(scope.state.profileFormDirty, newDraft);
  assert.equal(scope.managed, undefined);
});

test('真实手机切档和列表回载：可见玩家中心随当前归属刷新，隐藏页不重绘，先换请求代次再取战绩', async () => {
  const { scope } = sandbox();
  const calls = [];
  let hidden = false;
  let gamesHidden = true;
  Object.assign(scope, {
    state: { profiles: [{ id: 'A' }, { id: 'B' }], profileId: 'A', game: {} },
    $: id => id === '#m-player' ? { classList: { contains: () => hidden } }
      : id === '#m-games' ? { classList: { contains: () => gamesHidden } } : null,
    api() {}, localStorage: {}, hasUnsavedDraft: () => false,
    getRequestGuard: () => ({ setCurrent: id => calls.push('guard:' + id) }),
    getProfileLocaleController: () => ({ activate: async () => {} }),
    renderProfileStrip() {}, applyProfilePrefs() {}, currentProfilePrefs: () => ({}),
    renderPlayerCenter: () => calls.push('render:' + scope.state.profileId),
    openMyGamesPage: () => calls.push('games:' + scope.state.profileId),
    WWProfileState: { selectProfile: cfg => { cfg.state.profileId = cfg.profileId; },
      loadProfiles: async cfg => { cfg.state.profileId = 'A'; cfg.onLoaded(); } },
  });
  const m = src('web/m/m.js');
  for (const name of ['refreshVisiblePlayerCenter', 'onSelectProfile', 'loadProfiles']) {
    const body = new RegExp('(?:async )?function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n').exec(m)?.[0];
    assert.ok(body, name + ' 必须有真实实现');
    vm.runInContext(body, scope);
  }
  scope.onSelectProfile('B');
  assert.deepEqual(calls, ['guard:B', 'render:B']);
  calls.length = 0;
  await scope.loadProfiles();
  assert.deepEqual(calls, ['guard:A', 'render:A']);
  calls.length = 0; hidden = true;
  await scope.loadProfiles();
  assert.deepEqual(calls, ['guard:A']);
  calls.length = 0; gamesHidden = false;
  scope.onSelectProfile('B');
  assert.deepEqual(calls, ['guard:B', 'games:B']);
});
