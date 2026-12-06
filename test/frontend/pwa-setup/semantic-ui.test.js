'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const phases = require('../../../web/shared/phase-label');
const stats = require('../../../web/shared/stats-bucket');
const wizard = require('../../../web/shared/setup-wizard');
const { errorEnvelope } = require('../../../src/platform/errors/http-error');
const { Api } = require('../../../src/api');

test('中英及无标题的 phase 事件采用同一语义，不从文案猜夜晚', () => {
  for (const title of ['Night 2', '第2夜', '', 'Daylight']) {
    assert.equal(phases.isNightEvent({ phase: 'night', data: { title } }), true);
    assert.equal(phases.isNightEvent({ phase: 'speech', data: { title } }), false);
  }
  assert.equal(phases.isNightEvent({ data: { title: '第2夜 · 天黑请闭眼' } }), true, '仅无语义字段的旧事件走兼容');
});

test('明确终止字段优先于任何语言的 winReason', () => {
  assert.equal(stats.bucketOf({ terminated: true, winReason: 'Game stopped' }), 'terminated');
  assert.equal(stats.bucketOf({ terminated: false, winReason: '包含终止字样的自然结算解释' }), 'real');
  assert.equal(stats.bucketOf({ terminationReason: 'call_budget', winReason: 'Budget reached' }), 'terminated');
  assert.equal(stats.bucketOf({ winReason: '玩家手动终止' }), 'terminated', '旧包兼容');
});

test('模型配置状态不依赖中文描述，试玩不要求修复模型', () => {
  const model = (snap, deps) => wizard.summarize(snap, deps).find(r => r.key === 'model');
  assert.equal(model({ mode: 'real' }, { hasApiKey: false }).status, 'missing');
  assert.equal(model({ mode: 'real' }, { hasApiKey: true, bindingValid: false }).status, 'invalid');
  assert.equal(model({ mode: 'real' }, { hasApiKey: true, bindingValid: true }).status, 'saved');
  assert.equal(model({ mode: 'mock' }, { hasApiKey: false }).status, 'not_required');
});

test('错误协议不解析中文；兼容数字 code，成功响应不污染', () => {
  const params = { expected: 6, actual: 5 };
  for (const error of ['玩家数不一致', 'Player count differs']) {
    assert.deepEqual(errorEnvelope(400, { error, code: 'PLAYER_COUNT_MISMATCH', params }),
      { error, code: 'PLAYER_COUNT_MISMATCH', errorCode: 'PLAYER_COUNT_MISMATCH', params });
  }
  assert.deepEqual(errorEnvelope(409, { error: '冲突', code: 409 }), { error: '冲突', code: 409, errorCode: 'CONFLICT', params: {} });
  assert.equal(errorEnvelope(400, { error: '未知' }).errorCode, 'BAD_REQUEST');
  assert.equal(errorEnvelope(418, { error: 'Unknown' }).errorCode, 'REQUEST_FAILED');
  assert.equal(errorEnvelope(500, { error: 'Unknown', errorCode: 'DISK_FAILED' }).errorCode, 'DISK_FAILED');
  const ok = { ok: true };
  assert.equal(errorEnvelope(200, ok), ok);
  assert.equal(errorEnvelope(500, null), null);
});

test('真实 JSON 响应出口增加 errorCode，不改旧 code 或中文报文', () => {
  const api = Object.create(Api.prototype);
  let status, response;
  api.json({ writeHead(s) { status = s; }, end(body) { response = JSON.parse(body); } }, 409, { error: '旧报文', code: 409 });
  assert.equal(status, 409);
  assert.equal(response.code, 409);
  assert.equal(response.error, '旧报文');
  assert.equal(response.errorCode, 'CONFLICT');
  assert.deepEqual(response.params, {});
});
