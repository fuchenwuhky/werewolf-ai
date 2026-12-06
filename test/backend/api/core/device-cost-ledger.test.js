'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const {
  DeviceLedgerStore,
  CATEGORIES,
} = require('../../../../src/ai/accounting/device/device-ledger');
const { calculateCost, isOfficialDirectEndpoint } = require('../../../../src/ai/accounting/pricing');
const { BatchTranslationManager } = require('../../../../src/translations/batch-manager');
const { makeDataDir, cleanupAfter, makeApiIn, terminateAfter } = require('../../../helpers/helpers-tmpdir');

function storage(t) {
  const dir = cleanupAfter(t, makeDataDir('device-ledger-test'));
  return new DeviceLedgerStore(path.join(dir, 'device-ledger.json'));
}

test('COST01: task categories clearly distinguish in-match vs device-level tasks', () => {
  assert.equal(CATEGORIES.decision.inMatch, true);
  assert.equal(CATEGORIES.reflection.inMatch, true);
  assert.equal(CATEGORIES.lesson.inMatch, true);
  assert.equal(CATEGORIES.coach.inMatch, true);
  assert.equal(CATEGORIES.test.inMatch, false);
  assert.equal(CATEGORIES.probe.inMatch, false);
  assert.equal(CATEGORIES.translation.inMatch, false);
  assert.equal(CATEGORIES.tts.inMatch, false);
});

test('COST01: task allowance enforcement (并发与配额最后名额)', t => {
  const store = storage(t);
  const ledger = store.getLedger();

  // Test quota limit: max 2 requests for category 'translation'
  const id1 = ledger.begin({ category: 'translation', model: 'gpt-4o', limit: 2 });
  ledger.sent(id1);
  ledger.settle(id1, { status: 'success', usage: { promptTokens: 10, completionTokens: 5 } });

  const id2 = ledger.begin({ category: 'translation', model: 'gpt-4o', limit: 2 });
  ledger.sent(id2);
  ledger.settle(id2, { status: 'success', usage: { promptTokens: 12, completionTokens: 6 } });

  // 3rd request must be rejected with LLM_TASK_CALL_LIMIT
  assert.throws(
    () => ledger.begin({ category: 'translation', model: 'gpt-4o', limit: 2 }),
    err => err.code === 'LLM_TASK_CALL_LIMIT',
  );

  const snap = ledger.snapshot();
  assert.equal(snap.byCategory.translation.requests, 2);
  assert.equal(snap.byCategory.translation.succeeded, 2);
});

test('COST01: 失败请求无 usage 不能视作免费 (failed requests without usage marked unknown)', t => {
  const store = storage(t);
  const ledger = store.getLedger();

  const id = ledger.begin({ category: 'test', model: 'deepseek-chat' });
  ledger.sent(id);

  // Settle with failure and NO usage (e.g. network timeout or 500 error)
  ledger.settle(id, { status: 'failed', usage: null, httpStatus: 500, errorCode: 'SERVER_ERROR' });

  const snap = ledger.snapshot();
  assert.equal(snap.failed, 1);
  assert.equal(snap.unknownUsageRequests, 1, 'Failed request without usage must be tracked as unknown usage');
  assert.equal(snap.byCategory.test.unknownUsageRequests, 1);
  assert.equal(snap.recent[0].usageSource, 'unknown');
  assert.equal(snap.recent[0].usage.promptTokens, 0);
  assert.equal(snap.reported.promptTokens, 0, 'No reported tokens accumulated');
});

test('COST01: 部分 usage 与估算 usage 准确归类', t => {
  const store = storage(t);
  const ledger = store.getLedger();

  // Partial usage (prompt known, completion incomplete/unknown)
  const id1 = ledger.begin({ category: 'probe', model: 'gpt-4o-mini' });
  ledger.sent(id1);
  ledger.settle(id1, {
    status: 'success',
    usage: { promptTokens: 25, completionTokens: 0, incomplete: true },
  });

  // Estimated usage
  const id2 = ledger.begin({ category: 'translation', model: 'gpt-4o-mini' });
  ledger.sent(id2);
  ledger.settle(id2, {
    status: 'success',
    usage: { promptTokens: 40, completionTokens: 20, estimated: true },
  });

  const snap = ledger.snapshot();
  assert.equal(snap.byCategory.probe.unknownUsageRequests, 1, 'Incomplete usage counts into unknownUsageRequests');
  assert.equal(snap.recent.find(r => r.id === id1).usageSource, 'partial');
  assert.equal(snap.recent.find(r => r.id === id2).usageSource, 'estimated');
  assert.equal(snap.estimated.promptTokens, 40);
  assert.equal(snap.estimated.completionTokens, 20);
});

test('COST01: 重启账本恢复未决请求并标记为 uncertain 与 unknown usage', t => {
  const store = storage(t);
  const ledger = store.getLedger();

  const id1 = ledger.begin({ category: 'translation', model: 'gpt-4o' });
  ledger.sent(id1);
  ledger.settle(id1, { status: 'success', usage: { promptTokens: 50, completionTokens: 10 } });

  // In-flight request before crash
  const id2 = ledger.begin({ category: 'translation', model: 'gpt-4o' });
  ledger.sent(id2);
  // Process crashes while id2 is still pending!

  // Re-open store from disk (simulating restart)
  const recoveredStore = new DeviceLedgerStore(store.filePath);
  const recoveredLedger = recoveredStore.getLedger();
  const snap = recoveredLedger.snapshot();

  assert.equal(snap.totalRequests, 2);
  assert.equal(snap.succeeded, 1);
  assert.equal(snap.uncertain, 1, 'Crashed pending request converted to uncertain');
  assert.equal(snap.unknownUsageRequests, 1, 'Crashed request marked as unknown usage');
  assert.equal(snap.pending.length, 0, 'Pending queue cleared after recovery');
  assert.equal(snap.recent[snap.recent.length - 1].status, 'unknown');
  assert.equal(snap.recent[snap.recent.length - 1].errorCode, 'PROCESS_TERMINATED');
});

test('COST01: 记录失败与取消收尾 (storage error handling and cancellation cleanup)', t => {
  const dir = cleanupAfter(t, makeDataDir('device-ledger-fail-test'));
  const filePath = path.join(dir, 'device-ledger.json');

  // Simulated failing IO on write
  const faultyIo = {
    ...fs,
    openSync() { throw new Error('DISK_FULL'); },
  };

  const store = new DeviceLedgerStore(filePath, { io: faultyIo });
  assert.throws(
    () => store.getLedger().begin({ category: 'test' }),
    err => err.code === 'DEVICE_LEDGER_UNAVAILABLE',
  );

  // Normal ledger cancellation before dispatch (notSent)
  const normalStore = storage(t);
  const ledger = normalStore.getLedger();
  const id = ledger.begin({ category: 'translation' });
  // Cancelled before sent()
  ledger.settle(id, { status: 'cancelled' });

  let snap = ledger.snapshot();
  assert.equal(snap.notSent, 1, 'Unsent reservation settled as notSent');
  assert.equal(snap.cancelled, 0);

  // Normal ledger cancellation after dispatch (cancelled)
  const id2 = ledger.begin({ category: 'translation' });
  ledger.sent(id2);
  ledger.settle(id2, { status: 'cancelled' });

  snap = ledger.snapshot();
  assert.equal(snap.cancelled, 1, 'Dispatched reservation settled as cancelled');
});

test('COST01: 金额展示需有模型、币种、价格来源和生效日期；网关套餐或未知价格显示未知，不能套直连价', () => {
  // 1. Official OpenAI direct endpoint
  assert.equal(isOfficialDirectEndpoint('https://api.openai.com/v1', 'openai'), true);
  const openAiDirect = calculateCost({
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    reported: { promptTokens: 1000000, cachedTokens: 0, completionTokens: 100000 },
    unknownUsageRequests: 0,
  });
  assert.equal(openAiDirect.known, true);
  assert.equal(openAiDirect.currency, 'USD');
  assert.equal(openAiDirect.source, 'official_list');
  assert.equal(openAiDirect.effectiveDate, '2024-07-18');
  assert.equal(openAiDirect.displayCost, '$0.2100'); // 1M * 0.15 + 0.1M * 0.60 = 0.15 + 0.06 = 0.21

  // 2. Official DeepSeek direct endpoint
  assert.equal(isOfficialDirectEndpoint('https://api.deepseek.com', 'deepseek'), true);
  const deepseekDirect = calculateCost({
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    reported: { promptTokens: 1000000, cachedTokens: 500000, completionTokens: 100000 },
    unknownUsageRequests: 0,
  });
  assert.equal(deepseekDirect.known, true);
  assert.equal(deepseekDirect.currency, 'CNY');
  assert.equal(deepseekDirect.source, 'official_list');
  assert.equal(deepseekDirect.effectiveDate, '2024-12-26');
  // (0.5M * 2 + 0.5M * 0.5) + (0.1M * 8) = 1.0 + 0.25 + 0.8 = 2.05
  assert.equal(deepseekDirect.displayCost, '¥2.0500');

  // 3. Third-party gateway / proxy / local mock endpoint: MUST DISPLAY UNKNOWN!
  const gatewayCost = calculateCost({
    model: 'gpt-4o-mini',
    baseUrl: 'https://gateway.example.com/v1',
    reported: { promptTokens: 1000000, cachedTokens: 0, completionTokens: 100000 },
  });
  assert.equal(gatewayCost.known, false);
  assert.equal(gatewayCost.status, 'unknown');
  assert.equal(gatewayCost.displayCost, '未知');
  assert.equal(gatewayCost.displayCostEn, 'Unknown');
  assert.equal(gatewayCost.reason, 'gateway_or_custom_endpoint');

  // 4. Unlisted model: MUST DISPLAY UNKNOWN!
  const unlistedCost = calculateCost({
    model: 'custom-fine-tuned-model',
    baseUrl: 'https://api.openai.com/v1',
    reported: { promptTokens: 1000000, completionTokens: 100000 },
  });
  assert.equal(unlistedCost.known, false);
  assert.equal(unlistedCost.status, 'unknown');
  assert.equal(unlistedCost.displayCost, '未知');
  assert.equal(unlistedCost.reason, 'unlisted_model');

  // 5. Unknown usage request alert
  const withUnknown = calculateCost({
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    reported: { promptTokens: 100000, completionTokens: 10000 },
    unknownUsageRequests: 2,
  });
  assert.equal(withUnknown.hasUnknownUsage, true);
  assert.equal(withUnknown.unknownUsageRequests, 2);
});

test('COST01: BatchTranslationManager provides request quota limits and cancellation', async () => {
  const manager = new BatchTranslationManager();

  const tasks = [
    { id: '1', text: '你好' },
    { id: '2', text: '世界' },
    { id: '3', text: '狼人' },
    { id: '4', text: '预言家' },
    { id: '5', text: '女巫' },
  ];

  // Test quota limit: maxRequests = 2
  const quotaJob = await manager.runJob({
    jobId: 'quota-test',
    tasks,
    maxRequests: 2,
    translator: async item => ({ text: 'translated ' + item.text }),
  });

  assert.equal(quotaJob.status, 'exhausted');
  assert.equal(quotaJob.completed, 2);
  assert.equal(quotaJob.exhausted, 3);
  assert.equal(quotaJob.sent, 2);

  // Test cancellation
  const cancelJobPromise = manager.runJob({
    jobId: 'cancel-test',
    tasks,
    maxRequests: 10,
    translator: async (item, { signal }) => {
      if (item.id === '2') {
        manager.cancel('cancel-test');
      }
      if (signal.aborted) throw new Error('ABORTED');
      return { text: 'translated ' + item.text };
    },
  });

  const cancelJob = await cancelJobPromise;
  assert.equal(cancelJob.status, 'cancelled');
  assert.equal(cancelJob.completed, 1);
  assert.ok(cancelJob.cancelled >= 1);
});

test('COST01: API /api/device/usage and /api/device/usage/reset endpoints', async t => {
  // R-01 修复：Api 场景必须**只用** terminateAfter（它先等档案迁移收尾再删独占根）。
  // 原写法是 cleanupAfter(t, ...) 先注册、terminateAfter(t, api) 后注册，而 node:test 的
  // t.after 按注册顺序执行 —— 于是「删目录」跑在「等迁移写完」前面，Windows 上撞
  // EPERM/ENOTEMPTY；helpers-tmpdir 的有限重试耗尽后只打 [TMP-LEAK] 警告、不改判用例，
  // 目录就留在私有 TEMP 里，让 scripts/tmp-residue-check.js 不稳定失败（实测 3 次里红 2 次）。
  // terminateAfter 支持传函数，因此在 Api 构造**之前**注册即可，构造抛错也不漏清理。
  const dir = makeDataDir('device-api-test');
  let api = null;
  terminateAfter(t, () => api, dir);
  const cfg = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' };
  ({ api } = makeApiIn(dir, {
    config: { get: () => cfg, save() {} },
  }));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    void api.handle(req, res, u.pathname, u.searchParams);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  // Record some mock operations to device ledger
  const ledger = api.deviceLedger.getLedger();
  const id1 = ledger.begin({ category: 'translation', model: 'gpt-4o-mini' });
  ledger.sent(id1);
  ledger.settle(id1, { status: 'success', usage: { promptTokens: 500, completionTokens: 100 } });

  const id2 = ledger.begin({ category: 'test', model: 'gpt-4o-mini' });
  ledger.sent(id2);
  ledger.settle(id2, { status: 'failed', usage: null });

  // 1. GET /api/device/usage
  const getRes = await fetch(`http://127.0.0.1:${port}/api/device/usage`);
  assert.equal(getRes.status, 200);
  const data = await getRes.json();

  assert.equal(data.ok, true);
  assert.equal(data.totalRequests, 2);
  assert.equal(data.succeeded, 1);
  assert.equal(data.failed, 1);
  assert.equal(data.unknownUsageRequests, 1);
  assert.equal(data.byCategory.translation.succeeded, 1);
  assert.equal(data.byCategory.translation.inMatch, false);
  assert.equal(data.byCategory.test.failed, 1);
  assert.equal(data.byCategory.test.inMatch, false);
  assert.equal(data.cost.currency, 'USD');
  assert.equal(data.cost.known, true);
  assert.equal(data.cost.hasUnknownUsage, true);

  // 2. POST /api/device/usage/reset
  const resetRes = await fetch(`http://127.0.0.1:${port}/api/device/usage/reset`, { method: 'POST' });
  assert.equal(resetRes.status, 200);
  const resetData = await resetRes.json();
  assert.equal(resetData.ok, true);

  // Verify reset
  const afterReset = await (await fetch(`http://127.0.0.1:${port}/api/device/usage`)).json();
  assert.equal(afterReset.totalRequests, 0);
  assert.equal(afterReset.succeeded, 0);
});
