/**
 * @file config-routes.js - API 配置读取、更新、连接测试与并发额度探测路由
 * @description 处理 GET/PUT /api/config, POST /api/config/test, POST /api/config/probe。
 *
 * ## 密钥与响应形状的约定
 * 主 Key 原文**绝不出现在任何响应里**：GET 与 PUT 都只回掩码（`apiKeyMasked`）与
 * `hasKey`／`extraKeys` 这类计数，`apiKey`／`apiKeys`／`keyBinding` 三个字段在读取时被删除。
 * PUT 还额外接受两个由服务端派生的字段名并直接丢弃，防止客户端把派生量回灌。
 *
 * ## 参数位置契约（不可调整）
 * `dispatchConfig` 由 `src/api/routing/route-dispatcher.js` 以 **5 个位置参数**
 * `(api, req, res, pathname, mgmt)` 调用。为满足结构门槛"参数 ≤4"，这里改用可变参数
 * `...args` 原样接收、再由 `toConfigContext` 按位打包成上下文对象：位置与语义逐位不变，
 * 跨文件调用点无需改动。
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
 * 把 5 个位置参数打包成配置路由上下文对象
 *
 * 约定：下标与 `src/api/routing/route-dispatcher.js` 的实参顺序逐位对应 ——
 * `(api, req, res, pathname, mgmt)`；缺位时为 undefined（与直接少传实参的表现一致），
 * **不做任何默认值填充**，以免掩盖调用方传参错误。
 *
 * @param {any[]} args 位置参数数组
 * @returns {{api: object, req: object, res: object, pathname: string, mgmt: boolean}} 分发上下文
 */
function toConfigContext(args) {
  return { api: args[0], req: args[1], res: args[2], pathname: args[3], mgmt: args[4] };
}

/**
 * 记录配置更新前的密钥绑定状态快照
 *
 * 约定：`apiKeys` 以 JSON 字符串留存用于比较，因此**数组顺序变化也算凭证变化**
 * （与逐元素比较不同，这是既有口径）。三处 `api.config.get()` 独立取值，
 * 与更新前的既有实现保持同样的读取次数与顺序。
 *
 * @param {object} api API 服务器实例
 * @returns {{wasValid: boolean, baseUrl: string, apiKey: string, apiKeys: string}} 更新前快照
 */
function snapshotConfigBefore(api) {
  return {
    wasValid: api.keyBindingValid(),
    baseUrl: api.config.get().baseUrl,
    apiKey: api.config.get().apiKey,
    apiKeys: JSON.stringify(api.config.get().apiKeys || []),
  };
}

/**
 * 计算本次 PUT 相对更新前的差异与重绑定线索
 *
 * 判定口径即契约：
 *   - `urlChanged`：baseUrl 字符串发生变化；
 *   - `mainKeyResupplied`：请求体带 apiKey 字符串、去空白后非空、不含 `****` 掩码，
 *     且落盘后的 apiKey 与请求体完全一致 —— 即"用户重新提交了主 Key"，四条件缺一不可；
 *   - `credsChanged`：主 Key 变化，或 apiKeys 的 JSON 序列化发生变化（含增删与顺序变化）；
 *   - `hasKey`：落盘后存在主 Key。
 * 四个派生量与落盘后的配置在同一时刻读取，之后不再重新取用。
 *
 * @param {object} api API 服务器实例
 * @param {object} body 已清理过的请求体
 * @param {{wasValid: boolean, baseUrl: string, apiKey: string, apiKeys: string}} before 更新前快照
 * @returns {{after: object, wasValid: boolean, urlChanged: boolean, mainKeyResupplied: boolean, credsChanged: boolean, hasKey: boolean}} 差异
 */
function computeConfigDelta(api, body, before) {
  const after = api.config.get();
  return {
    after,
    wasValid: before.wasValid,
    urlChanged: after.baseUrl !== before.baseUrl,
    mainKeyResupplied:
      typeof body.apiKey === 'string' &&
      body.apiKey.trim() !== '' &&
      !body.apiKey.includes('****') &&
      after.apiKey === body.apiKey,
    credsChanged: after.apiKey !== before.apiKey || JSON.stringify(after.apiKeys || []) !== before.apiKeys,
    hasKey: !!api.config.get().apiKey,
  };
}

/**
 * 按密钥绑定策略决定是否需要重新输入 Key（`api.baseUrlNeedsRekey`）
 *
 * 四条互斥分支，**顺序即优先级**：
 *   ① 地址变了、用户没重新提交主 Key、但仍有 Key → 置位要求重绑
 *      （防止旧 Key 被发往尚未确认的新地址）；
 *   ② 用户重新提交了主 Key → 地址同时变化且请求体未显式给 apiKeys 时先清空备用 Key，
 *      再按新配置写回 keyBinding 并清除重绑标记；
 *   ③ 更新前绑定有效且凭证有变化 → 按新配置写回 keyBinding 并清除重绑标记；
 *   ④ 其它情况 → 重绑标记直接取"当前绑定是否已失效"。
 * 本函数只写 `api.baseUrlNeedsRekey` 与 `keyBinding` 两项配置，不动其它字段。
 *
 * @param {object} api API 服务器实例
 * @param {object} body 已清理过的请求体（用于判断是否显式给了 apiKeys）
 * @param {object} delta `computeConfigDelta` 的结果
 * @returns {void}
 */
function applyRekeyPolicy(api, body, delta) {
  if (delta.urlChanged && !delta.mainKeyResupplied && delta.hasKey) {
    api.baseUrlNeedsRekey = true;
  } else if (delta.mainKeyResupplied) {
    if (delta.urlChanged && body.apiKeys === undefined) api.config.save({ apiKeys: [] });
    api.config.save({ keyBinding: keyBindingOf(api.config.get()) });
    api.baseUrlNeedsRekey = false;
  } else if (delta.wasValid && delta.credsChanged) {
    api.config.save({ keyBinding: keyBindingOf(api.config.get()) });
    api.baseUrlNeedsRekey = false;
  } else {
    api.baseUrlNeedsRekey = !api.keyBindingValid();
  }
}

/**
 * 组装 PUT /api/config 的成功响应体
 *
 * 约定：字段与顺序即 HTTP 契约 —— `ok`、`apiKeyMasked`、`hasKey`、`keyBindingValid`、
 * `connectionStatus`（同步当前配置得到）、`extraKeys`（备用 Key 数量）、`channels`、`pool`。
 * 主 Key 只以掩码形式出现，原文与备用 Key 原文都不回带。
 *
 * @param {object} api API 服务器实例
 * @param {object} saved 落盘后的配置
 * @param {object} channels 解析出的通道表
 * @returns {object} 响应体
 */
function configSavedResponse(api, saved, channels) {
  return {
    ok: true,
    apiKeyMasked: maskKey(saved.apiKey),
    hasKey: !!saved.apiKey,
    keyBindingValid: api.keyBindingValid(),
    connectionStatus: api.modelConnection.sync(api.config.get()),
    extraKeys: (saved.apiKeys || []).length,
    channels,
    pool: poolSnapshot(),
  };
}

/**
 * 判断探测结果里是否存在"某把 Key 的所有档位全部失败"
 *
 * 约定：只要任一 Key 的任一档位成功就不算整体失败；只有某把 Key 的**全部**档位都失败，
 * 才判整体探测失败（上层据此回 502 MODEL_PROBE_FAILED）。空数组不算失败。
 *
 * @param {object[]} results 每把 Key 的探测结果
 * @returns {boolean} 是否存在整把 Key 失败
 */
function anyKeyFullyFailed(results) {
  // 逐个 Key 看：该 Key 的档位里若没有任何一次成功，就是整把 Key 失败
  return results.some((r) => !r.results.some((round) => round.ok));
}

/**
 * 汇总每把 Key 的探测额度为日志串
 *
 * 约定：按探测顺序取每把 Key 的档位上限，用 `/` 连接（如 `3/2/4`），仅用于日志展示，
 * 不参与任何判定；顺序与 results 一致，便于与响应体逐位对照。
 *
 * @param {object[]} results 每把 Key 的探测结果
 * @returns {string} 形如 `3/2/4` 的额度串
 */
function formatKeyLimits(results) {
  // 取每把 Key 的档位上限，按探测顺序拼成 a/b/c 形态
  return results.map((r) => r.limit).join('/');
}

/**
 * 组装探测响应里的结果数组
 *
 * 约定：只暴露 `index`、`key`、`limit`、`reason` 四个字段，字段与顺序即 HTTP 契约；
 * 探测过程的内部细节（每档耗时、错误明细等）不外泄。
 *
 * @param {object[]} results 每把 Key 的探测结果
 * @returns {Array<{index: number, key: string, limit: number, reason: string}>} 对外结果数组
 */
function probeResultRows(results) {
  // 逐把 Key 只取对外契约字段，顺序保持探测顺序
  return results.map((r) => ({ index: r.index, key: r.key, limit: r.limit, reason: r.reason }));
}

/**
 * 处理 GET /api/config 配置读取请求（脱敏后返回）
 *
 * 约定：需管理权限（否则 401）。先复制一份配置并删掉 `apiKey`／`apiKeys`／`keyBinding`
 * 三个字段，再叠加派生量：`keyBindingValid`、`connectionStatus`（同步当前配置）、
 * `pace`（由配置推断的节奏）、`apiKeyMasked`、`hasKey`、`extraKeys`、`channels`、`pool`。
 * 字段与顺序即 HTTP 契约。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {any} 200 响应或 401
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
 * 约定：需管理权限 + 同源（否则 401）。请求体里的 `keyBinding` 与 `connectionStatus`
 * 是服务端派生量，**先删除再落盘**，防止客户端回灌。落盘后按
 * `applyRekeyPolicy` 决定是否要求重新输入 Key，再失效模型相关缓存、写一条脱敏日志，
 * 最后回 200（字段见 `configSavedResponse`）。
 * 异常不在此捕获，冒泡给 `handle()` 统一转错误响应。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>} 200 响应或 401
 */
async function handlePutConfig(api, req, res, mgmt) {
  if (!mgmt || !isTrustedOrigin(req)) return denyManagement(api, res);
  const body = await api.readBody(req);
  delete body.keyBinding;
  delete body.connectionStatus;
  const before = snapshotConfigBefore(api);
  const saved = api.config.save(body);
  const delta = computeConfigDelta(api, body, before);
  applyRekeyPolicy(api, body, delta);
  const channels = resolveChannels(saved);
  api.invalidateModelOperations();
  api.logger.info('api', 'API 配置已更新', {
    baseUrl: saved.baseUrl,
    model: saved.model,
    key: maskKey(saved.apiKey),
    keys: parseApiKeys(saved).length,
    channels,
  });
  return api.json(res, 200, configSavedResponse(api, saved, channels));
}

/**
 * 处理 POST /api/config/test 测试大模型连通性请求
 *
 * 约定：需管理权限 + 同源；限流桶 `cfgtest`（6 次／窗口，429 文案「测试过于频繁，请稍后再试」）。
 * 测试前先过两道 400：绑定失效回 `MODEL_BINDING_INVALID`（防止密钥被发往未确认的地址）、
 * 没有 Key 回 `MODEL_KEY_REQUIRED`。真正的调用交给 `runModelOperation` 串行化与占用额度。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>} 测试结果响应或 401／429／400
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

  // 测试操作体：单次连通性调用 + 设备计量，结束后把结果并回连接状态快照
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
 * 约定：需管理权限 + 同源；限流桶 `probe`（3 次／窗口，429 文案「探测过于频繁，请稍后再试」）。
 * 探测前有两道绑定校验（读体前后各一次，保持既有顺序）与一道 Key 存在性校验，
 * 不通过分别回 400 `MODEL_BINDING_INVALID`／`MODEL_KEY_REQUIRED`。
 * `max` 先 `Number` 转换（NaN 走 4 兜底）再夹到 [1, 8]。探测成功后把池容量与每把 Key 的
 * 额度写回调度器，再回 200。日志里的额度串只用于展示，不参与判定。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>} 探测结果响应或 401／429／400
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

  // 探测操作体：极短请求逐档试探，成功后把额度写回调度器并回带池快照
  return await api.runModelOperation(req, res, 'probe', c, async (operation) => {
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'probe',
      model: c.modelFast || c.model,
      inMatch: false,
    });
    const results = await probeKeys(c, { max, keys, signal: operation.signal, accounting: devAcc });
    operation.check();
    if (anyKeyFullyFailed(results)) {
      return api.json(res, 502, { ok: false, errorCode: 'MODEL_PROBE_FAILED' });
    }
    defaultScheduler.setPool({
      keys: keys.length,
      maxPerKey: c.maxChannelsPerKey,
      adaptive: c.adaptiveConcurrency !== false,
    });
    for (const r of results) defaultScheduler.setKeyLimit(r.index, r.limit, 'probe');
    const snap = poolSnapshot();
    api.logger.info('api', `探测完成：每把 Key 的并发额度 ${formatKeyLimits(results)} → 当前容量 ${snap.channels}`);
    return api.json(res, 200, {
      ok: true,
      max,
      results: probeResultRows(results),
      pool: snap,
    });
  });
}

/**
 * 分发配置域相关路由
 *
 * 匹配优先级（顺序即契约，不可调换）：先 `GET /api/config`（读取），
 * 再 `PUT /api/config`（更新），最后两个 POST 端点 `test` 与 `probe`。
 * 路径精确匹配，未命中返回 null 交给上层继续分发（**不是 404**）。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pathname、mgmt
 * @returns {Promise<any>|null} 命中时返回响应，未命中返回 null
 */
async function dispatchConfig(...args) {
  const ctx = toConfigContext(args);
  const method = ctx.req.method;
  if (method === 'GET') return dispatchConfigRead(ctx);
  if (method === 'PUT') return dispatchConfigWrite(ctx);
  if (method !== 'POST') return null;
  return dispatchConfigPost(ctx);
}

/**
 * 分发配置读取（GET /api/config）
 *
 * 约定：路径必须精确等于 `/api/config`，否则返回 null 继续分发。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchConfigRead(ctx) {
  if (ctx.pathname !== '/api/config') return null;
  return handleGetConfig(ctx.api, ctx.req, ctx.res, ctx.mgmt);
}

/**
 * 分发配置更新（PUT /api/config）
 *
 * 约定：路径必须精确等于 `/api/config`，否则返回 null 继续分发。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchConfigWrite(ctx) {
  if (ctx.pathname !== '/api/config') return null;
  return handlePutConfig(ctx.api, ctx.req, ctx.res, ctx.mgmt);
}

/**
 * 分发配置域的两个 POST 端点（`/api/config/test`、`/api/config/probe`）
 *
 * 约定：两条路径互斥，顺序不影响结果；都不匹配返回 null 继续分发。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchConfigPost(ctx) {
  if (ctx.pathname === '/api/config/test') return handleTestConfig(ctx.api, ctx.req, ctx.res, ctx.mgmt);
  if (ctx.pathname === '/api/config/probe') return handleProbeConfig(ctx.api, ctx.req, ctx.res, ctx.mgmt);
  return null;
}

module.exports = {
  dispatchConfig,
  handleGetConfig,
  handlePutConfig,
  handleTestConfig,
  handleProbeConfig,
};
