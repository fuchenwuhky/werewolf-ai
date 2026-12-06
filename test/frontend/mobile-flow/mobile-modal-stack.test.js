'use strict';
// Execute the production overlay functions with an event-capable DOM fixture.
// Focus/visibility dimensions still require the real-browser checks in the delivery log.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { impl } = require('../../helpers/helpers-mobile-notes');

function fixture() {
  let scope;
  function el(tag, className = '') {
    const node = { tagName: tag.toUpperCase(), className, children: [], handlers: {}, attrs: {}, inert: false, isConnected: true, tabIndex: ['button', 'input'].includes(tag) ? 0 : -1,
      appendChild(child) { this.children.push(child); return child; },
      append(...children) { this.children.push(...children); },
      contains(target) { return target === this || this.children.some(child => child.contains(target)); },
      matches() { return ['INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName); },
      setAttribute(key, value) { this.attrs[key] = String(value); },
      addEventListener(event, fn) { this.handlers[event] = fn; },
      getClientRects() { return this.hidden ? [] : [{}]; }, closest() { return null; }, focus() { scope.document.activeElement = this; },
      querySelectorAll(selector) {
        const tags = selector.split(',').map(x => x.trim());
        return this.children.flatMap(child => [child, ...child.querySelectorAll(selector)]).filter(n => tags.includes(n.tagName.toLowerCase()));
      }, querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    };
    Object.defineProperty(node, 'innerHTML', { set() { this.children = []; } });
    Object.defineProperty(node, 'firstChild', { get() { return this.children[0] || null; } });
    return node;
  }
  const root = el('div'), parent = el('div'); parent.appendChild(el('div', 'm-sheet'));
  let forgotten = 0, locks = 0, nextTimer = 0; const timers = new Map();
  scope = { state: {}, document: { activeElement: null, createTextNode(text) { const node = el('text'); node.textContent = text; return node; } }, el,
    WWIcons: { plainLabel: text => text }, ico: () => '', I18N: { bind(node, key, vars, attr) { if (attr) node.setAttribute(attr, key); } },
    $: selector => selector === '#m-modal' ? root : parent,
    overlayAlive: kind => kind === 'sheet' ? !!parent.children.length : !!root.children.length,
    syncLayerScrollLock() { locks++; }, forgetOverlayDirty() { forgotten++; },
    setTimeout(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearTimeout(id) { timers.delete(id); },
    history: { state: null, pushState(value) { this.state = value; }, replaceState(value) { this.state = value; } },
  };
  scope.window = scope;
  scope.sheetDismiss = () => scope.dismissTop();
  vm.createContext(scope);
  vm.runInContext('const backStack=[]; let overlayReplaceNext=false; let modalTeardown=null, modalReturnFocus=null, sheetViewportCleanup=null, sheetReturnFocus=null, sheetTeardown=null;\n' +
    ['writeMobileHistory', 'runModalTeardown', 'closeModalDom', 'trackOverlay', 'dropTopOverlay', 'closeModalTop', 'dismissTop', 'openModal', 'runSheetTeardown', 'closeSheetDom', 'openSheet'].map(impl).join('\n') +
    '\nfunction stackDepth(){return backStack.length;}', scope);
  const content = () => { const wrap = el('div', 'fixture'), heading = el('h2'), first = el('button'), last = el('button'); wrap.appendChild(heading); wrap.appendChild(first); wrap.appendChild(last); return { wrap, heading, first, last }; };
  return { scope, root, parent, content, timers, flush() { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
    get modal() { return root.children[0]?.children[0]; }, get forgotten() { return forgotten; }, get locks() { return locks; } };
}

test('child modal has dialog semantics, starts on heading and keeps Tab/Shift-Tab away from parent', () => {
  const f = fixture(), { wrap, heading, first, last } = f.content(); f.scope.openModal(wrap);
  assert.equal(f.modal.attrs.role, 'dialog'); assert.equal(f.modal.attrs['aria-modal'], 'true');
  assert.equal(f.modal.attrs['aria-labelledby'], heading.id); assert.equal(f.scope.document.activeElement, heading); assert.equal(f.parent.inert, true);
  let prevented = 0;
  const tab = shiftKey => f.modal.handlers.keydown({ key: 'Tab', shiftKey, preventDefault() { prevented++; } });
  tab(false); assert.equal(f.scope.document.activeElement, first);
  last.focus(); tab(false); assert.equal(f.scope.document.activeElement, first);
  first.focus(); tab(true); assert.equal(f.scope.document.activeElement, last);
  assert.equal(prevented, 3);
  first.disabled = true; last.disabled = true; tab(false); assert.equal(f.scope.document.activeElement, heading);
  f.scope.closeModalTop(); assert.equal(f.parent.inert, false); assert.equal(f.forgotten, 0); assert.equal(f.scope.stackDepth(), 0);
});

test('button events cannot bypass draft veto; dismissal/replacement tears down one modal and preserves parent state', () => {
  const f = fixture(); let veto = true, teardown = 0;
  f.scope.openModal(f.content().wrap, { vetoClose: () => veto, onTeardown: () => { teardown++; } });
  f.scope.closeModalTop({ type: 'click' }); assert.equal(f.scope.stackDepth(), 1); assert.equal(teardown, 0);
  f.scope.dismissTop(); assert.equal(f.scope.stackDepth(), 1); assert.equal(f.parent.inert, true);
  f.scope.openModal(f.content().wrap, { vetoClose: () => veto, onTeardown: () => { teardown++; } });
  assert.equal(f.scope.stackDepth(), 1); assert.equal(teardown, 1); assert.equal(f.parent.inert, true);
  veto = false; f.scope.dismissTop(); assert.equal(teardown, 2); assert.equal(f.scope.stackDepth(), 0); assert.equal(f.parent.inert, false); assert.equal(f.forgotten, 0);
  f.scope.openModal(f.content().wrap, { vetoClose: () => true });
  f.scope.closeModalTop(true); assert.equal(f.scope.stackDepth(), 0); assert.equal(f.parent.inert, false); assert.ok(f.locks > 0);
});

test('bottom sheet has dialog semantics, initial heading focus and a real Tab boundary', () => {
  const f = fixture(); f.parent.children = [];
  const origin = f.content().first; origin.focus();
  const { wrap, first, last } = f.content(), sheet = f.scope.openSheet('Players', wrap);
  const title = sheet.children[0].children[0], close = sheet.children[0].children[1];
  assert.equal(sheet.attrs.role, 'dialog'); assert.equal(sheet.attrs['aria-modal'], 'true');
  assert.equal(sheet.attrs['aria-labelledby'], title.id); assert.equal(f.scope.document.activeElement, title);
  let prevented = 0;
  const tab = shiftKey => sheet.handlers.keydown({ key: 'Tab', shiftKey, preventDefault() { prevented++; } });
  tab(false); assert.equal(f.scope.document.activeElement, close);
  last.focus(); tab(false); assert.equal(f.scope.document.activeElement, close);
  close.focus(); tab(true); assert.equal(f.scope.document.activeElement, last);
  close.disabled = first.disabled = last.disabled = true; tab(false); assert.equal(f.scope.document.activeElement, title);
  assert.equal(prevented, 4);
  f.scope.dismissTop(); assert.equal(f.scope.document.activeElement, origin); assert.equal(f.scope.stackDepth(), 0);
});

test('sheet replacement retains original trigger, veto remains effective and detached trigger is not focused', () => {
  const f = fixture(); f.parent.children = [];
  const origin = f.content().first; origin.focus(); let dirty = true, cleaned = 0;
  f.scope.openSheet('First', f.content().wrap, null, { onTeardown() { cleaned++; } });
  f.scope.openSheet('Second', f.content().wrap, null, { vetoClose: () => dirty, onTeardown() { cleaned++; } });
  assert.equal(f.scope.stackDepth(), 1); assert.equal(cleaned, 1);
  f.scope.dismissTop(); assert.equal(f.scope.stackDepth(), 1); assert.equal(cleaned, 1);
  origin.isConnected = false; dirty = false; f.scope.dismissTop(); assert.equal(cleaned, 2);
  assert.notEqual(f.scope.document.activeElement, origin); assert.equal(f.scope.stackDepth(), 0);
});

test('keyboard compensation never scrolls a history button and cancels stale focused-field work', () => {
  for (const scenario of ['current', 'blur', 'inert', 'detached', 'closed', 'replaced']) {
    const f = fixture(); f.parent.children = [];
    const { wrap, first, last } = f.content(), input = f.scope.el('textarea'); wrap.appendChild(input);
    let scrolled = 0; first.scrollIntoView = input.scrollIntoView = () => { scrolled++; };
    const sheet = f.scope.openSheet('History', wrap);
    first.focus(); sheet.handlers.focusin(); assert.equal(f.timers.size, 0, 'Returning to a history button must not schedule a scroll');
    input.focus(); sheet.handlers.focusin(); assert.equal(f.timers.size, 1);
    if (scenario === 'blur') last.focus();
    else if (scenario === 'inert') f.parent.inert = true;
    else if (scenario === 'detached') input.isConnected = false;
    else if (scenario === 'closed') f.scope.dismissTop();
    else if (scenario === 'replaced') f.scope.openSheet('Replacement', f.content().wrap);
    f.flush(); assert.equal(scrolled, scenario === 'current' ? 1 : 0, scenario);
    assert.equal(f.timers.size, 0);
  }
});

test('center modal restores its original trigger after close or replacement, without losing parent-sheet state', () => {
  for (const replace of [false, true]) {
    const f=fixture(), origin=f.content().first; origin.focus();
    f.scope.openModal(f.content().wrap);
    if(replace)f.scope.openModal(f.content().wrap);
    f.scope.dismissTop();
    assert.equal(f.scope.document.activeElement,origin);assert.equal(f.parent.inert,false);
    assert.equal(f.scope.stackDepth(),0);
  }
});

test('center modal never restores focus to a detached, hidden, inert or disabled trigger', () => {
  for(const kind of ['detached','hidden','inert','disabled']){
    const f=fixture(),origin=f.content().first;origin.focus();f.scope.openModal(f.content().wrap);
    if(kind==='detached')origin.isConnected=false;
    else if(kind==='disabled')origin.disabled=true;
    else origin.closest=()=>({});
    const title=f.scope.document.activeElement;f.scope.closeModalTop();
    assert.equal(f.scope.document.activeElement,title,kind);
  }
});
