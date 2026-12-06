'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Cast = require('../../../web/ai-cast');
const source = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
const I18N = require('../../../web/i18n');
const { createRequestGuard } = require('../../../web/shared/request-guard');

function fixture({ from = 'm-rules', secure = true } = {}) {
  I18N.setLang('en-US');
  const nodes = new Map(), listeners = new Map(), messages = [], timers = new Map();
  const $ = id => {
    if (!nodes.has(id)) {
      const classes = new Set(id === '#' + from ? [] : ['hidden']);
      nodes.set(id, { hidden: false, dataset: {}, attrs: {}, isConnected: true, style: {}, value: id === '#m-my-seat' ? '4' : 'My draft',
        setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; }, getAttribute(k) { return this.attrs[k] ?? null; },
        classList: { contains: c => classes.has(c), toggle(c, add) { if (add) classes.add(c); else classes.delete(c); } },
        focus() { scope.document.activeElement = this; }, contentWindow: { postMessage: (data, origin) => messages.push({ data, origin }) } });
    }
    return nodes.get(id);
  };
  let writes = 0, entry;
  const trigger = { href: 'http://127.0.0.1:3614/ai-cast.html?from=mobile', isConnected: true, focus() { scope.focused = this; } };
  const state = { profileId: 'profile-A', setup: { seat: 4, nickname: 'Private draft' } };
  const original = state.setup;
  const guard = createRequestGuard({ profileId: state.profileId });
  const scope = { state, $, I18N, URL, Uint8Array, console, location: { origin: 'http://127.0.0.1:3614' },
    document: { documentElement: { dataset: { prefFont: 'lg', prefMotion: '0' } }, activeElement: null }, backStack: [{ kind: 'screen-setup' }, { kind: 'setup-board' }, { kind: 'screen-rules' }],
    history: { replaceState(value) { scope.historyValue = value; } }, flash: value => { scope.message = value; },
    getRequestGuard: () => guard, saveMobileSetupDraft() { writes++; }, showScreen(id) { scope.screen = id; ['m-rules', 'm-setup', 'm-boards', 'm-cast'].forEach(s => $('#' + s).classList.toggle('hidden', s !== id)); },
    trackOverlay(kind, close, opts) { entry = { kind, close, ...opts }; }, dismissTop() { if (entry.veto()) return null; entry.close(); return entry; },
    clearTimeout: id => timers.delete(id), setTimeout(fn) { const id = timers.size + 1; timers.set(id, fn); return id; },
    window: { AICast: Cast, crypto: secure ? { randomUUID: () => 'reference-ticket-0001' } : { getRandomValues: a => a.fill(7) },
      addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); } },
  };
  vm.createContext(scope);
  for (const name of ['writeMobileHistory', 'openMobileCast', 'closeMobileCastDom']) vm.runInContext(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n').exec(source)[0], scope);
  const send = (type, extra = {}) => listeners.get('message')?.({ origin: scope.location.origin, source: $('#m-cast-frame').contentWindow, data: { type, token: state.castReference.token }, ...extra });
  return { scope, $, nodes, listeners, timers, messages, trigger, original, send, get writes() { return writes; }, get entry() { return entry; } };
}

test('actual mobile register uses one app screen and returns to the same participation DOM/draft/seat/focus', () => {
  const f = fixture(); f.scope.openMobileCast(f.trigger);
  assert.equal(f.scope.screen, 'm-cast'); assert.equal(f.writes, 1); assert.equal(f.entry.kind, 'screen-cast');
  const url = new URL(f.$('#m-cast-frame').src, f.scope.location.origin);
  assert.equal(url.searchParams.get('lang'), 'en-US'); assert.equal(url.searchParams.get('font'), 'lg');
  assert.equal(url.searchParams.get('motion'), '0'); assert.ok(!url.href.includes('profile-A'));
  assert.equal(f.$('#m-cast-frame').hidden, true); f.send('ww-cast-ready'); assert.equal(f.$('#m-cast-frame').hidden, false);
  f.send('ww-cast-close'); assert.equal(f.scope.screen, 'm-rules'); assert.equal(f.scope.state.setup, f.original);
  assert.equal(f.$('#m-my-seat').value, '4'); assert.equal(f.scope.focused, f.trigger);
  assert.equal(f.listeners.size, 0); assert.equal(f.timers.size, 0); assert.equal(f.$('#m-cast-frame').src, 'about:blank');
});

test('iframe messages require exact origin, child window and nonce; detail Back closes only the detail', () => {
  const f = fixture(); f.scope.openMobileCast(f.trigger);
  for (const extra of [{ origin: 'https://evil.invalid' }, { source: {} }, { data: { type: 'ww-cast-close', token: 'another-reference' } }]) f.send('ww-cast-close', extra);
  assert.equal(f.scope.screen, 'm-cast'); f.send('ww-cast-detail', { data: { type: 'ww-cast-detail', token: f.scope.state.castReference.token, open: true } });
  assert.equal(f.entry.veto(), true); assert.equal(f.scope.screen, 'm-cast'); assert.equal(f.messages[0].data.type, 'ww-cast-dismiss-detail');
  f.send('ww-cast-detail', { data: { type: 'ww-cast-detail', token: f.scope.state.castReference.token, open: false } });
  assert.equal(f.entry.veto(), false); f.send('ww-cast-close'); assert.equal(f.scope.screen, 'm-rules');
});

test('loading timeout remains actionable; closed/old callbacks cannot repaint the next reading session', () => {
  const f = fixture({ secure: false }); f.scope.openMobileCast(f.trigger);
  assert.match(f.scope.state.castReference.token, /^[a-f0-9]{32}$/); const late = [...f.timers.values()][0];
  late(); assert.equal(f.$('#m-cast-retry').hidden, false); assert.match(f.$('#m-cast-loading').textContent, /Retry or go back/);
  const oldMessage = f.listeners.get('message'); f.scope.closeMobileCastDom(); f.scope.openMobileCast(f.trigger);
  const token = f.scope.state.castReference.token;
  oldMessage({ origin: f.scope.location.origin, source: f.$('#m-cast-frame').contentWindow, data: { type: 'ww-cast-close', token } });
  late(); assert.equal(f.scope.screen, 'm-cast'); assert.equal(f.$('#m-cast-retry').hidden, true); f.scope.closeMobileCastDom();
});

test('foreign profile change returns to lobby, preserves the old draft and removes stale setup-return layers', () => {
  const f = fixture(); f.scope.openMobileCast(f.trigger); f.scope.state.profileId = 'profile-B'; f.send('ww-cast-close');
  assert.equal(f.scope.screen, 'm-boards'); assert.equal(f.scope.state.profileId, 'profile-B'); assert.equal(f.scope.state.setup, f.original);
  assert.equal(f.scope.backStack.length, 0); assert.match(f.scope.message, /another window/); assert.equal(f.scope.focused, undefined);
});

test('A → B → A invalidates the old setup return even when its profile id matches again', () => {
  const f = fixture(); f.scope.openMobileCast(f.trigger);
  f.scope.getRequestGuard().setCurrent('profile-B'); f.scope.getRequestGuard().setCurrent('profile-A');
  f.send('ww-cast-close'); assert.equal(f.scope.screen, 'm-boards'); assert.equal(f.scope.backStack.length, 0);
  assert.equal(f.scope.state.setup, f.original);
});

test('mobile source wires both entry links without new tabs and includes the cast screen in the one screen/return registry', () => {
  const html = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'm', 'index.html'), 'utf8');
  const links = [...html.matchAll(/<a[^>]*data-mobile-cast[^>]*>/g)].map(m => m[0]);
  assert.equal(links.length, 2); links.forEach(link => assert.ok(!link.includes('target="_blank"')));
  assert.ok(source.includes("if (kind === 'screen-cast')"));
  assert.ok(source.includes("$('#m-cast-back').addEventListener('click', () => { dismissTop(); })"));
  const css = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'shared', 'nocturne.css'), 'utf8');
  assert.match(css, /\.cast-page #cast-search\s*\{[^}]*min-height:\s*48px;[^}]*flex-shrink:\s*0;/,
    'Guest search must override generic input specificity at landscape widths as well as small screens');
});
