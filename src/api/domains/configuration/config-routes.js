/**
 * @file config-routes.js - API 配置读取、更新、连接测试与并发额度探测路由
 * @description 处理 GET/PUT /api/config, POST /api/config/test, POST /api/config/probe。
 */
'use strict';

const { isTrustedOrigin } = require('../../../platform/security/auth');
const { maskKey } = require('../../../platform/observability/log');
const { detectPace, parseApiKeys, resolveChannels } = require('../../../platform/config/config');
const { testConnection } = require('../../../ai/gateway/llm/llm');
const { probeKeys } = require('../../../ai/gateway/transport/probe');
const { scheduler: defaultScheduler } = require('../../../ai/scheduling/scheduler');
const { accountingForDevice } = require('../../../ai/accounting/device/device-ledger');
const { keyBindingOf, poolSnapshot } = require('../../constants');
const { checkRateAllow } = require('../../transport/rate-limiter');
const { denyManagement } = require('./system-routes');

/**
 * 处理 GET /api/config 配置读取请求（脱敏后返回）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 */
function handleGetConfig(api, req, res, mgmt) {
  if (!mgmt) return denyManagement(api, res);
  const c = api.config.get();
  const cfg = { ...c };
  delete cfg.apiKey;
  delete cfg.apiKeys;
  delete cfg.keyBinding;
  return api.json(res, 200, {
    ...cfg,
    keyBindingValid: api.keyBindingValid(),
    connectionStatus: api.modelConnection.sync(c),
    pace: detectPace(c),
    apiKeyMasked: maskKey(c.apiKey),
    hasKey: !!c.apiKey,
    extraKeys: (c.apiKeys || []).length,
    channels: resolveChannels(c),
    pool: poolSnapshot(),
  });
}

/**
 * 处理 PUT /api/config 配置更新请求
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 */
async function handlePutConfig(api, req, res, mgmt) {
  if (!mgmt || !isTrustedOrigin(req)) return denyManagement(api, res);
  const body = await api.readBody(req);
  delete body.keyBinding;
  delete body.connectionStatus;
  const wasValid = api.keyBindingValid();
  const baseUrlBefore = api.config.get().baseUrl;
  const apiKeyBefore = api.config.get().apiKey;
  const apiKeysBefore = JSON.stringify(api.config.get().apiKeys || []);
  const saved = api.config.save(body);
  const after = api.config.get();
  const urlChanged = after.baseUrl !== baseUrlBefore;
  const mainKeyResupplied =
    typeof body.apiKey === 'string' &&
    body.apiKey.trim() !== '' &&
    !body.apiKey.includes('****') &&
    after.apiKey === body.apiKey;
  const credsChanged =
    after.apiKey !== apiKeyBefore || JSON.stringify(after.apiKeys || []) !== apiKeysBefore;
  const hasKey = !!api.config.get().apiKey;

  if (urlChanged && !mainKeyResupplied && hasKey) {
    api.baseUrlNeedsRekey = true;
  } else if (mainKeyResupplied) {
    if (urlChanged && body.apiKeys === undefined) api.config.save({ apiKeys: [] });
    api.config.save({ keyBinding: keyBindingOf(api.config.get()) });
    api.baseUrlNeedsRekey = false;
  } else if (wasValid && credsChanged) {
    api.config.save({ keyBinding: keyBindingOf(api.config.get()) });
    api.baseUrlNeedsRekey = false;
  } else {
    api.baseUrlNeedsRekey = !api.keyBindingValid();
  }

  const channels = resolveChannels(saved);
  api.invalidateModelOperations();
  api.logger.info('api', 'API 配置已更新', {
    baseUrl: saved.baseUrl,
    model: saved.model,
    key: maskKey(saved.apiKey),
    keys: parseApiKeys(saved).length,
    channels,
  });
  return api.json(res, 200, {
    ok: true,
    apiKeyMasked: maskKey(saved.apiKey),
    hasKey: !!saved.apiKey,
    keyBindingValid: api.keyBindingValid(),
    connectionStatus: api.modelConnection.sync(api.config.get()),
    extraKeys: (saved.apiKeys || []).length,
    channels,
    pool: poolSnapshot(),
  });
}

/**
 * 处理 POST /api/config/test 测试大模型连通性请求
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 */
async function handleTestConfig(api, req, res, mgmt) {
  if (!mgmt || !isTrustedOrigin(req)) return denyManagement(api, res);
  if (!checkRateAllow(api._rateBuckets, req, 'cfgtest', 6)) {
    return api.json(res, 429, { error: '测试过于频繁，请稍后再试' });
  }
  const c = structuredClone(api.config.get());
  if (!api.keyBindingValid()) {
    return api.json(res, 400, {
      ok: false,
      error: '接口地址已变更：请重新输入 API Key 再测试（防止密钥被发往未确认的地址）',
      errorCode: 'MODEL_BINDING_INVALID',
    });
  }
  if (!c.apiKey) {
    return api.json(res, 400, { ok: false, error: '请先填写 API Key', errorCode: 'MODEL_KEY_REQUIRED' });
  }

  return await api.runModelOperation(req, res, 'test', c, async (operation) => {
    const attempt = api.modelConnection.begin(c);
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'test',
      model: c.model,
      inMatch: false,
    });
    const r = await testConnection(api.aiConfig(c), api.logger, { signal: operation.signal, accounting: devAcc });
    operation.check();
    if (['MODEL_TEST_OUTPUT_LIMIT', 'MODEL_CONTEXT_BUDGET'].includes(r.errorCode)) {
      return api.json(res, 422, { ...r, connectionStatus: api.modelConnection.snapshot() });
    }
    const connectionStatus = api.modelConnection.complete(attempt, api.config.get(), r);
    if (!connectionStatus) return api.json(res, 409, { ok: false, errorCode: 'CONFIG_VERIFICATION_STALE' });
    return api.json(res, r.ok ? 200 : 502, { ...r, connectionStatus });
  });
}

/**
 * 处理 POST /api/config/probe 并发能力探测请求
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 */
async function handleProbeConfig(api, req, res, mgmt) {
  if (!mgmt || !isTrustedOrigin(req)) return denyManagement(api, res);
  if (!checkRateAllow(api._rateBuckets, req, 'probe', 3)) {
    return api.json(res, 429, { error: '探测过于频繁，请稍后再试' });
  }
  if (!api.keyBindingValid()) {
    return api.json(res, 400, {
      ok: false,
      error: '接口地址已变更：请重新输入 API Key 再探测（防止密钥被发往未确认的地址）',
      errorCode: 'MODEL_BINDING_INVALID',
    });
  }
  const body = await api.readBody(req);
  const c = structuredClone(api.config.get());
  if (!api.keyBindingValid()) return api.json(res, 400, { ok: false, errorCode: 'MODEL_BINDING_INVALID' });
  const keys = parseApiKeys(c);
  if (!keys.length) return api.json(res, 400, { ok: false, error: '请先填写 API Key', errorCode: 'MODEL_KEY_REQUIRED' });
  const max = Math.max(1, Math.min(Math.floor(Number(body && body.max)) || 4, 8));
  api.logger.warn('api', `开始探测并发额度（最多 ${max} 档 × ${keys.length} 把 Key 的极短请求）`);

  return await api.runModelOperation(req, res, 'probe', c, async (operation) => {
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'probe',
      model: c.modelFast || c.model,
      inMatch: false,
    });
    const results = await probeKeys(c, { max, keys, signal: operation.signal, accounting: devAcc });
    operation.check();
    if (results.some((r) => !r.results.some((round) => round.ok))) {
      return api.json(res, 502, { ok: false, errorCode: 'MODEL_PROBE_FAILED' });
    }
    defaultScheduler.setPool({
      keys: keys.length,
      maxPerKey: c.maxChannelsPerKey,
      adaptive: c.adaptiveConcurrency !== false,
    });
    for (const r of results) defaultScheduler.setKeyLimit(r.index, r.limit, 'probe');
    const snap = poolSnapshot();
    api.logger.info('api', `探测完成：每把 Key 的并发额度 ${results.map((r) => r.limit).join('/')} → 当前容量 ${snap.channels}`);
    return api.json(res, 200, {
      ok: true,
      max,
      results: results.map((r) => ({ index: r.index, key: r.key, limit: r.limit, reason: r.reason })),
      pool: snap,
    });
  });
}

/**
 * 分发配置域相关路由
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径名
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>|null} 若命中则返回响应 Promise，否则返回 null
 */
async function dispatchConfig(api, req, res, pathname, mgmt) {
  const method = req.method;
  if (pathname === '/api/config' && method === 'GET') {
    return handleGetConfig(api, req, res, mgmt);
  }
  if (pathname === '/api/config' && method === 'PUT') {
    return handlePutConfig(api, req, res, mgmt);
  }
  if (pathname === '/api/config/test' && method === 'POST') {
    return handleTestConfig(api, req, res, mgmt);
  }
  if (pathname === '/api/config/probe' && method === 'POST') {
    return handleProbeConfig(api, req, res, mgmt);
  }
  return null;
}

module.exports = {
  dispatchConfig,
  handleGetConfig,
  handlePutConfig,
  handleTestConfig,
  handleProbeConfig,
};
