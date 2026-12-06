'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
function fixture(count = 3000) {
  const frames = [], listeners = new Map(), elements = [];
  const doc = { createElement(tag) {
    const n = { tag, ownerDocument: doc, children: [], dataset: {}, style: { scrollBehavior: 'smooth' }, handlers: {}, attrs: {}, scrollTop: 0,
      clientWidth: 390, clientHeight: 400, offsetHeight: 56, textContent: '',
      setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(k, fn) { this.handlers[k] = fn; }, removeEventListener(k) { delete this.handlers[k]; },
      appendChild(child) {
        if (child.tag === 'fragment') { [...child.children].forEach(c => this.appendChild(c)); return child; }
        child.remove(); this.children.push(child); child.parent = this; return child;
      },
      prepend(child) { child.remove(); this.children.unshift(child); child.parent = this; },
      after(child) { child.remove(); this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child); child.parent = this.parent; },
      remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } },
      replaceChildren(...xs) { [...this.children].forEach(c => c.remove()); xs.forEach(c => this.appendChild(c)); this.writes = (this.writes || 0) + 1; },
      querySelectorAll() { return this.children.flatMap(c => [c, ...c.querySelectorAll()]).filter(c => c.dataset.eventSeq); },
      getBoundingClientRect: () => ({ top: 0, bottom: 100 }), closest: () => n.locked ? n : null,
    };
    Object.defineProperties(n, { firstElementChild: { get: () => n.children[0] }, scrollHeight: { get: () => 10000 } });
    elements.push(n); return n;
  }, createDocumentFragment() { return doc.createElement('fragment'); } };
  let following = true, renders = 0, restored = [], disconnected = false, resize;
  const box = doc.createElement('flow'), events = new Map(Array.from({ length: count }, (_, i) => [i + 1, { seq: i + 1, type: 'speech', visibleTo: 'all', data: { text: 'Source ' + i } }]));
  const scope = { requestAnimationFrame: fn => frames.push(fn),
    addEventListener: (k, fn) => listeners.set(k, fn), removeEventListener: k => listeners.delete(k),
    ResizeObserver: class { constructor(fn) { resize = fn; } observe() {} disconnect() { disconnected = true; } },
    WWPublicHistoryUI: { timelineAnchor: () => ({ seq: '2965', offset: -12, scrollTop: box.scrollTop, pinned: following }),
      restoreTimelineAnchor: (_box, anchor) => { restored.push(anchor); box.scrollTop = anchor.pinned ? 10000 : anchor.scrollTop; } },
  };
  scope.window = scope; vm.createContext(scope); vm.runInContext(fs.readFileSync(require.resolve('../../../web/shared/timeline-reader'), 'utf8'), scope);
  const state = { view: { me: { seat: 1 } }, roleRevealed: true };
  const reader = scope.WWTimelineReader.create(box, { I18N: { t: (key, vars) => key + JSON.stringify(vars || {}) }, getEvents: () => events,
    canShow: e => scope.WWTimelineReader.canShow(e, state), render: e => { renders++; const n = doc.createElement('event'); n.dataset.eventSeq = String(e.seq); return n; },
    onNavigate: value => { following = value; } });
  return { box, events, reader, scope, state, elements, frames, listeners, doc, resize: () => resize(), setFollowing: value => { following = value; },
    get renders() { return renders; }, get restored() { return restored; }, get disconnected() { return disconnected; },
    paint: () => { reader.begin(following); reader.end(); }, click: action => elements.find(n => n.dataset.timelineAction === action).handlers.click(),
  };
}
test('3000 complete records mount only the final bounded segment without mutating the source cache', () => {
  const f = fixture(), saved = JSON.stringify([...f.events]); f.paint();
  assert.equal(f.renders, 40); assert.equal(f.box.querySelectorAll().length, 40);
  assert.equal(f.reader.snapshot().total, 3000); assert.equal(f.reader.snapshot().start, 2960);
  assert.equal(JSON.stringify([...f.events]), saved);
});
test('every earlier segment remains reachable by real navigation; latest returns to the tail', () => {
  const f = fixture(); f.paint(); const visited = new Set(f.box.querySelectorAll().map(n => +n.dataset.eventSeq));
  while (f.reader.snapshot().start) { f.click('earlier'); f.box.querySelectorAll().forEach(n => visited.add(+n.dataset.eventSeq)); assert.ok(f.box.querySelectorAll().length <= 80); }
  assert.equal(visited.size, 3000); assert.equal(f.box.querySelectorAll()[0].dataset.eventSeq, '1');
  f.click('later'); assert.equal(f.box.querySelectorAll()[0].dataset.eventSeq, '81');
  f.click('latest'); assert.equal(f.box.querySelectorAll().at(-1).dataset.eventSeq, '3000'); assert.equal(f.reader.snapshot().following, true);
});
test('idle frames do not remount rows, rerender events or lose focused node identity', () => {
  const f = fixture(); f.paint(); const original = f.box.querySelectorAll(), writes = f.elements.find(n => n.className === 'timeline-segment').writes;
  f.paint(); assert.deepEqual(f.box.querySelectorAll(), original); assert.equal(f.renders, 40);
  assert.equal(f.elements.find(n => n.className === 'timeline-segment').writes, writes);
});
test('incoming records do not drag an earlier reader to the tail or detach their rows', () => {
  const f = fixture(); f.paint(); f.click('earlier'); const before = f.box.querySelectorAll();
  f.reader.begin(false); f.events.set(3001, { seq: 3001, type: 'speech', visibleTo: 'all' }); f.reader.changed(); f.reader.end();
  assert.deepEqual(f.box.querySelectorAll(), before); assert.equal(f.reader.snapshot().start, 2880); assert.equal(f.reader.snapshot().total, 3001);
  f.click('latest'); assert.equal(f.box.querySelectorAll().at(-1).dataset.eventSeq, '3001');
});
test('arbitrary rebase anchors can reveal the correct segment without discarding any records', () => {
  const f = fixture(); f.paint(); assert.equal(f.reader.reveal(1501), true);
  assert.ok(f.box.querySelectorAll().some(n => n.dataset.eventSeq === '1501')); assert.equal(f.events.size, 3000);
  assert.equal(f.reader.reveal(1501), false); assert.equal(f.reader.reveal(9999), false);
});
test('reveal and locale repaint touch only the selected segment and include newly revealable private events', () => {
  const f = fixture(); f.state.roleRevealed = false; f.events.set(3001, { seq: 3001, type: 'speech', visibleTo: [1] }); f.paint();
  assert.equal(f.reader.snapshot().total, 3000); f.state.roleRevealed = true; const before = f.renders; f.reader.repaint();
  assert.equal(f.reader.snapshot().total, 3001); assert.equal(f.renders - before, 41);
  f.events.set(3002, { seq: 3002, type: 'speech', visibleTo: [2] }); f.events.set(3003, { seq: 3003, type: 'speech', visibleTo: 'god' }); f.reader.repaint();
  assert.equal(f.reader.snapshot().total, 3001); assert.ok(f.box.querySelectorAll().length <= 80);
});
test('unreleased night events are absent until the host explicitly records them; no renderer drives the queue', () => {
  const f = fixture(); f.paint(); const e = { seq: 3001, type: 'night_step', visibleTo: 'all' };
  assert.equal(f.reader.snapshot().total, 3000); f.events.set(e.seq, e); f.reader.changed(); f.frames.shift()();
  assert.equal(f.reader.snapshot().total, 3001); assert.equal(f.box.querySelectorAll().at(-1).dataset.eventSeq, '3001');
});
test('an inert game keeps an open display editor row mounted while the tail crosses a segment boundary', () => {
  const f = fixture(240); f.paint(); const node = f.box.querySelectorAll()[0]; f.box.locked = true;
  f.reader.begin(true); f.events.set(241, { seq: 241, type: 'speech', visibleTo: 'all' }); f.reader.changed(); f.reader.end();
  assert.equal(f.box.querySelectorAll()[0], node); assert.equal(f.reader.snapshot().start, 160);
  f.box.locked = false; f.click('latest'); assert.equal(f.box.querySelectorAll()[0].dataset.eventSeq, '241');
});
test('dispose removes its registry and scheduled work cannot revive an old game', () => {
  const f = fixture(); f.paint(); f.reader.changed();
  const host = mobileNotes(), s = host.scope; let viewportDisposed = false;
  s.state.timelineReader = f.reader; s.state.timelineViewport = { dispose: () => { viewportDisposed = true; } };
  s.state.displayedEvents = f.events; s.getGameViewSync = () => ({ invalidate() {} });
  s.$ = () => s.el('div'); s.roleRevealController = null; s.backStack = [];
  for (const fn of ['persistGameHandle', 'showScreen', 'setGameTab', 'trackOverlay', 'initAnnotations']) s[fn] = () => {};
  s.startPolling = () => { assert.equal(s.state.timelineReader, null); assert.equal(s.state.timelineViewport, null); assert.equal(s.state.displayedEvents.size, 0); };
  vm.runInContext(impl('enterGame'), s); s.enterGame(); f.frames.shift()();
  assert.equal(f.scope.WWTimelineReader.get(f.box), undefined); assert.equal(f.box.querySelectorAll().length, 0);
  assert.equal(viewportDisposed, true);
});
test('viewport changes restore the pre-layout reading anchor and follow state, then remove all observers on disposal', () => {
  const f = fixture(); f.paint(); f.setFollowing(false); f.box.scrollTop = 1234;
  const watch = f.scope.WWTimelineReader.watchViewport(f.box, { isFollowing: () => false });
  assert.equal(watch.isResizing(), false);
  f.box.clientWidth = 320; f.box.scrollTop = 4500; f.box.handlers.scroll(); f.resize();
  assert.equal(f.box.scrollTop, 1234); assert.equal(f.restored.at(-1).pinned, false);
  assert.equal(watch.isResizing(), false);
  watch.dispose(); assert.equal(f.disconnected, true); assert.equal(f.listeners.has('resize'), false); assert.equal(f.box.handlers.scroll, undefined);
});
