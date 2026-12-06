'use strict';
// Execute actual production layout controls; browser QA verifies rendered geometry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const desktop = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const impl = name => new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(desktop)?.[0] || (() => { throw Error(name); })();
function fixture(width = 1280) {
  const ids = new Map(); let scope;
  const node = () => {
    const classes = new Set(); return { dataset: {}, attrs: {}, children: [], handlers: {}, hidden: false,
      classList: { add(...c) { c.forEach(x => classes.add(x)); }, remove(...c) { c.forEach(x => classes.delete(x)); }, contains(c) { return classes.has(c); },
        toggle(c, on = !classes.has(c)) { if (on) classes.add(c); else classes.delete(c); return !!on; } },
      appendChild(c) { this.children.push(c); }, setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(k, fn) { this.handlers[k] = fn; }, focus() { scope.document.activeElement = this; }, click() { this.handlers.click?.(); } };
  };
  const $ = id => { if (!ids.has(id)) ids.set(id, node()); return ids.get(id); };
  ids.set('#btn-seats-toggle', null);
  const lookup = id => ids.has(id) && ids.get(id) === null ? null : $(id);
  scope = { state: { godMode: true, godToolsOpen: false, notesCollapsed: false, view: { pending: { pendingId: 'human-A' } } },
    document: { activeElement: null, querySelector: () => null }, $: lookup, lb: () => node(),
    matchMedia: query => ({ matches: width >= Number(/min-width: (\d+)/.exec(query)[1]) }), renderNotesList() {}, closeModal() {} };
  scope.window = scope; vm.createContext(scope);
  const host = $('.game-top .top-actions'); host.appendChild = n => { host.children.push(n); ids.set('#' + n.id, n); };
  vm.runInContext(['notesDocked', 'applySeatsMode', 'applyNotesMode', 'toggleNotesDrawer', 'syncGodTools', 'setGodToolsOpen'].map(impl).join('\n'), scope);
  vm.runInContext(/window\.__wwEscClose = \(\) => \{[\s\S]*?\r?\n};/.exec(desktop)[0], scope);
  return { scope, $, resize(w) { width = w; scope.applyNotesMode(); scope.applySeatsMode(); } };
}
test('hiding/reopening God tools preserves scope, pending identity, input and streams and restores focus', () => {
  const f = fixture(), s = f.scope, pending = s.state.view.pending;
  s.state.stream = { ticket: 'god-A' }; s.state.input = 'human draft';
  s.setGodToolsOpen(true); assert.equal(s.document.activeElement, f.$('#btn-god-hide'));
  assert.equal(f.$('#god-drawer').classList.contains('hidden'), false); assert.equal(f.$('#btn-god-tools').attrs['aria-expanded'], 'true');
  s.setGodToolsOpen(false); assert.equal(s.state.godMode, true); assert.equal(s.state.view.pending, pending);
  assert.equal(s.state.input, 'human draft'); assert.equal(s.state.stream.ticket, 'god-A');
  assert.equal(s.document.activeElement, f.$('#btn-god-tools')); assert.equal(f.$('#god-drawer').classList.contains('hidden'), true);
  s.setGodToolsOpen(true); assert.equal(f.$('#screen-game').classList.contains('god-tools-open'), true);
});
test('tools cannot open outside God mode and exiting hides the entry and restores menu focus', () => {
  const f = fixture(), s = f.scope; s.state.godMode = false; s.setGodToolsOpen(true);
  assert.equal(s.state.godToolsOpen, false); assert.equal(f.$('#btn-god-tools').hidden, true); assert.equal(s.document.activeElement, f.$('#btn-gear'));
});
test('wide notes and tools share one column without altering the notes expansion preference', () => {
  const f = fixture(1440), s = f.scope; s.applyNotesMode(); assert.equal(f.$('#notes-drawer').classList.contains('hidden'), false);
  s.setGodToolsOpen(true); assert.equal(f.$('#notes-drawer').classList.contains('hidden'), true); assert.equal(s.state.notesCollapsed, false);
  s.setGodToolsOpen(false); assert.equal(f.$('#notes-drawer').classList.contains('hidden'), false);
  s.state.notesCollapsed = true; s.setGodToolsOpen(true); s.setGodToolsOpen(false); assert.equal(f.$('#notes-drawer').classList.contains('hidden'), true);
});
test('opening notes uses the same tools-state path but retains God scope in narrow and wide windows', () => {
  for (const w of [1024, 1440]) {
    const f = fixture(w), s = f.scope; s.state.notesCollapsed = true; s.setGodToolsOpen(true); s.toggleNotesDrawer();
    assert.equal(s.state.godMode, true); assert.equal(s.state.godToolsOpen, false); assert.equal(f.$('#god-drawer').classList.contains('hidden'), true);
    assert.equal(f.$('#notes-drawer').classList.contains('hidden'), false); assert.equal(f.$('#btn-god-tools').attrs['aria-expanded'], 'false');
  }
});
test('narrow tools fold seats into the existing drawer and resizing/closing restores layout without duplicate controls', () => {
  const f = fixture(1280), s = f.scope; s.applySeatsMode(); assert.equal(f.$('#btn-seats-toggle').hidden, true);
  s.setGodToolsOpen(true); assert.equal(f.$('#btn-seats-toggle').hidden, false); assert.equal(f.$('#left-col').inert, true);
  f.$('#btn-seats-toggle').click(); assert.equal(f.$('#left-col').inert, false); assert.equal(f.$('#screen-game').classList.contains('seats-open'), true);
  f.resize(1440); assert.equal(f.$('#btn-seats-toggle').hidden, true); assert.equal(f.$('#left-col').inert, false);
  assert.equal(f.$('#screen-game').classList.contains('seats-open'), false);
  f.resize(1024); assert.equal(f.$('#btn-seats-toggle').hidden, false); s.setGodToolsOpen(false);
  assert.equal(f.$('#btn-seats-toggle').hidden, true); assert.equal(f.$('#left-col').inert, false);
  assert.equal(f.$('.game-top .top-actions').children.length, 1);
});
test('Escape dismisses child and seats before tools and never exits God view', () => {
  const f = fixture(), s = f.scope; s.setGodToolsOpen(true); let childClosed = 0;
  f.$('#modal-root').children.push({}); s.state.modalDismiss = () => { childClosed++; f.$('#modal-root').children = []; };
  assert.equal(s.__wwEscClose(), true); assert.equal(childClosed, 1); assert.equal(s.state.godToolsOpen, true);
  f.$('#btn-seats-toggle').click(); s.__wwEscClose(); assert.equal(f.$('#screen-game').classList.contains('seats-open'), false);
  assert.equal(s.state.godToolsOpen, true); s.__wwEscClose(); assert.equal(s.state.godToolsOpen, false); assert.equal(s.state.godMode, true);
  f.$('#notes-drawer').classList.add('hidden'); assert.equal(s.__wwEscClose(), false);
});
