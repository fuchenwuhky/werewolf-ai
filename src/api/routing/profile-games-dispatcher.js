/**
 * @file profile-games-dispatcher.js - 档案名下特定对局只读历史、私密展示与复盘子路由分发器
 * @description 处理 /api/profiles/:pid/games/:gid/* 路径树下的历史事件查询、展示翻译与局后点评。
 */
'use strict';

const { isTrustedOrigin } = require('../../platform/security/auth');
const {
  handleProfileGameHistory,
  handleProfilePrivateHistoryAccess,
  handleProfilePrivateHistory,
} = require('../domains/profiles/profile-history-routes');
const {
  handleProfileHistoryDisplayGet,
  handleProfileHistoryDisplayWrite,
  handleProfilePrivateHistoryDisplayGet,
  handleProfilePrivateHistoryDisplayWrite,
} = require('../domains/profiles/profile-history-display-routes');
const {
  handleProfileGameReview,
  handleProfileSaveReview,
  handleProfileRetryReview,
  handleProfileReviewDisplay,
} = require('../domains/profiles/profile-review-routes');

/**
 * 分发档案私密历史授权与翻译展示路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} sub 子路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchPrivateHistoryRoutes(api, req, res, pid, gid, sub, query, method, mgmt) {
  const m = sub.match(/^history\/private(?:\/(access)|\/translations\/([1-9][0-9]{0,15})(\/preview)?)?$/);
  if (!m) return null;
  if (!mgmt || (method !== 'GET' && !isTrustedOrigin(req))) return api._denyManagement(res);
  const [, access, seq, preview] = m;
  if (access && method === 'POST') {
    return (async () => handleProfilePrivateHistoryAccess(api, res, pid, gid, await api.readBody(req)))();
  }
  if (access && method === 'DELETE') {
    return (async () => {
      const body = await api.readBody(req);
      api.historyCapabilities.revoke(body?.token, pid, gid);
      return api.json(res, 200, { ok: true });
    })();
  }
  if (!access && !seq && method === 'GET') {
    return handleProfilePrivateHistory(api, res, pid, gid, query);
  }
  if (seq && method === 'GET' && !preview) {
    return handleProfilePrivateHistoryDisplayGet(api, res, pid, gid, Number(seq), query.get('token'));
  }
  if (seq && ((method === 'PUT' && !preview) || (method === 'POST' && preview))) {
    return (async () =>
      handleProfilePrivateHistoryDisplayWrite(api, req, res, pid, gid, Number(seq), await api.readBody(req), !!preview)
    )();
  }
  return api.json(res, 405, { error: 'Method not allowed' });
}

/**
 * 分发档案公开历史翻译展示路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} sub 子路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchHistoryDisplayRoutes(api, req, res, pid, gid, sub, query, method, mgmt) {
  const m = sub.match(/^history\/translations\/([1-9][0-9]{0,15})(\/preview)?$/);
  if (!m) return null;
  if (!mgmt || (method !== 'GET' && !isTrustedOrigin(req))) return api._denyManagement(res);
  const [, seq, preview] = m;
  const allowLive = query.get('live') === '1';
  if (method === 'GET' && !preview) {
    return handleProfileHistoryDisplayGet(api, res, pid, gid, Number(seq), allowLive);
  }
  if ((method === 'PUT' && !preview) || (method === 'POST' && preview)) {
    return (async () =>
      handleProfileHistoryDisplayWrite(api, req, res, pid, gid, Number(seq), await api.readBody(req), !!preview, allowLive)
    )();
  }
  return api.json(res, 405, { error: 'Method not allowed' });
}

/**
 * 分发档案复盘点评与复盘展示路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} sub 子路径
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchReviewRoutes(api, req, res, pid, gid, sub, method, mgmt) {
  if (sub === 'review') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (method !== 'GET') return api.json(res, 405, { error: 'Method not allowed' });
    return handleProfileGameReview(api, res, pid, gid);
  }
  const displayMatch = sub.match(/^review\/display(\/preview)?$/);
  if (displayMatch) {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    const preview = displayMatch[1];
    if (method === 'GET' && !preview) return handleProfileReviewDisplay(api, req, res, pid, gid, null, false);
    if ((method === 'PUT' && !preview) || (method === 'POST' && preview)) {
      return (async () => handleProfileReviewDisplay(api, req, res, pid, gid, await api.readBody(req), !!preview))();
    }
    return api.json(res, 405, { error: 'Method not allowed' });
  }
  if (sub === 'review/retry') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (method !== 'POST') return api.json(res, 405, { error: 'Method not allowed' });
    return (async () => handleProfileRetryReview(api, res, pid, gid, await api.readBody(req)))();
  }
  if (sub === 'review/save') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (method !== 'POST') return api.json(res, 405, { error: 'Method not allowed' });
    return handleProfileSaveReview(api, res, pid, gid);
  }
  return null;
}

/**
 * 分发以 /api/profiles/:pid/games/:gid/ 开头的历史、展示与复盘子路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} sub 子路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchProfileGameSubRoutes(api, req, res, pid, gid, sub, query, method, mgmt) {
  const priv = dispatchPrivateHistoryRoutes(api, req, res, pid, gid, sub, query, method, mgmt);
  if (priv !== null) return priv;

  const disp = dispatchHistoryDisplayRoutes(api, req, res, pid, gid, sub, query, method, mgmt);
  if (disp !== null) return disp;

  if (sub === 'history' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleProfileGameHistory(api, res, pid, gid, query);
  }

  const rev = dispatchReviewRoutes(api, req, res, pid, gid, sub, method, mgmt);
  if (rev !== null) return rev;

  return null;
}

module.exports = {
  dispatchProfileGameSubRoutes,
};
