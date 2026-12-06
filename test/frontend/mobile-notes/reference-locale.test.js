'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Content = require('../../../web/shared/content-locale');
const Reference = require('../../../web/rulebook');
const I18N = require('../../../web/i18n');
const { ROLES } = require('../../../src/engine/rules/roles');
const { RULE_META, DEFAULT_RULES } = require('../../../src/engine/rules/rules');
const { STRATEGY_TEMPLATES } = require('../../../src/ai/agent/persona/strategies');
const { validateContentLocale, validateReferenceLocale } = require('../../../scripts/check-i18n');
const clone = value => JSON.parse(JSON.stringify(value));
const noHan = value => assert.doesNotMatch(String(value), /\p{Script=Han}/u);
const read = file => fs.readFileSync(path.join(__dirname, '..', '..', '..', '.', file), 'utf8');

test('17 full role display copies keep IDs, capabilities, evidence and authoritative Chinese data immutable', () => {
  const before = JSON.stringify(ROLES);
  assert.deepEqual(Object.keys(Content.ROLE_COPY_EN).sort(), Object.keys(ROLES).sort());
  for (const [id, source] of Object.entries(ROLES)) {
    const translated = Content.role(id, source, 'en-US');
    for (const field of ['name', 'short', 'description']) { noHan(translated[field]); assert.ok(translated[field].length > 3); }
    assert.ok(translated.description.length > 100);
    assert.equal(translated.id, id); assert.equal(translated.team, source.team);
    assert.deepEqual(translated.deathTrigger, source.deathTrigger);
    assert.deepEqual(translated.sourceIds, source.sourceIds);
    assert.equal(Content.role(id, source, 'zh-CN'), source);
  }
  assert.equal(JSON.stringify(ROLES), before);
  noHan(Content.role('unknown', { name: '未知', short: '未翻译', description: '原文' }, 'en-US').description);
});

test('52 strategy translations map to exact stable IDs, not array order or translated names', () => {
  const source = Object.values(STRATEGY_TEMPLATES).flat(), before = JSON.stringify(source);
  assert.equal(source.length, 52);
  assert.deepEqual(Object.keys(Content.STRATEGIES_EN).sort(), source.map(s => s.id).sort());
  for (const s of source.reverse()) {
    const copy = Content.strategy(s, 'en-US'); noHan(copy.name); noHan(copy.text);
    assert.equal(copy.id, s.id); assert.ok(copy.text.length > 55);
    assert.equal(Content.strategy(s, 'zh-CN'), s);
  }
  assert.equal(JSON.stringify(source.reverse()), before);
  noHan(Content.strategy({ id: 'unknown', name: '未知', text: '原文' }, 'en-US').text);
});

test('known role and strategy omissions or placeholders make the original i18n gate fail', () => {
  assert.deepEqual(validateContentLocale(), []);
  const cases = [
    c => { delete c.ROLE_COPY_EN.witch; }, c => { c.ROLE_COPY_EN.crow[1] = 'Translation unavailable'; },
    c => { delete c.STRATEGIES_EN['hw-jiepan']; }, c => { c.STRATEGIES_EN['v-luoji'][1] = '中文'; },
  ];
  for (const mutate of cases) { const c = clone(Content); mutate(c); assert.ok(validateContentLocale(c).length > 0); }
});

test('all eight English chapters retain every block, list item, table row and cell', () => {
  assert.deepEqual(validateReferenceLocale(), []);
  assert.equal(Reference.SECTIONS_EN.length, 8);
  noHan(JSON.stringify(Reference.SECTIONS_EN));
  assert.ok(JSON.stringify(Reference.SECTIONS_EN).length > 20000, 'must be full content, not eight summary placeholders');
  assert.equal(Reference.sections('en-US'), Reference.SECTIONS_EN);
  assert.equal(Reference.sections('zh-CN'), Reference.SECTIONS);
});

for (const [name, mutate] of [
  ['chapter omission', r => r.SECTIONS_EN.pop()], ['chapter ID drift', r => { r.SECTIONS_EN[0].id = 'other'; }],
  ['block omission', r => r.SECTIONS_EN[0].blocks.pop()], ['block shape drift', r => { r.SECTIONS_EN[0].blocks[0].t = 'table'; }],
  ['step omission', r => r.SECTIONS_EN[0].blocks[2].items.pop()], ['header omission', r => r.SECTIONS_EN[2].blocks[1].head.pop()],
  ['role omission', r => r.SECTIONS_EN[2].blocks[1].rows.pop()], ['cell omission', r => r.SECTIONS_EN[2].blocks[1].rows[0].pop()],
  ['Chinese fallback', r => { r.SECTIONS_EN[0].blocks[0].text = '中文'; }], ['placeholder', r => { r.SECTIONS_EN[0].blocks[0].text = 'Translation unavailable'; }],
]) test('rulebook gate rejects ' + name, () => {
  const changed = clone(Reference); mutate(changed); assert.ok(validateReferenceLocale(changed).length > 0);
});

test('scope notes distinguish independent guide, old matches and unverified Crow behavior in both languages', () => {
  const english = JSON.stringify(Reference.SECTIONS_EN), chinese = JSON.stringify(Reference.SECTIONS);
  for (const phrase of ['not a NetEase product', '2026-10-01', 'legacy', 'official scope still needs evidence', 'not an official adjudication standard', 'English names are project translations']) assert.ok(english.includes(phrase), phrase);
  assert.ok(chinese.includes('仅人数占优还不够')); assert.ok(!chinese.includes('只杀一边的人不够'));
  assert.equal(Reference.SECTIONS_EN[2].blocks[1].rows.length, Object.keys(ROLES).length);
  assert.deepEqual(Reference.SECTIONS_EN[2].blocks[1].rows.map(r => r[0]).sort(), Object.values(Content.ROLES_EN).sort());
});

// Execute the production shared renderer, not a copy. This deliberately does not prove real layout.
function readerDOM() {
  const nodes = [], listeners = new Map(); let lang = 'en-US', focused;
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.dataset = {}; this.isConnected = true; this.scrollTop = 0; this.scrollLeft = 0; this.offsetHeight = 48; this.top = 100; this.bottom = 200; this._text = ''; nodes.push(this); }
    get textContent() { return this._text + this.children.map(c => c.textContent).join('\n'); }
    set textContent(value) { this._text = String(value); this.children = []; }
    set innerHTML(value) { assert.equal(value, ''); this.children = []; this._text = ''; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(type, fn) { this[type] = fn; }
    getBoundingClientRect() { return { top: this.top, bottom: this.bottom, left: 0, right: 100 }; }
    scrollIntoView(options) { this.scrollCall = options; }
    focus() { focused = this; }
  }
  const document = { createElement: tag => new Node(tag), addEventListener(type, callback) { listeners.set(type, callback); } };
  const scope = { document, I18N: { getLocale: () => lang }, WWContentLocale: Content, WWPresentation: { reducedMotion: () => scope.reduced }, reduced: true };
  vm.runInNewContext(read('web/rulebook.js'), scope);
  return { scope, nodes, host: new Node('main'), get focused() { return focused; }, change(locale) { lang = locale; listeners.get('ww:languagechange')({ detail: { locale } }); } };
}

test('actual shared reader updates in place without losing focused chapter, node identities or scroll position', () => {
  const d = readerDOM(); const reader = d.scope.Rulebook.render(d.host);
  const nav = d.host.children[0], first = nav.children[0], chapter = d.host.children[1].children[0];
  d.host.scrollTop = 314; first.focus(); d.change('zh-CN');
  assert.equal(d.focused, first); assert.equal(d.host.scrollTop, 314); assert.equal(d.host.children[0], nav);
  assert.ok(chapter.textContent.includes('一局怎么走'));
  d.change('en-US'); noHan(d.host.textContent); assert.equal(d.focused, first);
  assert.equal(d.scope.Rulebook.render(d.host), reader, 'repeat mounting reuses a reader, not more event handlers');
});

test('two mounted readers have unique IDs and chapter buttons scroll only their own target; reduced motion is respected', () => {
  const d = readerDOM(); d.scope.Rulebook.render(d.host);
  const second = d.scope.document.createElement('main'); d.scope.Rulebook.render(second);
  const a = d.host.children[1].children[0], b = second.children[1].children[0];
  assert.notEqual(a.id, b.id); second.children[0].children[0].click();
  assert.equal(a.scrollCall, undefined); assert.equal(b.scrollCall.behavior, 'instant');
  assert.equal(second.children[0].children[0].attrs['aria-current'], 'true');
  assert.equal(d.focused, b.children[0]);
  d.scope.reduced = false; d.host.children[0].children[0].click(); assert.equal(a.scrollCall.behavior, 'smooth');
});

test('manual reading scroll updates the active chapter without moving keyboard focus', () => {
  const d = readerDOM(); d.scope.Rulebook.render(d.host);
  const nav = d.host.children[0], cards = d.host.children[1].children;
  nav.children[2].getBoundingClientRect = () => ({ top: 100, bottom: 200, left: 250, right: 330 });
  nav.children[0].focus(); cards.forEach((c, i) => { c.bottom = i < 2 ? 50 : 500; });
  d.host.scroll(); assert.equal(nav.children[2].attrs['aria-current'], 'true');
  assert.equal(nav.children[0].attrs['aria-current'], undefined); assert.equal(d.focused, nav.children[0]);
  assert.equal(nav.scrollLeft, 230, 'bring the active chip into view by horizontal movement only');
});

test('effective rules are display-only, preserve legacy values and never infer defaults for missing saved fields', () => {
  const d = readerDOM(); const rules = { ...clone(DEFAULT_RULES), crowVoteBonus: 0.5, crowNoRepeat: false, hiddenWolfTakeover: false }, before = JSON.stringify(rules);
  d.scope.Rulebook.render(d.host, { effective: { active: true, rules, meta: RULE_META, roles: ROLES, version: 'legacy-v1' } });
  noHan(d.host.textContent); assert.ok(d.host.textContent.includes('0.5 votes · legacy variant'));
  assert.ok(d.host.textContent.includes('legacy-v1')); assert.ok(d.host.textContent.includes('Effective match rules'));
  assert.equal(JSON.stringify(rules), before);
  const meta = RULE_META.find(m => m.key === 'crowVoteBonus');
  assert.equal(d.scope.Rulebook.effectiveValue(meta, {}, 'en-US'), 'Not recorded');
  assert.equal(d.scope.Rulebook.effectiveValue({ key: 'x', type: 'number' }, { x: 2 }, 'en-US'), '2');
  assert.equal(d.scope.Rulebook.effectiveValue(meta, { crowVoteBonus: '未知' }, 'en-US'), 'Not recorded');
  const unknownVersion = d.scope.document.createElement('main');
  d.scope.Rulebook.render(unknownVersion, { effective: { active: true, rules: {}, meta: [], version: '中文版本' } });
  noHan(unknownVersion.textContent); assert.ok(unknownVersion.textContent.includes('Legacy or unrecorded version'));
  const draft = d.scope.document.createElement('main');
  d.scope.Rulebook.render(draft, { effective: { active: false, rules, meta: RULE_META, roles: ROLES } });
  assert.ok(draft.textContent.includes('Setup draft rules')); assert.ok(!draft.textContent.includes('Ruleset version'));
});

test('scrollable rule tables have keyboard regions and column/row headers in the actual renderer', () => {
  const d = readerDOM(); d.scope.Rulebook.render(d.host);
  const regions = d.nodes.filter(n => n.className === 'rb-tw');
  assert.equal(regions.length, 4);
  for (const n of regions) { assert.equal(n.tabIndex, 0); assert.equal(n.attrs.role, 'region'); noHan(n.attrs['aria-label']); }
  assert.ok(d.nodes.filter(n => n.attrs.scope === 'col').length > 8);
  assert.ok(d.nodes.filter(n => n.attrs.scope === 'row').length >= 30);
});

test('disposed or disconnected readers do not receive subsequent language updates', () => {
  const d = readerDOM(); const reader = d.scope.Rulebook.render(d.host); const before = d.host.textContent;
  reader.dispose(); d.change('zh-CN'); assert.equal(d.host.textContent, before);
  const second = d.scope.document.createElement('main'); d.scope.Rulebook.render(second); const old = second.textContent;
  second.isConnected = false; d.change('en-US'); assert.equal(second.textContent, old);
});

test('cleared page hosts and changed reader structure remount real content rather than updating detached nodes', () => {
  const d = readerDOM(); const first = d.scope.Rulebook.render(d.host);
  d.host.innerHTML = ''; const second = d.scope.Rulebook.render(d.host);
  assert.notEqual(second, first); assert.ok(d.host.textContent.includes('How a match works'));
  const third = d.scope.Rulebook.render(d.host, { effective: { active: false, rules: DEFAULT_RULES, meta: RULE_META, roles: ROLES } });
  assert.notEqual(third, second); assert.ok(d.host.textContent.includes('Setup draft rules'));
});

test('actual shared codex detail translates every role and strategy without touching meta', () => {
  const meta = { roles: ROLES, roleStrategies: STRATEGY_TEMPLATES }, before = JSON.stringify(meta);
  const scope = { I18N: { getLocale: () => 'en-US', t: key => I18N.lookup(key, 'en-US') }, document: { querySelector: () => null, addEventListener() {} } };
  scope.window = { WWContentLocale: Content, CardFrame: { roleAttrs: id => ({ faction: id === 'admirer' ? 'third' : ROLES[id].category }) } };
  vm.runInNewContext(read('web/codex.js'), scope); scope.window.Codex.mount({ meta });
  for (const [id, role] of Object.entries(ROLES)) {
    const html = scope.window.Codex.detailHtml(id); noHan(html);
    assert.ok(html.includes(Content.ROLE_COPY_EN[id][1].replace(/'/g, '&#39;')));
    assert.ok(!html.includes(role.description));
    for (const s of STRATEGY_TEMPLATES[id]) assert.ok(html.includes(Content.STRATEGIES_EN[s.id][0]), s.id);
  }
  assert.equal(JSON.stringify(meta), before);
});

test('browser-loaded reference UI copy and CommonJS dictionaries share the same bilingual source', () => {
  for (const [key, copy] of Object.entries(Reference.COPY)) {
    assert.equal(I18N.lookup('reference.' + key, 'zh-CN'), copy[0]); assert.equal(I18N.lookup('reference.' + key, 'en-US'), copy[1]);
  }
  const d = readerDOM(); assert.equal(d.scope.Rulebook.text('missing', 'en-US'), Reference.COPY.missing[1]);
});
