'use strict';
// Production crop handlers and real i18n; layout/bitmap decoding require browser QA.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8');

function fixture(client) {
  const nodes = [], listeners = new Map(), calls = { closed: 0, confirm: [], cancel: 0, builtin: 0, encodes: 0, releases: 0 };
  let scope, current, finish;
  const context = { clearRect() {}, drawImage() {}, save() {}, restore() {}, beginPath() {}, arc() {}, clip() {} };
  function element(tag, cls = '', text = '') {
    const node = { tagName: tag.toUpperCase(), className: cls, children: [], attrs: {}, handlers: {}, style: {}, value: '', isConnected: true,
      append(...xs) { this.children.push(...xs); }, appendChild(x) { this.append(x); return x; },
      setAttribute(key, value) { this.attrs[key] = String(value); }, getAttribute(key) { return this.attrs[key] ?? null; }, removeAttribute(key) { delete this.attrs[key]; },
      addEventListener(event, fn) { this.handlers[event] = fn; }, getContext() { return context; },
      getBoundingClientRect() { return { width: 256 }; }, setPointerCapture() {},
      focus() { scope.document.activeElement = this; },
      async fire(event, data = {}) { return this.handlers[event]?.({ target: this, preventDefault() {}, ...data }); },
    };
    let content = text;
    Object.defineProperty(node, 'textContent', { get() { return content + this.children.map(c => c.textContent).join(''); }, set(value) { content = String(value); this.children = []; } });
    Object.defineProperty(node, 'innerHTML', { get() { return content; }, set(value) { content = String(value); this.children = []; } });
    nodes.push(node); return node;
  }
  const parent = { draft: { nickname: 'Unsubmitted name', bio: 'Unsaved original', englishBio: 'Unsaved English' }, marker: {} };
  scope = { console, navigator: { language: 'zh-CN' },
    CustomEvent: class { constructor(type, cfg) { this.type = type; this.detail = cfg.detail; } },
    document: { readyState: 'loading', documentElement: {}, getElementById: id => nodes.find(n => n.id === id),
      createElement: element, querySelectorAll(selector) { const attr = /^\[([^\]]+)\]$/.exec(selector)?.[1]; return attr ? nodes.filter(n => n.getAttribute(attr) !== null) : []; },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); }, dispatchEvent(event) { for (const fn of [...(listeners.get(event.type) || [])]) fn(event); },
    }, el: element, elText: element, formErrorLine: () => element('p'),
    openSheet(title, body, foot, opts) { current = { title, body, foot, opts }; scope.sheet = current; },
    openModal(wrap, opts) { current?.opts.onTeardown?.(); current = { wrap, opts }; scope.modal = current; },
    closeModalTop() { calls.closed++; current?.opts.onTeardown?.(); scope.modal = null; },
  };
  scope.window = scope; scope.sheet = parent;
  const trigger = element('button'); trigger.id = 'av-pick';
  vm.createContext(scope);
  for (const file of ['web/shared/locale-state.js', 'web/i18n.js', 'web/shared/avatar-image.js']) vm.runInContext(read(file), scope);
  scope.ln = (tag, cls, key, vars) => scope.I18N.bind(element(tag, cls), key, vars);
  scope.lb = (cls, key, _icon, vars) => scope.ln('button', cls, key, vars);
  scope.WWAvatarImage.releaseBitmap = () => { calls.releases++; };
  scope.WWAvatarImage.produceAvatar = () => { calls.encodes++; return new Promise(resolve => { finish = resolve; }); };
  const source = read(client === 'mobile' ? 'web/m/m.js' : 'web/app.js');
  const implementation = /function openAvatarCrop\(cfg\) \{[\s\S]*?\n}\n/.exec(source);
  assert.ok(implementation, 'Actual crop function must exist');
  vm.runInContext(implementation[0], scope);
  const cfg = { source: { bitmap: {}, width: 1024, height: 640 },
    onConfirm(blob) { calls.confirm.push(blob); }, onCancel() { calls.cancel++; }, onUseBuiltin() { calls.builtin++; } };
  scope.openAvatarCrop(cfg);
  return { scope, nodes, calls, parent, trigger, cfg, current: () => current, finish: result => finish(result), byId: id => nodes.find(n => n.id === id) };
}

for (const client of ['mobile', 'desktop']) {
  test(client + ' crop localizes open UI, accessibility and error without replacing the crop canvas', async () => {
    const f = fixture(client), canvas = f.byId('av-crop-stage');
    const uiText = () => f.nodes.map(n => n.textContent + Object.values(n.attrs).join(' ')).join(' ');
    assert.match(uiText(), /裁切/);
    f.scope.I18N.setLang('en-US');
    assert.equal(/\p{Script=Han}/u.test(uiText()), false);
    assert.match(canvas.getAttribute('aria-label'), /Crop area/);
    assert.equal(f.byId('av-crop-zoom-in').getAttribute('aria-label'), 'Zoom in');
    const encode = f.byId('av-crop-confirm').fire('click');
    f.finish({ ok: false, message: '图片编码失败' }); await encode;
    assert.equal(/\p{Script=Han}/u.test(uiText()), false, 'Arbitrary Chinese error must not leak in English');
    assert.equal(f.byId('av-crop-confirm').disabled, false);
    f.scope.I18N.setLang('zh-CN');
    assert.match(f.byId('av-crop-confirm').textContent, /确认裁切/);
    assert.equal(f.byId('av-crop-stage'), canvas);
  });

  test(client + ' crop confirmation is single-flight; cancel during encoding releases once and cannot reopen a late editor', async () => {
    const f = fixture(client), confirm = f.byId('av-crop-confirm');
    const pending = confirm.fire('click');
    const duplicate = confirm.fire('click'); assert.equal(f.calls.encodes, 1);
    await duplicate;
    await f.byId('av-crop-cancel').fire('click');
    assert.equal(f.calls.releases, 1); assert.equal(f.calls.cancel, 1);
    f.finish({ ok: true, blob: 'late-crop' }); await pending;
    assert.deepEqual(f.calls.confirm, []); assert.equal(f.calls.releases, 1);
    f.current().opts.onTeardown?.(); assert.equal(f.calls.releases, 1);
  });

  test(client + ' programmatic crop replacement releases the bitmap and ignores a late encode without triggering user return', async () => {
    const f = fixture(client), pending = f.byId('av-crop-confirm').fire('click');
    assert.equal(typeof f.current().opts.onTeardown, 'function');
    f.current().opts.onTeardown();
    f.finish({ ok: true, blob: 'detached-crop' }); await pending;
    assert.equal(f.calls.releases, 1); assert.deepEqual(f.calls.confirm, []); assert.equal(f.calls.cancel, 0);
  });

  test(client + ' crop confirms the encoded blob once and disposes its source exactly once', async () => {
    const f = fixture(client), confirm = f.byId('av-crop-confirm');
    const pending = confirm.fire('click'); f.finish({ ok: true, blob: 'crop-png' }); await pending;
    assert.deepEqual(f.calls.confirm, ['crop-png']); assert.equal(f.calls.releases, 1);
    const duplicate = confirm.fire('click'); assert.equal(f.calls.encodes, 1);
    await duplicate;
    f.current().opts.onTeardown?.(); assert.equal(f.calls.releases, 1);
  });
}

test('mobile crop is a child dialog: dismiss releases the source but retains the actual parent draft and editor host', () => {
  const f = fixture('mobile'), draft = f.parent.draft;
  assert.equal(f.scope.sheet, f.parent, 'Crop must not replace the profile editor sheet');
  assert.ok(f.scope.modal, 'Crop has its own child dialog');
  f.scope.closeModalTop();
  assert.equal(f.scope.sheet, f.parent); assert.equal(f.parent.draft, draft);
  assert.equal(draft.nickname, 'Unsubmitted name'); assert.equal(draft.englishBio, 'Unsaved English');
  assert.equal(f.calls.releases, 1); assert.equal(f.calls.cancel, 0, 'Retained parent needs no reconstruction');
  assert.equal(f.scope.document.activeElement, f.trigger);
});
