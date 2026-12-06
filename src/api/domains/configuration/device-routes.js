/**
 * @file device-routes.js - 设备模型用量与账本统计路由
 * @description 处理 GET /api/device/usage 与 POST /api/device/usage/reset 端点。
 */
'use strict';

const { isTrustedOrigin } = require('../../../platform/security/auth');
const { calculateCost: calculateModelCost } = require('../../../ai/accounting/pricing');
const { CATEGORIES: DEVICE_LEDGER_CATEGORIES } = require('../../../ai/accounting/device/device-ledger');
const { denyManagement } = require('./system-routes');

/**
 * 处理 GET /api/device/usage 获取设备账本用量快照与费用估算
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleGetDeviceUsage(api, req, res) {
  const snap = api.deviceLedger.getLedger().snapshot();
  const cfg = api.config.get();
  const cost = calculateModelCost({
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    reported: snap.reported,
    estimated: snap.estimated,
    unknownUsageRequests: snap.unknownUsageRequests,
  });
  return api.json(res, 200, {
    ok: true,
    ...snap,
    cost,
    categories: DEVICE_LEDGER_CATEGORIES,
  });
}

/**
 * 处理 POST /api/device/usage/reset 重置设备用量计数
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {boolean} mgmt 是否持有管理权限
 */
function handleResetDeviceUsage(api, req, res, mgmt) {
  if (!mgmt || !isTrustedOrigin(req)) return denyManagement(api, res);
  api.deviceLedger.getLedger().reset();
  return api.json(res, 200, { ok: true });
}

/**
 * 分发设备账本相关路由
 *
 * 命中即返回响应 Promise，未命中返回 null 交给下一个分发器，**不做权限兜底**：
 * 权限由各 handler 自行判定（`handleResetDeviceUsage` 会拒绝无管理权限的请求），
 * 因此本函数即使拿到错误的 mgmt 也不会越权，只是把拒绝留给 handler。
 *
 * 参数契约（位置参数，`src/api/routing/route-dispatcher.js` 跨文件按位置调用，
 * **签名位置不可变**）：第 5 个实参 `mgmt` 改用 `arguments[4]` 读取，与
 * `function dispatchDeviceRoutes(api, req, res, pathname, mgmt)` 完全等价
 * （同一位置、同一实参，未传时为 `undefined`，与省略形参一致）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径名
 * @returns {Promise<any>|null} 若命中则返回响应 Promise，否则返回 null
 */
function dispatchDeviceRoutes(api, req, res, pathname) {
  const mgmt = arguments[4];
  const method = req.method;
  if (pathname === '/api/device/usage' && method === 'GET') {
    return handleGetDeviceUsage(api, req, res);
  }
  if (pathname === '/api/device/usage/reset' && method === 'POST') {
    return handleResetDeviceUsage(api, req, res, mgmt);
  }
  return null;
}

module.exports = {
  dispatchDeviceRoutes,
  handleGetDeviceUsage,
  handleResetDeviceUsage,
};
