'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../web/shared/request-guard');
const tick = () => new Promise(resolve => setImmediate(resolve));
const page = (rows, total, more, nextAfter) => ({ rows, total, hasMore: more, nextAfter });
function fixture(api) {
  const f = mobileNotes({ locale: 'en-US', api }); f.state.profileId = 'profile-A';
  const guard = createRequestGuard({ profileId: 'profile-A' }); f.scope.getRequestGuard = () => guard;
  for (const name of ['historyPager', 'openPcHistory']) vm.runInContext(impl(name), f.scope);
  return { ...f, guard, open: () => f.scope.openPcHistory('archive-A'),
    rows: () => f.nodes.find(n => n.id === 'm-pc-history-list').children.filter(n => n.tag === 'article'),
    more: () => f.nodes.find(n => n.id === 'm-pc-history-more-box').children.find(n => n.id === 'm-pc-history-more') };
}
const row = (seq, original = '中文发言', translated = 'I follow the public evidence.') => ({ seq, day: 1, phase: 'sheriff', actor: 2, type: 'speech', text: original,
  presentation: { kind: 'speech', englishLabel: 'Seat 2 · Sheriff speech', englishText: translated, needsTranslation: !translated } });

test('actual mobile history paginates by nextAfter, deduplicates, disables duplicate requests and repaints language without erasing rows', async () => {
  const calls = []; let release;
  const f = fixture(async (_method, url) => { calls.push(url); return calls.length === 1 ? page([row(1), row(3)], 4, true, 3) : new Promise(resolve => { release = resolve; }); });
  await f.open(); assert.equal(f.rows().length, 2); assert.ok(calls[0].includes('displayLocale=en-US'));
  assert.equal(f.more().textContent, f.scope.I18N.t('history.more', { loaded: 2, remaining: 2 })); const more = f.more();
  more.click(); more.click(); assert.equal(calls.length, 2); assert.ok(calls[1].endsWith('&after=3'));
  release(page([row(3), row(5)], 2, false, 5)); await tick(); assert.equal(f.rows().length, 3);
  assert.deepEqual(f.rows().map(n => n.dataset.eventSeq), [1, 3, 5]);
  const first = f.rows()[0]; assert.ok(first.children[0].textContent.includes('Sheriff election')); assert.ok(first.children[1].textContent.startsWith('I follow'));
  f.setLocale('zh-CN'); assert.ok(first.children[1].textContent.includes('中文发言'));
  f.setLocale('en-US'); assert.equal(f.rows()[0], first); assert.equal(f.rows().length, 3); assert.equal(calls.length, 2);
  assert.ok(f.nodes.find(n => n.attrs['data-i18n'] === 'history.end').textContent.includes('3'));
});

test('ISS-C05-05 手机历史弹层同步展示本局聚合用量行，无用量时保持隐藏', async () => {
  const usage = { calls: 4, promptTokens: 122666, cachedTokens: 56704, completionTokens: 26714 };
  const lineOf = f => f.nodes.find(n => String(n.cls || '').split(/\s+/).includes('pc-history-usage'));
  const f = fixture(async () => ({ ...page([row(1)], 1, false, 1), usageStats: usage }));
  await f.open();
  const line = lineOf(f);
  assert.ok(line, '手机历史弹层必须渲染用量行节点');
  assert.equal(line.hidden, false, '收到 usageStats 后用量行必须显示');
  assert.equal(line.textContent, f.scope.I18N.t('review.usageSummary', { calls: 4, input: 122666, cached: 56704, output: 26714 }));
  const empty = fixture(async () => page([row(1)], 1, false, 1));
  await empty.open();
  const blank = lineOf(empty);
  assert.ok(blank, '无用量时用量行节点仍在（保持隐藏）');
  assert.equal(blank.hidden, true, '没有 usageStats 时用量行保持隐藏');
});

test('first-page retry removes the failed placeholder and continuation retry preserves already read content', async () => {
  let count = 0;
  const f = fixture(async () => { count++; if (count === 1 || count === 3) throw Error('offline'); return count === 2 ? page([row(1)], 2, true, 1) : page([row(2)], 1, false, 2); });
  await f.open(); assert.equal(f.rows().length, 0); f.more().click(); await tick(); assert.equal(f.rows().length, 1);
  assert.equal(f.nodes.find(n => n.id === 'm-pc-history-list').children.some(n => n.attrs['data-i18n'] === 'history.loadFailed'), false);
  const first = f.rows()[0]; f.more().click(); await tick(); assert.equal(f.rows()[0], first); assert.equal(f.more().textContent, 'Retry');
  f.more().click(); await tick(); assert.equal(f.rows().length, 2); assert.equal(f.rows()[0], first);
});

test('closed sheets and A → B → A epochs reject late historical responses and retries', async () => {
  for (const stale of ['closed', 'profile-epoch']) {
    let release, calls = 0; const f = fixture(async () => { calls++; return new Promise(resolve => { release = resolve; }); });
    const pending = f.open();
    if (stale === 'closed') f.result.options.onTeardown();
    else { f.guard.setCurrent('profile-B'); f.guard.setCurrent('profile-A'); }
    release(page([row(1)], 1, false, 1)); await pending;
    assert.equal(f.rows().length, 0, stale); assert.equal(f.more(), undefined); assert.equal(calls, 1);
  }
});

test('old Chinese speech remains untranslated visibly without exposing Chinese in English mode; shell, labels and original remain switchable', async () => {
  const f = fixture(async () => page([row(1, '我声称预言家。', '')], 1, false, 1)); await f.open();
  const article = f.rows()[0]; assert.equal(article.dataset.translationNeeded, 'true');
  assert.equal(/\p{Script=Han}/u.test(article.children.map(n => n.textContent).join('')), false);
  assert.equal(article.children[1].textContent, f.scope.I18N.t('history.needsTranslation'));
  assert.equal(f.result.options.titleKey, 'history.heading'); f.setLocale('zh-CN'); assert.equal(article.children[1].textContent, '我声称预言家。');
});

test('history has a compact heading and a secondary selectable ID; clipboard failure never claims success', async () => {
  const f = fixture(async () => page([], 0, false, 0)); await f.open();
  const details = f.nodes.find(n => n.cls === 'history-match-id');
  assert.equal(details.open, undefined); assert.equal(f.result.options.titleKey, 'history.heading');
  const input = details.children[1].children[0], copy = details.children[1].children[1];
  assert.equal(input.textContent, 'archive-A'); assert.equal(input.tag, 'code'); assert.equal(input.tabIndex, 0);
  await copy.click(); assert.equal(details.children[2].textContent, f.scope.I18N.t('history.copyFailed'));
  assert.equal(f.scope.document.activeElement, input);
  let copied; f.scope.navigator.clipboard = { writeText: async value => { copied = value; } };
  await copy.click(); assert.equal(copied, input.textContent); assert.equal(details.children[2].textContent, f.scope.I18N.t('history.idCopied'));
  f.result.options.onTeardown(); copied = null; await copy.click(); assert.equal(copied, null);
});

test('actual history footer uses the same unsaved review guard as backdrop/back, with refusal retaining the open reader', async () => {
  const f = fixture(async () => page([], 0, false, 0)); let closed = 0;
  f.scope.closeSheet = () => { closed++; }; f.state.reviewDisplayDirty = () => true;
  f.scope.confirm = () => false; await f.open();
  const close = f.nodes.find(n => n.tag === 'button' && n.attrs['data-i18n'] === 'common.close');
  close.click(); assert.equal(closed, 0); assert.equal(f.result.options.vetoClose(), true);
  f.scope.confirm = () => true; close.click(); assert.equal(closed, 1); assert.equal(f.result.options.vetoClose(), false);
});
