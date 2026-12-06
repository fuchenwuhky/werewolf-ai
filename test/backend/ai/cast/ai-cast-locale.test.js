'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Cast = require('../../../../web/ai-cast');
const Page = require('../../../../web/ai-cast-page');
const { ALL } = require('../../../../src/ai/agent/persona/names');
const { applyPersonalities, PERSONALITIES } = require('../../../../src/ai/agent/persona/personalities');
const GameLocale = require('../../../../web/shared/game-locale');
const I18N = require('../../../../web/i18n');
const { validateCastLocale } = require('../../../../scripts/check-i18n');
const { makeDataDir, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const han = value => /\p{Script=Han}/u.test(String(value));

test('24 guest translations contain full style, four short unique names and immutable portrait IDs', () => {
  const original = JSON.stringify(Cast.PORTRAITS);
  assert.equal(Cast.NAMES_EN.length, 96); assert.equal(new Set(Cast.NAMES_EN).size, 96);
  for (const profile of Cast.PORTRAITS) {
    const en = Cast.displayProfile(profile, 'en-US');
    assert.equal(en.id, profile.id); assert.equal(en.persona, profile.persona); assert.equal(en.src, profile.src);
    assert.equal(en.aliases.length, 3); assert.equal(han(JSON.stringify(en)), false);
    assert.ok(en.style.length > 100); assert.ok(en.caption.length > 15);
    for (const name of [en.name, ...en.aliases]) { assert.ok(name.length <= 12); assert.equal(Cast.profileForName(name), profile); }
    assert.equal(Cast.displayProfile(profile, 'zh-CN'), profile);
  }
  assert.equal(JSON.stringify(Cast.PORTRAITS), original);
});

test('all 217 built-in names have unique English display values within the actual saved 20-character limit', () => {
  const names = ALL.slice(), en = Cast.namePool({ names }, 'en-US');
  assert.equal(en.length, ALL.length); assert.equal(en.length, 217); assert.equal(new Set(en).size, en.length);
  assert.ok(en.every(name => !han(name) && name.length <= 20));
  assert.deepEqual(Cast.namePool({ names }, 'zh-CN'), ALL); assert.deepEqual(names, ALL);
  assert.deepEqual(Cast.namePool({ namesByLocale: { 'en-US': en }, names: ['中文'] }, 'en'), en);
  assert.equal(Cast.displayName('Aria 🌙', 'en-US'), 'Aria 🌙'); assert.equal(Cast.displayName('自定义中文', 'en-US'), '');
  assert.deepEqual(Cast.namePool(null, 'en-US'), Cast.NAMES_EN);
});

test('real HTTP metadata preserves legacy names and exposes a complete parallel English pool without credentials', async t => {
  const { createServer } = require('node:http');
  const dir = makeDataDir('cast-meta'); const { api } = makeApiIn(dir); terminateAfter(t, api, dir);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    api.handle(req, res, url.pathname, url.searchParams).catch(error => { res.statusCode = 500; res.end(error.message); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/meta`, { headers: { Connection: 'close' } });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const meta = await response.json();
  assert.deepEqual(meta.names, ALL); assert.deepEqual(meta.namesByLocale['zh-CN'], ALL);
  assert.deepEqual(meta.namesByLocale['en-US'], Cast.namePool({ names: ALL }, 'en-US'));
  assert.equal(han(JSON.stringify(meta.namesByLocale['en-US'])), false);
  assert.equal(Object.hasOwn(meta, 'apiKey'), false); assert.equal(meta.personas.length, 24);
});

test('English aliases pick exactly the original personality and honor custom personality precedence', () => {
  const players = Cast.PORTRAITS.map(p => ({ name: Cast.displayProfile(p, 'en-US').aliases[1] }));
  applyPersonalities(players, () => 0.5);
  players.forEach((player, i) => assert.equal(player.personaName, PERSONALITIES.find(p => p.id === Cast.PORTRAITS[i].persona).name));
  const custom = [{ name: 'Ember', personality: 'listener' }, { name: 'Cinder', personality: 'My own voice' }];
  applyPersonalities(custom, () => 0.5);
  assert.equal(custom[0].personaName, PERSONALITIES.find(p => p.id === 'listener').name); assert.equal(custom[1].personality, 'My own voice');
});

test('English alias portraits remain independent of role, faction, death and viewing order', () => {
  const players = Cast.PORTRAITS.map((p, i) => ({ seat: i + 1, name: Cast.ENGLISH[p.id].name }));
  const portraits = Cast.assignPortraits(players);
  assert.equal(new Set([...portraits.values()].map(p => p.id)).size, 24);
  players.forEach((p, i) => assert.equal(portraits.get(p.seat).id, Cast.PORTRAITS[i].id));
  assert.deepEqual(Cast.assignPortraits(players.map(p => ({ ...p, role: 'wolf', alive: false, team: 'wolf' })).reverse()), portraits);
});

test('old built-in player names receive English display aliases without changing a source match', () => {
  const player = { seat: 3, name: '守夜人誓约' }, before = JSON.stringify(player);
  assert.equal(GameLocale.seatName(player.seat, player.name, 'en-US'), 'Seat 3 · Watchkeeper Oath');
  assert.equal(GameLocale.seatName(4, '赤绒', 'en-US'), 'Seat 4 · Ember');
  assert.equal(GameLocale.seatName(5, '私人中文', 'en-US'), 'Seat 5');
  assert.equal(JSON.stringify(player), before);
});

for (const [name, change] of [
  ['missing portrait', c => delete c.ENGLISH.hawk],
  ['missing alias', c => c.ENGLISH.hawk.aliases.pop()],
  ['Chinese style', c => { c.ENGLISH.hawk.style = '中文说明'; }],
  ['placeholder', c => { c.ENGLISH.hawk.style = 'Translation unavailable'; }],
  ['duplicate name', c => { c.ENGLISH.hawk.name = c.ENGLISH.turtle.name; }],
  ['missing ordinary name', c => delete c.OTHER_NAMES_EN['血色月光']],
  ['added unrelated name', c => { c.OTHER_NAMES_EN['额外名字'] = 'Unexpected'; }],
  ['overlength name', c => { c.OTHER_NAMES_EN['血色月光'] = 'A'.repeat(21); }],
]) test('original i18n gate rejects cast ' + name, () => {
  const copy = JSON.parse(JSON.stringify({ ...Cast, PORTRAITS: Cast.PORTRAITS })); change(copy);
  assert.ok(validateCastLocale(copy).length > 0);
});

test('cast copy registers from the same source before or after browser i18n loads', () => {
  assert.deepEqual(validateCastLocale(), []);
  for (const order of [['ai-cast.js', 'i18n.js'], ['i18n.js', 'ai-cast.js']]) {
    const scope = { navigator: { language: 'en-US' } }; scope.window = scope; vm.createContext(scope);
    for (const file of ['shared/locale-state.js', ...order]) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', file), 'utf8'), scope);
    for (const [key, value] of Object.entries(Cast.COPY)) {
      assert.equal(scope.I18N.DICT['en-US']['cast.' + key], value[1]);
      assert.equal(scope.I18N.DICT['zh-CN']['cast.' + key], value[0]);
      assert.equal(I18N.DICT['en-US']['cast.' + key], value[1]);
    }
  }
});

test('search keeps separate source and English queries; switching never puts a Chinese query in the English input', () => {
  const state = Page.createSearchState('zh-CN', '赤绒');
  assert.equal(state.change('en-US', '赤绒'), ''); state.input('Ember');
  assert.equal(state.change('zh-CN', 'Ember'), '赤绒');
  assert.equal(state.change('en-US', '赤绒'), 'Ember');
});

test('return navigation allows only the known same-origin app path, never a supplied redirect', () => {
  assert.equal(Page.returnPath('?from=mobile&returnTo=https://evil.invalid'), '/m/');
  assert.equal(Page.returnPath('?from=elsewhere'), '/');
  assert.equal(Page.canReturnToPrevious('https://evil.invalid/m/', 'http://127.0.0.1:3210', '/m/'), false);
  assert.equal(Page.canReturnToPrevious('http://127.0.0.1:3210/m/', 'http://127.0.0.1:3210', '/m/'), true);
  assert.equal(Page.canReturnToPrevious('http://127.0.0.1:3210/private', 'http://127.0.0.1:3210', '/'), false);
  assert.equal(Page.canReturnToPrevious('', 'http://127.0.0.1:3210', '/'), false);
});

test('guest links carry only validated reading preferences to the same-origin reference page', () => {
  const origin = 'http://127.0.0.1:3210';
  assert.equal(Cast.referenceUrl('/ai-cast.html?from=mobile', origin, { locale: 'en-US', font: 'lg', motion: '0' }), '/ai-cast.html?from=mobile&lang=en-US&font=lg&motion=0');
  assert.equal(Cast.referenceUrl('https://evil.invalid/ai-cast.html', origin, { locale: 'en-US' }), null);
  assert.equal(Cast.referenceUrl('/api/config', origin), null);
  assert.equal(Cast.referenceUrl('/ai-cast.html', origin, { locale: 'invalid', font: '<script>', motion: '9' }), '/ai-cast.html');
});

test('actual link binding carries current language and appearance once and can be disposed', () => {
  const handlers = new Set();
  const doc = { documentElement: { dataset: { prefFont: 'lg', prefMotion: '0' } },
    addEventListener(type, fn) { assert.equal(type, 'click'); handlers.add(fn); }, removeEventListener(type, fn) { handlers.delete(fn); } };
  const env = { location: { origin: 'http://127.0.0.1:3210' }, I18N: { getLocale: () => 'en-US' } };
  const dispose = Cast.bindNavigation(doc, env); assert.equal(Cast.bindNavigation(doc, env), dispose); assert.equal(handlers.size, 1);
  const link = { href: 'http://127.0.0.1:3210/ai-cast.html?from=mobile', setAttribute(k, v) { this[k] = v; } };
  for (const fn of handlers) fn({ target: { closest: () => link } });
  assert.equal(link.href, '/ai-cast.html?from=mobile&lang=en-US&font=lg&motion=0');
  dispose(); assert.equal(handlers.size, 0);
});

// Execute the actual page controller with a light DOM, not a replacement renderer. Layout is checked separately.
function pageDOM({ clipboard, query = '?from=mobile', embedded = false } = {}) {
  const listeners = new Map(); let locale = 'en-US', focused;
  const doc = { referrer: '', documentElement: { lang: '', dataset: {} } };
  class Node {
    constructor(tag, cls = '') { this.tagName = tag; this.className = cls; this.children = []; this.style = {}; this.attrs = {}; this.handlers = new Map(); this._text = ''; this.scrollTop = 0; this.hidden = false; this.inert = false; this.value = ''; }
    get isConnected() { return this === doc.body || !!this.parent?.isConnected; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join('\n'); }
    set textContent(value) { this._text = String(value); this.children = []; }
    append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
    appendChild(n) { this.append(n); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    remove() { this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
    contains(n) { return this === n || this.children.some(c => c.contains(n)); }
    addEventListener(type, fn) { if (!this.handlers.has(type)) this.handlers.set(type, new Set()); this.handlers.get(type).add(fn); }
    removeEventListener(type, fn) { this.handlers.get(type)?.delete(fn); }
    click() { this.focus(); return [...this.handlers.get('click') || []].map(fn => fn({ button: 0, target: this, preventDefault() {} })); }
    focus() { focused = this; doc.activeElement = this; }
  }
  doc.body = new Node('body'); const book = new Node('main', 'cast-book'); doc.body.append(book);
  const nodes = new Map();
  for (const id of ['cast-grid', 'cast-status', 'cast-search', 'cast-empty', 'cast-detail', 'cast-back']) {
    const n = new Node(id === 'cast-back' ? 'a' : 'div'); n.id = id; nodes.set(id, n);
    (id === 'cast-status' ? doc.body : book).append(n);
  }
  doc.createElement = tag => new Node(tag); doc.querySelector = selector => selector === '.cast-book' ? book : null;
  doc.getElementById = id => nodes.get(id);
  doc.addEventListener = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); };
  doc.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);
  const i18n = { getLocale: () => locale, setLang(value) { locale = value; }, t: (key, vars = {}) => Cast.COPY[key.slice(5)][locale === 'en-US' ? 1 : 0].replace(/\{(\w+)\}/g, (_, name) => vars[name]), applyI18n() { doc.documentElement.lang = locale; } };
  const env = { navigator: { clipboard }, location: { search: query, origin: 'http://127.0.0.1:3210' }, history: { length: 1 } };
  const messages = [], windowListeners = new Map();
  if (embedded) {
    env.parent = { postMessage: (data, origin) => messages.push({ data, origin }) };
    env.addEventListener = (type, fn) => windowListeners.set(type, fn);
    env.removeEventListener = type => windowListeners.delete(type);
  }
  const controller = Page.mount(doc, Cast, i18n, env);
  const traverse = n => [n, ...n.children.flatMap(traverse)];
  return { doc, book, nodes, controller, env, messages, windowListeners, all: () => traverse(doc.body), get focused() { return focused; },
    change(value) { locale = value; for (const fn of listeners.get('ww:languagechange') || []) fn({ detail: { locale } }); },
    key(key, shiftKey = false) { let prevented = false; for (const fn of listeners.get('keydown') || []) fn({ key, shiftKey, preventDefault() { prevented = true; } }); return prevented; },
    first() { return this.all().find(n => n.className === 'cast-view'); },
    open() { this.first().click(); return this.all().find(n => n.className === 'cast-detail'); },
    listenerCount: type => listeners.get(type)?.size || 0 };
}

test('actual guest page adopts passed large-font and reduced-motion context without reading a profile or a model', () => {
  const f = pageDOM({ query: '?from=mobile&lang=en-US&font=lg&motion=0' });
  assert.equal(f.doc.documentElement.lang, 'en-US'); assert.equal(f.doc.documentElement.dataset.prefFont, 'lg');
  assert.equal(f.doc.documentElement.dataset.prefMotion, '0'); f.controller.dispose();
  const invalid = pageDOM({ query: '?font=bad&motion=bad' });
  assert.equal(invalid.doc.documentElement.dataset.prefFont, undefined); invalid.controller.dispose();
});

test('actual guest page creates all cards and updates an open detail in place without losing focus or read position', () => {
  const f = pageDOM(); assert.equal(f.all().filter(n => n.className === 'cast-card').length, 24);
  const dialog = f.open(), body = f.all().find(n => n.className === 'cast-detail-body');
  const close = f.all().find(n => n.className === 'btn ghost cast-detail-close'); body.scrollTop = 245;
  f.change('zh-CN'); assert.equal(f.focused, close); assert.equal(body.scrollTop, 245); assert.equal(dialog, f.all().find(n => n.className === 'cast-detail'));
  f.change('en-US'); assert.equal(f.focused, close); assert.equal(body.scrollTop, 245);
  assert.equal(han(f.all().map(n => n._text + (n.alt || '') + (n.title || '') + JSON.stringify(n.attrs)).join('')), false);
  assert.ok(dialog.textContent.includes(Cast.ENGLISH.hawk.style)); f.controller.dispose();
});

test('actual guest modal traps focus, restores inert and body scroll, and returns focus on Esc', () => {
  const f = pageDOM(), trigger = f.first(); f.doc.body.style.overflow = 'auto';
  f.nodes.get('cast-empty').inert = true; f.open();
  assert.equal(f.doc.body.style.overflow, 'hidden'); assert.equal(f.nodes.get('cast-grid').inert, true);
  const aliases = f.all().filter(n => n.className === 'btn ghost'); const close = f.focused;
  assert.equal(f.key('Tab', true), true); assert.equal(f.focused, aliases.at(-1));
  assert.equal(f.key('Tab'), true); assert.equal(f.focused, close);
  assert.equal(f.key('Escape'), true); assert.equal(f.focused, trigger); assert.equal(f.doc.body.style.overflow, 'auto');
  assert.equal(f.nodes.get('cast-grid').inert, false); assert.equal(f.nodes.get('cast-empty').inert, true);
  assert.equal(f.listenerCount('keydown'), 0); f.controller.dispose(); assert.equal(f.listenerCount('ww:languagechange'), 0);
});

test('clipboard success copies the displayed English alias; unavailable clipboard produces an actionable English fallback', async () => {
  let copied; const f = pageDOM({ clipboard: { async writeText(name) { copied = name; } } }); f.open();
  await Promise.all(f.all().find(n => n.className === 'btn ghost').click());
  assert.equal(copied, 'Ember'); assert.ok(f.nodes.get('cast-status').textContent.includes('Copied “Ember”')); f.controller.dispose();
  const unavailable = pageDOM(); unavailable.open(); await Promise.all(unavailable.all().find(n => n.className === 'btn ghost').click());
  assert.ok(unavailable.nodes.get('cast-status').textContent.startsWith('Clipboard unavailable')); unavailable.controller.dispose();
});

test('late clipboard results cannot expose Chinese after language switching or revive a closed detail status', async () => {
  let release; const f = pageDOM({ clipboard: { writeText: () => new Promise(resolve => { release = resolve; }) } });
  f.change('zh-CN'); f.open(); const promise = f.all().find(n => n.className === 'btn ghost').click();
  f.change('en-US'); release(); await Promise.all(promise); assert.equal(f.nodes.get('cast-status').textContent, '');
  const next = f.all().find(n => n.className === 'btn ghost').click(); f.controller.close(); release(); await Promise.all(next);
  assert.equal(f.nodes.get('cast-status').textContent, ''); f.controller.dispose();
});

test('actual embedded guest page reports readiness, closes detail before its parent, and authenticates close-detail IPC', () => {
  const f = pageDOM({ embedded: true, query: '?from=mobile&lang=en-US&panel=reference-ticket-0001' });
  assert.equal(f.book.attrs['data-embedded'], 'true'); assert.equal(f.messages[0].data.type, 'ww-cast-ready');
  assert.equal(f.messages[0].origin, f.env.location.origin); f.open();
  assert.equal(f.messages.at(-1).data.open, true);
  const message = f.windowListeners.get('message');
  const event = { origin: f.env.location.origin, source: f.env.parent, data: { type: 'ww-cast-dismiss-detail', token: 'reference-ticket-0001' } };
  for (const extra of [{ origin: 'https://evil.invalid' }, { source: {} }, { data: { ...event.data, token: 'wrong-token' } }]) {
    message({ ...event, ...extra }); assert.ok(f.all().some(n => n.className === 'cast-detail'));
  }
  message(event); assert.equal(f.all().some(n => n.className === 'cast-detail'), false);
  assert.equal(f.messages.at(-1).data.open, false); assert.equal(f.focused, f.first());
  f.nodes.get('cast-back').click(); assert.equal(f.messages.at(-1).data.type, 'ww-cast-close');
  f.controller.dispose(); assert.equal(f.windowListeners.size, 0);
});

test('a standalone page cannot become embedded just by supplying a panel query', () => {
  const f = pageDOM({ query: '?panel=reference-ticket-0001' });
  assert.equal(f.book.attrs['data-embedded'], undefined); assert.equal(f.messages.length, 0);
  f.open(); f.controller.dispose(); assert.equal(f.windowListeners.size, 0);
});
