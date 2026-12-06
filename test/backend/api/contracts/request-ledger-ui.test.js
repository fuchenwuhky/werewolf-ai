'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const I18N = require('../../../../web/i18n');
const { initial } = require('../../../../src/ai/accounting/request-ledger');
const app = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'app.js'), 'utf8');
const render = /function renderGodStats\(\) \{[\s\S]*?\n}\r?\n/.exec(app)[0];
function fixture(view) {
  const node = { innerHTML: '' }, context = vm.createContext({ state: { view }, I18N, $: () => node,
    escapeHtml: value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]) });
  vm.runInContext(render, context); context.renderGodStats(); return node.innerHTML;
}
test('actual God-stat renderer separates physical reservations from decisions, estimates and unavailable receipts in both locales', () => {
  const ledger = { ...initial({ calls: 5 }), requests: 11, sentRequests: 5, succeeded: 2, failed: 2, cancelled: 1, retries: 3,
    protocolFallbacks: 1, uncertain: 1, unknownUsageRequests: 4, storageStatus: 'pending', reported: { promptTokens: 100, cachedTokens: 50, completionTokens: 30 }, estimated: { promptTokens: 40, cachedTokens: 0, completionTokens: 10 } };
  const view = { llmStats: { calls: 2, errors: 1, promptTokens: 100, cachedTokens: 50, completionTokens: 30, ttftCount: 1, ttftMsTotal: 20, ttftMsMax: 20,
    byTier: { low: 2 }, requestLedger: ledger }, scheduler: { depth: 1, busy: true, current: { label: '1号 隐私标签' }, avgWaitMs: 30, maxWaitMs: 50 } };
  try {
    I18N.setLang('en-US'); const english = fixture(view);
    assert.doesNotMatch(english, /\p{Script=Han}/u); assert.match(english, /Reserved requests/); assert.match(english, /Dispatch attempts/);
    assert.match(english, /Successful decisions/); assert.match(english, /Provider-reported tokens/); assert.match(english, /Estimated tokens/);
    assert.match(english, /excludes connection tests and translations/); assert.match(english, /Ledger not saved/); assert.match(english, /at least 5 requests/);
    assert.match(fixture(null), /Waiting for match data/);
    I18N.setLang('zh-CN'); assert.match(fixture(view), /已占用请求额度/);
    assert.match(fixture({ llmStats: { calls: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, errors: 0 } }), /成功决策/);
  } finally { I18N.setLang('zh-CN'); }
});
test('God-stat renderer escapes unexpected tier labels and displayed values', () => {
  const html = fixture({ llmStats: { calls: 0, errors: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, byTier: { '<img src=x onerror=alert(1)>': 1 } } });
  assert.doesNotMatch(html, /<img/); assert.match(html, /&lt;img/);
});
