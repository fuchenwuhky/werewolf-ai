/**
 * @file game-private-display-routes.js - 对局内特定角色的私密事件翻译与展示
 * @description 处理 GET/PUT/POST /api/games/:id/private-displays/:seq 端点。
 */
'use strict';

const HistoryDisplays = require('../../../../profiles/display/history-displays');
const PrivateDisplays = require('../../../../profiles/display/private-displays');
const { handleProfileHistoryDisplayWrite } = require('../../profiles/profile-history-display-routes');

/**
 * 构建进行中对局的私密事件展示上下文
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {string} token 身份令牌
 * @param {number} seq 事件游标
 * @returns {object} 上下文对象
 */
function getPrivateDisplayContext(api, entry, token, seq) {
  const viewer = api.viewerOf(entry, token);
  const scope = PrivateDisplays.scopeOf(viewer);
  if (!scope) throw Object.assign(new Error('token 无效'), { code: 403 });
  const pid = entry.ownerProfileId;
  const gid = entry.game.id;
  const row = () => {
    if (api.viewerOf(entry, token) !== viewer) throw Object.assign(new Error('token 无效'), { code: 403 });
    if (!pid || api.games.get(gid) !== entry || entry.ownerProfileId !== pid) {
      throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    }
    const owner = api.profiles.get(pid);
    if (!owner || owner.archivedAt) throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    if (!entry.game.started) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    const visible = entry.game.visibleEvents(viewer, 0);
    const matches = visible.filter((e) => e?.seq === seq);
    if (!matches.length || !PrivateDisplays.isPrivateDisplayEvent(matches[0], scope)) {
      throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    }
    if (matches.length > 1 || entry.game.events.filter((e) => e?.seq === seq).length > 1) {
      throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
    }
    return PrivateDisplays.projectPrivateDisplayRow(matches[0], entry.game, true, scope);
  };
  return { pid, gid, scope, row, store: api.privateDisplays };
}

/**
 * 处理 GET /api/games/:id/private-displays/:seq 获取私密展示
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {string} token 身份令牌
 * @param {number} seq 事件序列号
 */
function handleGamePrivateDisplayGet(api, res, entry, token, seq) {
  try {
    const c = getPrivateDisplayContext(api, entry, token, seq);
    return api.json(res, 200, HistoryDisplays.snapshot(c.row(), c.store.get(c.pid, c.gid)[c.scope] || {}, c.scope));
  } catch (e) {
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, ...(e.errorCode ? { errorCode: e.errorCode } : {}) });
  }
}

/**
 * 处理 PUT/POST /api/games/:id/private-displays/:seq 写入或预览私密展示
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {number} seq 事件序列号
 * @param {object} body 请求体数据
 * @param {boolean} preview 是否为纯预览
 */
async function handleGamePrivateDisplayWrite(api, req, res, entry, seq, body, preview) {
  try {
    const c = getPrivateDisplayContext(api, entry, body?.token, seq);
    if (body.viewerScope !== c.scope) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    return handleProfileHistoryDisplayWrite(api, req, res, c.pid, c.gid, seq, body, preview, true, c);
  } catch (e) {
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, ...(e.errorCode ? { errorCode: e.errorCode } : {}) });
  }
}

module.exports = {
  getPrivateDisplayContext,
  handleGamePrivateDisplayGet,
  handleGamePrivateDisplayWrite,
};
