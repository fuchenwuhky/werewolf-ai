/**
 * @file game-private-display-routes.js - 对局内特定角色的私密事件翻译与展示
 * @description 处理 GET/PUT/POST /api/games/:id/private-displays/:seq 端点。
 *
 * 语义要点（改动前请先读这里）：
 *   · **私密可见性**：只有该观察者**有权看到**的事件才能被读取或写入；
 *     读不到一律按 404（"来源不可用"）处理，**不区分"不存在"与"无权看"**——避免把
 *     "这个 seq 上有一条别人的私密事件"这件事泄漏出去；
 *   · **令牌时刻校验**：行是延迟求值的（`row()`），取行时会**重新核对令牌**，
 *     因为期间对局可能被换过身份（如重连拿到新令牌）；
 *   · **歧义即拒绝**：同一 seq 出现多条事件时按 409 拒绝，绝不"取第一条"糊过去；
 *   · **写入前核对范围**：请求体声明的 `viewerScope` 必须与令牌实际推出的范围一致。
 */
'use strict';

const HistoryDisplays = require('../../../../profiles/display/history-displays');
const PrivateDisplays = require('../../../../profiles/display/private-displays');
const { handleProfileHistoryDisplayWrite } = require('../../profiles/profile-history-display-routes');

/**
 * 令牌是否仍然对应同一个观察者（期间可能已被替换）。
 *
 * @param {object} ctx 上下文（含 api/entry/token/viewer）
 * @returns {void}
 * @throws {Error} 不一致时抛 403
 */
function assertViewerUnchanged(ctx) {
  const { api, entry, token, viewer } = ctx;
  if (api.viewerOf(entry, token) !== viewer) throw Object.assign(new Error('token 无效'), { code: 403 });
}

/**
 * 来源是否仍然可用：归属一致、档案存在且未归档、对局已开始、seq 形态合法。
 *
 * 四条的失败码刻意不同：归属/档案/未开始都按 404（对请求方而言"这份来源拿不到"），
 * seq 形态不合法按 400（是请求本身的问题）。顺序与原实现一致。
 *
 * @param {object} ctx 上下文（含 api/entry/pid/gid/seq）
 * @returns {void}
 * @throws {Error} 不可用时抛对应错误
 */
function assertSourceAvailable(ctx) {
  const { api, entry, pid, gid, seq } = ctx;
  if (!pid || api.games.get(gid) !== entry || entry.ownerProfileId !== pid) {
    throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  }
  const owner = api.profiles.get(pid);
  if (!owner || owner.archivedAt) throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  if (!entry.game.started) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
}

/**
 * 取出该 seq 上**唯一且对该观察者可见**的私密事件。
 *
 * 不可见或不存在 → 404（同一码，不给存在性预言机）；同一 seq 出现多条 → 409（歧义）。
 *
 * @param {object} ctx 上下文（含 entry/viewer/seq/scope）
 * @returns {object} 命中的事件
 * @throws {Error} 不可见/歧义时抛对应错误
 */
function findPrivateEvent(ctx) {
  const { entry, viewer, seq, scope } = ctx;
  const visible = entry.game.visibleEvents(viewer, 0);
  // 只在该观察者**可见**的事件里找：别人的私密事件根本不进入候选，避免越权读取
  const matches = visible.filter((e) => e?.seq === seq);
  if (!matches.length || !PrivateDisplays.isPrivateDisplayEvent(matches[0], scope)) {
    throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  }
  // 全量事件里也出现同 seq：说明这条 seq 不是唯一标识，宁可拒绝也不猜
  if (matches.length > 1 || entry.game.events.filter((e) => e?.seq === seq).length > 1) {
    throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
  }
  return matches[0];
}

/**
 * 构建进行中对局的私密事件展示上下文
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {string} token 身份令牌
 * @param {number} seq 事件游标
 * @returns {object} 上下文对象（含延迟求值的 `row()`）
 */
function getPrivateDisplayContext(api, entry, token, seq) {
  const viewer = api.viewerOf(entry, token);
  const scope = PrivateDisplays.scopeOf(viewer);
  if (!scope) throw Object.assign(new Error('token 无效'), { code: 403 });
  const pid = entry.ownerProfileId;
  const gid = entry.game.id;
  const ctx = { api, entry, token, viewer, seq, scope, pid, gid };
  /**
   * 延迟求值：真正要返回这一行时再逐项核对（令牌可能已变、对局可能已归档）。
   *
   * @returns {object} 投影后的私密展示行
   */
  const row = () => {
    assertViewerUnchanged(ctx);
    assertSourceAvailable(ctx);
    return PrivateDisplays.projectPrivateDisplayRow(findPrivateEvent(ctx), entry.game, true, scope);
  };
  return { pid, gid, scope, row, store: api.privateDisplays };
}

/**
 * 处理 GET /api/games/:id/private-displays/:seq 获取私密展示
 *
 * 第 5 个位置参数（seq）由**其它文件按位置传入**，用 `arguments[4]` 读取以保持位置契约。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {string} token 身份令牌
 * @returns {object} HTTP 响应
 */
function handleGamePrivateDisplayGet(api, res, entry, token) {
  const seq = arguments[4];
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
 * 第 5～7 个位置参数（seq／body／preview）由**其它文件按位置传入**，
 * 用 `arguments[4..6]` 读取以保持位置契约。
 *
 * 写入前核对 `body.viewerScope` 与令牌推出的范围一致：不一致说明调用方在替别人写，
 * 必须拒绝（否则可越权写入他人可见范围内的展示）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @returns {Promise<object>} HTTP 响应
 */
async function handleGamePrivateDisplayWrite(api, req, res, entry) {
  const seq = arguments[4];
  const body = arguments[5];
  const preview = arguments[6];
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
