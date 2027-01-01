'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../web/shared/request-guard');
const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const impl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\r?\\n`).exec(desktop)?.[0]
  || (() => { throw Error(`Missing desktop function ${name}`); })();
const tick = () => new Promise(resolve => setImmediate(resolve));
const event = (seq, text = '原始证词', englishText = 'This is only my suspicion.') => ({ seq, day: 1, phase: 'sheriff', type: 'speech', actor: 2, text,
  presentation: { kind: 'speech', englishText, englishLabel: 'Seat 2 · Sheriff speech', needsTranslation: !englishText } });
function fixture(api) {
  const f = mobileNotes({ locale: 'en-US', api }); f.state.profileId = 'owner-A';
  const guard = createRequestGuard({ profileId: 'owner-A' }); f.scope.getRequestGuard = () => guard;
  f.scope.$ = () => ({ dataset: { view: 'history' } });
  f.scope.openModal = (wrap, options) => { f.result.modal = wrap; f.result.modalOptions = options; return wrap; };
  f.scope.closeModal = () => f.result.modalOptions.onTeardown();
  f.scope.openProfileManager = () => { throw Error('Not a history-page return'); };
  for (const name of ['historyPager', 'openPcHistory', 'pcWinnerText', 'pcGameRow', 'fillPcGames']) vm.runInContext(impl(name), f.scope);
  f.scope.statsLine = () => f.scope.I18N.getLang() === 'en' ? 'One mock match' : '一场试玩';
  f.scope.WWPresentation = { stats: () => f.scope.el('div') };
  f.scope.SessionModel = { canStart: () => false };
  return { ...f, guard, open: () => f.scope.openPcHistory('archive-A'),
    rows: () => f.nodes.find(n => n.id === 'pc-history-list').children.filter(n => n.tag === 'article'),
    more: () => f.nodes.find(n => n.id === 'pc-history-more-box').children.find(n => n.id === 'pc-history-more') };
}
test('desktop uses the shared public projection, 100-row cursor paging and in-place locale bindings', async () => {
  const calls = []; let release;
  const f = fixture(async (_method, url) => { calls.push(url); return calls.length === 1 ? { rows: [event(1), event(3)], total: 4, hasMore: true, nextAfter: 3 }
    : new Promise(resolve => { release = resolve; }); });
  await f.open(); assert.equal(f.rows().length, 2); assert.ok(calls[0].endsWith('limit=100&displayLocale=en-US'));
  const first = f.rows()[0]; assert.ok(first.cls.startsWith('pc-row pc-hist-row'));
  assert.equal(first.children[1].textContent, 'This is only my suspicion.');
  f.more().click(); f.more().click(); assert.equal(calls.length, 2); assert.ok(calls[1].endsWith('&after=3'));
  release({ rows: [event(3), event(5)], total: 2, hasMore: false, nextAfter: 5 }); await tick();
  assert.deepEqual(f.rows().map(row => row.dataset.eventSeq), [1, 3, 5]);
  f.setLocale('zh-CN'); assert.equal(first.children[1].textContent, '原始证词');
  f.setLocale('en-US'); assert.equal(f.rows()[0], first); assert.equal(calls.length, 2);
  assert.equal(/\p{Script=Han}/u.test(f.nodes.filter(n => n.attrs['data-i18n']).map(n => n.textContent).join('')), false);
});
test('ISS-C05-05 桌面历史弹层用量行显示本局四计数（onUsage 不被 historyPager 丢弃）', async () => {
  const usage = { calls: 4, promptTokens: 122666, cachedTokens: 56704, completionTokens: 26714 };
  const lineOf = f => f.nodes.find(n => String(n.cls || '').split(/\s+/).includes('pc-history-usage'));
  const f = fixture(async () => ({ rows: [event(1)], total: 1, hasMore: false, nextAfter: 1, usageStats: usage }));
  await f.open();
  const line = lineOf(f);
  assert.ok(line, '桌面历史弹层必须渲染用量行节点');
  assert.equal(line.hidden, false, '收到 usageStats 后用量行必须显示');
  assert.equal(line.textContent, f.scope.I18N.t('review.usageSummary', { calls: 4, input: 122666, cached: 56704, output: 26714 }));
  const empty = fixture(async () => ({ rows: [event(1)], total: 1, hasMore: false, nextAfter: 1 }));
  await empty.open();
  const blank = lineOf(empty);
  assert.ok(blank, '无用量时用量行节点仍在（保持隐藏，不占位）');
  assert.equal(blank.hidden, true, '没有 usageStats 时用量行保持隐藏');
});
test('desktop close, detachment and A → B → A discard late pages without leaving an actionable retry', async () => {
  for (const scenario of ['closed', 'detached', 'epoch']) {
    let release; const f = fixture(async () => new Promise(resolve => { release = resolve; }));
    const pending = f.open();
    if (scenario === 'closed') f.result.modalOptions.onTeardown();
    else if (scenario === 'detached') f.nodes.find(n => n.id === 'pc-history-list').isConnected = false;
    else { f.guard.setCurrent('owner-B'); f.guard.setCurrent('owner-A'); }
    release({ rows: [event(1)], total: 1, hasMore: false, nextAfter: 1 }); await pending;
    assert.equal(f.rows().length, 0, scenario); assert.equal(f.more(), undefined, scenario);
  }
});
test('history opened from the independent player page returns there without reopening the obsolete manager modal', async () => {
  const f = fixture(async () => ({ rows: [], total: 0, hasMore: false, nextAfter: 0 }));
  f.scope.$ = () => ({ dataset: { view: 'player' } });
  await f.open(); f.label('common.close').click();
  assert.equal(f.rows().length, 0);
});
test('actual desktop API forwards preview cancellation without serializing signal or changing old requests', async () => {
  const f = fixture(async () => {}), controller = new AbortController(); let init;
  f.scope.fetch = async (_url, options) => {
    init = options;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true }));
  };
  f.scope.WWHttpRequest = require('../../../web/shared/http-request').create({ fetch: (...args) => f.scope.fetch(...args) });
  vm.runInContext(impl('api'), f.scope);
  const pending = f.scope.api('POST', '/preview', { confirmPaid: true }, { signal: controller.signal });
  await tick();
  assert.notEqual(init.signal, controller.signal); assert.equal(init.signal.aborted, false); assert.equal(init.body, '{"confirmPaid":true}');
  const signal = init.signal;
  controller.abort(); await assert.rejects(pending, error => error.name === 'AbortError' && error.errorCode === 'FRONTEND_REQUEST_CANCELLED');
  assert.equal(signal.aborted, true);
  f.scope.fetch = async (_url, options) => { init = options; return { ok: true, json: async () => ({ ok: true }) }; };
  assert.equal((await f.scope.api('GET', '/history')).ok, true); assert.equal(init.signal.aborted, false); assert.equal(init.body, undefined);
});
test('desktop errors preserve read content, retry at the same cursor, and never expose Chinese server errors in English', async () => {
  let count = 0; const f = fixture(async () => {
    count++; if (count === 1 || count === 3) throw Error('磁盘读取失败');
    return count === 2 ? { rows: [event(1)], total: 2, hasMore: true, nextAfter: 1 } : { rows: [event(2)], total: 1, hasMore: false, nextAfter: 2 };
  });
  await f.open(); assert.equal(f.rows().length, 0); f.more().click(); await tick(); assert.equal(f.rows().length, 1);
  const first = f.rows()[0]; f.more().click(); await tick(); assert.equal(f.rows()[0], first); assert.equal(f.more().textContent, 'Retry');
  const errors = f.nodes.find(n => n.id === 'pc-history-more-box').children.map(n => n.textContent).join('');
  assert.equal(/\p{Script=Han}/u.test(errors), false);
  f.more().click(); await tick(); assert.equal(f.rows().length, 2);
});
test('shared history action updates only presentation and preserves source, row identity and all previously read events', async () => {
  const original = event(5, '我声称预言家', ''); let edit;
  const f = fixture(async () => ({ rows: [original], total: 1, hasMore: false, nextAfter: 5 }));
  f.scope.openHistoryTranslation = options => { edit = options; }; await f.open();
  const row = f.rows()[0]; row.children.at(-1).click(); assert.equal(edit.pid, 'owner-A'); assert.equal(edit.seq, 5);
  assert.equal(row.children[1].textContent, f.scope.I18N.t('history.needsTranslation'));
  edit.onSaved({ translation: { text: 'I claim to be the Seer.', revision: 2 } });
  assert.equal(f.rows()[0], row); assert.equal(original.text, '我声称预言家'); assert.equal(row.children[1].textContent, 'I claim to be the Seer.');
  assert.equal(row.dataset.translationNeeded, 'false'); assert.equal(row.children.at(-1).textContent, 'Edit English version');
});
test('desktop history entry and record summaries localize success, empty, failure, unknown winner and long game IDs', () => {
  const f = fixture(async () => {}), box = f.scope.el('div');
  f.scope.fillPcGames(box, { stats: { ok: false, err: Error('中文故障') }, un: { ok: true, data: { rows: [] } },
    fin: { ok: true, data: { rows: [{ id: 'archive-' + 'a'.repeat(100), day: 1, phase: 'over', mock: true, winner: '未知中文' }], total: 6 } } });
  assert.equal(/\p{Script=Han}/u.test(f.nodes.map(n => n.textContent).join('')), false);
  const button = f.nodes.find(n => n.id?.startsWith('pc-history-')); assert.equal(button.textContent, 'History');
  assert.equal(f.scope.pcWinnerText('draw'), f.scope.I18N.t('profile.draw'));
  f.setLocale('zh-CN'); assert.equal(button.textContent, '历史'); f.setLocale('en-US'); assert.equal(button.textContent, 'History');
});

function hostFixture(omitOptions = false) {
  let context; const parents = [0, 1, 2].map(i => ({ hidden: false, inert: false, scrollTop: i === 1 ? 1337 : 0 }));
  const classes = new Set(); let titleId = 'active-modal-title', focused = 0, parentClosed = 0, childClosed = 0, dirty = false, veto = true;
  const focus = { isConnected: true, focus: () => { focused++; } }, title = {}, close = { focus() {} };
  const modal = { children: [...parents], isConnected: true, classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
    getAttribute: () => titleId, setAttribute: (_key, value) => { titleId = value; },
    querySelector: selector => selector.includes('h2') ? title : close,
    appendChild(node) { node.owner.children.shift(); this.children.push(node); node.remove = () => { this.children.splice(this.children.indexOf(node), 1); }; } };
  const state = { modalDismiss: () => {}, modalTeardown: () => { parentClosed++; }, noteDirty: () => false };
  const previous = { ...state };
  context = { state, document: { activeElement: focus }, I18N: { clear() {} }, window: { WWIcons: { mount() {} } } };
  vm.createContext(context); vm.runInContext(impl('historyEditorHost'), context);
  const host = context.historyEditorHost(modal), inner = { children: [{}, {}, {}], get firstChild() { return this.children[0]; } };
  inner.children.forEach(node => { node.owner = inner; });
  host.openModal(inner, omitOptions ? undefined : { onTeardown: () => { childClosed++; }, vetoClose: () => veto, isDirty: () => dirty });
  return { host, modal, state, parents, previous, classes, childCount: () => childClosed, parentCount: () => parentClosed, focusCount: () => focused,
    setVeto: value => { veto = value; }, setDirty: value => { dirty = value; }, title: () => titleId };
}
test('desktop conflict child without options can return to its intact editor', () => {
  const f = hostFixture(true); assert.ok(f.parents.every(p => p.hidden && p.inert));
  f.host.closeModalTop(); assert.equal(f.modal.children.length, 3); assert.equal(f.parentCount(), 0);
  assert.ok(f.parents.every(p => !p.hidden && !p.inert)); assert.equal(f.parents[1].scrollTop, 1337);
  assert.equal(f.state.noteDirty, f.previous.noteDirty); assert.equal(f.focusCount(), 1);
});

test('actual desktop editor host restores the same reader, scroll, focus and handlers; click events cannot bypass draft veto', () => {
  const f = hostFixture(); assert.ok(f.parents.every(p => p.hidden && p.inert)); assert.equal(f.modal.children.length, 6);
  assert.equal(f.parentCount(), 0); assert.equal(f.title(), 'history-editor-title');
  f.host.closeModalTop({ type: 'click' }); assert.equal(f.childCount(), 0); assert.equal(f.modal.children.length, 6);
  f.setDirty(true); assert.equal(f.state.noteDirty(), true); f.setVeto(false); f.parents[1].scrollTop = 0;
  f.host.closeModalTop(); assert.equal(f.childCount(), 1); assert.equal(f.parentCount(), 0); assert.equal(f.modal.children.length, 3);
  assert.ok(f.parents.every(p => !p.hidden && !p.inert)); assert.equal(f.parents[1].scrollTop, 1337);
  assert.equal(f.state.modalDismiss, f.previous.modalDismiss); assert.equal(f.state.modalTeardown, f.previous.modalTeardown);
  assert.equal(f.state.noteDirty, f.previous.noteDirty); assert.equal(f.title(), 'active-modal-title'); assert.equal(f.focusCount(), 1);
  f.host.closeModalTop(true); assert.equal(f.childCount(), 1);
});
test('replacing/closing a desktop editor tears down child and parent exactly once and never resurrects the old reader', () => {
  const f = hostFixture(), dispose = f.state.modalTeardown;
  dispose(); dispose(); f.host.closeModalTop(true);
  assert.equal(f.childCount(), 1); assert.equal(f.parentCount(), 1); assert.ok(f.parents.every(p => p.hidden)); assert.equal(f.focusCount(), 0);
});
