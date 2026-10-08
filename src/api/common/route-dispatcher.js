/**
 * @file route-dispatcher.js - REST API 顶级路由分发中枢
 * @description 统一校验管理权限、解析 URI 路由树并分发至各领域路由子模块。
 */
'use strict';

const fs = require('fs');
const { isTrustedOrigin } = require('../../auth');
const { handleMeta } = require('../routes/system-routes');
const { dispatchConfig } = require('../routes/config-routes');
const { dispatchDeviceRoutes } = require('../routes/device-routes');
const { handleTranslationRoutes } = require('../routes/translation-routes');
const { handleStats, handleListSaves } = require('../routes/game-crud-routes');
const { getCreationStatus, createGame } = require('../routes/creation-routes');
const {
  handleListProfiles,
  handleCreateProfile,
  handleListTrash,
  handleRestoreProfile,
  handleGetProfile,
  handleUpdateProfile,
  handleTrashProfile,
  handleTouchProfile,
} = require('../routes/profile-crud-routes');
const { handleAvatarGet, handleAvatarPut, handleAvatarDelete } = require('../routes/profile-avatar-routes');
const { retryImportRecoveries } = require('../routes/profile-transfer-routes');
const { handleProfileStats, handleProfileGames } = require('../routes/profile-stats-routes');
const {
  handleHistoryCapabilities,
  handlePublicHistoryEvents,
  handlePublicGameHistoryEvents,
} = require('../routes/profile-history-routes');
const { dispatchGameRoutes } = require('./game-route-dispatcher');
const { dispatchProfileGameSubRoutes } = require('../routes/profile-games-dispatcher');

/**
 * 分发系统、配置与用量类路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchSystemAndConfig(api, req, res, pathname, query, method, mgmt) {
  if (pathname === '/api/meta' && method === 'GET') return handleMeta(api, res);
  if (pathname.startsWith('/api/translations/')) return handleTranslationRoutes(api, req, res, pathname, method, mgmt);
  if (pathname.startsWith('/api/device/')) return dispatchDeviceRoutes(api, req, res, pathname, mgmt);
  if (pathname.startsWith('/api/config')) return dispatchConfig(api, req, res, pathname, mgmt);
  return null;
}

/**
 * 分发建局请求状态与全局存档/统计列表
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchCreationAndSaves(api, req, res, pathname, query, method, mgmt) {
  const creationMatch = pathname.match(/^\/api\/game-creations\/([^/]+)$/);
  if (creationMatch && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return getCreationStatus(api, res, query.get('profileId'), creationMatch[1]);
  }
  if (pathname === '/api/games' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (!api._rateAllow(req, 'create', 10)) return api.json(res, 429, { error: '创建过于频繁，请稍后再试' });
    return (async () => createGame(api, res, await api.readBody(req)))();
  }
  if (pathname === '/api/games' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleListSaves(api, res);
  }
  if (pathname === '/api/stats' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleStats(api, res);
  }
  return null;
}

/**
 * 分发玩家档案、头像与历史记录路由
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径
 * @param {URLSearchParams} query 查询参数
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any|null>} 响应 Promise 或 null
 */
function dispatchProfileRoutes(api, req, res, pathname, query, method, mgmt) {
  if (pathname === '/api/profiles' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleListProfiles(api, res);
  }
  if (pathname === '/api/profiles' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (!api._rateAllow(req, 'profcreate', 10)) return api.json(res, 429, { error: '创建过于频繁，请稍后再试' });
    return (async () => handleCreateProfile(api, res, await api.readBody(req)))();
  }
  if (pathname === '/api/profiles/trash' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleListTrash(api, res);
  }
  const trashRestoreMatch = pathname.match(/^\/api\/profiles\/trash\/(.+)\/restore$/);
  if (trashRestoreMatch && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (!api._rateAllow(req, 'profrestore', 10)) return api.json(res, 429, { error: '恢复过于频繁，请稍后再试' });
    return handleRestoreProfile(api, res, trashRestoreMatch[1]);
  }
  if (pathname === '/api/import/recoveries' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    let files = [];
    try {
      files = fs.readdirSync(api.saveDir).filter((f) => f.startsWith('.import-recovery-') && f.endsWith('.json'));
    } catch (_) {}
    const items = [];
    for (const name of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(api.saveDir, name), 'utf8'));
        items.push({ file: name, profileId: rec.profileId || null, residue: rec.residue || [], error: String(rec.error || '').slice(0, 120), createdAt: rec.createdAt || null });
      } catch (_) {
        items.push({ file: name, reason: 'corrupt' });
      }
    }
    return api.json(res, 200, { items });
  }
  if (pathname === '/api/import/recoveries/retry' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    return (async () => {
      const r = await retryImportRecoveries(api);
      return api.json(res, 200, { cleaned: r.cleaned, remaining: r.kept.length, kept: r.kept });
    })();
  }

  const profMatch = pathname.match(/^\/api\/profiles\/([0-9a-fA-F-]{36})(?:\/(.*))?$/);
  if (!profMatch) return null;
  const [, pid, psub = ''] = profMatch;

  const gameSubMatch = psub.match(/^games\/([^/]+)\/(.+)$/);
  if (gameSubMatch) {
    const [, gid, sub] = gameSubMatch;
    if (sub === 'history/public' && method === 'GET') {
      if (!mgmt) return api._denyManagement(res);
      return handlePublicGameHistoryEvents(api, res, pid, gid, query);
    }
    const resOrPromise = dispatchProfileGameSubRoutes(api, req, res, pid, gid, sub, query, method, mgmt);
    if (resOrPromise !== null) return resOrPromise;
  }

  if (psub === 'avatar') {
    if (method === 'GET') {
      if (!mgmt) return api._denyManagement(res);
      return handleAvatarGet(api, req, res, pid, query);
    }
    if (method === 'PUT' || method === 'DELETE') {
      if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
      if (!api._rateAllow(req, 'profavatar', 20)) return api.json(res, 429, { error: '头像操作过于频繁，请稍后再试' });
      return method === 'PUT' ? handleAvatarPut(api, req, res, pid) : handleAvatarDelete(api, req, res, pid);
    }
  }
  if (method === 'DELETE') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    return handleTrashProfile(api, res, pid);
  }
  if (psub === 'export' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return api.profileExport(res, pid);
  }
  if (!psub) {
    if (method === 'GET') {
      if (!mgmt) return api._denyManagement(res);
      return handleGetProfile(api, res, pid);
    }
    if (method === 'PATCH') {
      if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
      return (async () => handleUpdateProfile(api, res, pid, await api.readBody(req)))();
    }
  }
  if (psub === 'stats' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleProfileStats(api, res, pid);
  }
  if (psub === 'touch' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    if (!api._rateAllow(req, 'proftouch', 60)) return api.json(res, 429, { error: '过于频繁，请稍后再试' });
    return handleTouchProfile(api, res, pid);
  }
  if (psub === 'games' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleProfileGames(api, res, pid, query);
  }
  if (psub === 'history/capabilities' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handleHistoryCapabilities(api, res, pid);
  }
  if (psub === 'history/public' && method === 'GET') {
    if (!mgmt) return api._denyManagement(res);
    return handlePublicHistoryEvents(api, res, pid, query);
  }
  return null;
}

module.exports = {
  dispatchSystemAndConfig,
  dispatchCreationAndSaves,
  dispatchProfileRoutes,
  dispatchGameRoutes,
};
