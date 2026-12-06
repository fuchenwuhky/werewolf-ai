'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
const impl = name => new RegExp(`function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)[0];
function fixture() {
  const nodes = new Map();
  function el(tag, className = '', text = '') {
    const e = { tag, className, textContent: text, dataset: {}, attrs: {}, children: [], listeners: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      appendChild(c) { this.children.push(c); c.parentElement = this; if (c.id) nodes.set('#' + c.id, c); return c; },
      insertBefore(c) { this.children.unshift(c); c.parentElement = this; },
      querySelector(selector) { return this.children.find(c => c.className.split(' ').includes(selector.slice(1))) || null; },
      addEventListener(k, fn) { this.listeners[k] = fn; } };
    return e;
  }
  const dlg = el('div'), keys = { querySelectorAll: () => [], querySelector: () => null };
  nodes.set('#m-dialog', dlg); nodes.set('#m-keys', keys);
  const visits = [];
  const scope = { actionState: {}, $: s => nodes.get(s), el, elText: el, escapeHtml: s => s,
    icoLabel: (_, text) => text, setGameTab: tab => visits.push(tab), setKeyEnabled() {},
    window: { WWGameLocale: { seatName: seat => `Seat ${seat}` } },
    I18N: { t: k => ({ 'game.selected': 'Selected', 'game.notSelected': 'Not selected', 'game.goPlayers': 'Choose player' }[k]), getLocale: () => 'en-US' } };
  vm.createContext(scope); vm.runInContext(impl('markNeedTarget') + impl('setTarget'), scope);
  return { scope, dlg, nodes, visits };
}
test('production target preview keeps separate label and value nodes with accessible updates', () => {
  const f = fixture(); f.scope.markNeedTarget({}, [2, 3], 'Choose a legal player');
  const selection = f.dlg.children[0].children[1], value = f.nodes.get('#m-dialog-seat');
  assert.equal(selection.children[0].textContent, 'Selected');
  assert.equal(value.textContent, 'Not selected'); assert.equal(selection.dataset.selected, 'false');
  assert.equal(value.attrs.role, 'status'); assert.equal(value.attrs['aria-live'], 'polite');
  f.scope.setTarget(3);
  assert.equal(value.textContent, 'Seat 3'); assert.equal(selection.dataset.selected, 'true');
  f.scope.setTarget(0);
  assert.equal(value.textContent, 'Not selected'); assert.equal(selection.dataset.selected, 'false');
});
test('production picker visits Players without submitting or changing the selected seat', () => {
  const f = fixture(); f.scope.markNeedTarget({}, [2, 3], 'Choose a legal player'); f.scope.setTarget(2);
  f.dlg.children[0].children[2].listeners.click();
  assert.deepEqual(f.visits, ['players']); assert.equal(f.scope.actionState.target, 2);
});
test('production target preview is idempotent and copies, rather than aliases, candidate seats', () => {
  const f = fixture(), candidates = [2, 3];
  f.scope.markNeedTarget({}, candidates, 'Choose'); candidates.push(4);
  assert.deepEqual(Array.from(f.scope.actionState.candidates), [2, 3]);
  f.scope.markNeedTarget({}, [2, 3], 'Choose'); assert.equal(f.dlg.children.length, 1);
});
