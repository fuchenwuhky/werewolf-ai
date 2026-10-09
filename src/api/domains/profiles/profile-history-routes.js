/**
 * @file profile-history-routes.js - 已结束对局的公开与私密只读事件历史分页查询
 * @description 处理 GET /api/profiles/:id/games/:gid/history 与 /history/private 端点。
 */
'use strict';

const path = require('path');
const PublicHistory = require('../../../profiles/display/public-history');
const PrivateHistory = require('../../../profiles/display/private-history');
const PrivateDisplays = require('../../../profiles/display/private-displays');
const HistoryDisplays = require('../../../profiles/display/history-displays');
const { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX } = require('../../constants');
const { parsePagingInt } = require('./profile-stats-routes');

/**
 * 处理 GET /api/profiles/:id/games/:gid/history 公开对局历史查询
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {URLSearchParams} query 查询参数
 */
function handleProfileGameHistory(api, res, pid, gameId, query) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(gameId))) {
      return api.json(res, 400, { error: 'gameId 非法' });
    }
    const after = parsePagingInt(query, 'after', 0);
    if (after.error) return api.json(res, 400, { error: after.error });
    const limit = parsePagingInt(query, 'limit', HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX);
    if (limit.error) return api.json(res, 400, { error: limit.error });
    const displayLocale = query.get('displayLocale');
    if (displayLocale && !['en-US', 'zh-CN'].includes(displayLocale)) {
      return api.json(res, 400, { error: 'Invalid displayLocale' });
    }

    const history = api._ownedPublicHistory(pid, gameId);
    const pub = history.events
      .filter((e) => PublicHistory.isPublicHistoryEvent(e) && Number.isFinite(Number(e.seq)))
      .sort((a, b) => Number(a.seq) - Number(b.seq));
    const tail = pub.filter((e) => Number(e.seq) > after.value);
    const records = displayLocale ? api.historyDisplays.get(pid, gameId) : null;
    const page = tail.slice(0, limit.value).map((e) => {
      const row = PublicHistory.projectPublicHistoryRow(e, history.game, !!displayLocale);
      return records ? HistoryDisplays.applyDisplay(row, records) : row;
    });
    const nextAfter = page.length ? page[page.length - 1].seq : after.value;
    return api.json(res, 200, {
      gameId,
      finished: true,
      rows: page,
      total: tail.length,
      hasMore: page.length < tail.length,
      after: after.value,
      limit: limit.value,
      nextAfter,
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

/**
 * 处理 POST /api/profiles/:id/games/:gid/history/private/access 申请私密历史授权
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {object} body 请求体（含 viewerScope, confirmGod）
 */
function handleProfilePrivateHistoryAccess(api, res, pid, gid, body) {
  try {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !['player', 'god'].includes(body.viewerScope) ||
      (body.viewerScope === 'god' && body.confirmGod !== true)
    ) {
      throw HistoryDisplays.fail(400, 'HISTORY_PRIVATE_ACCESS_INVALID');
    }
    const source = api._ownedPublicHistory(pid, gid);
    if (source.game.finished !== true) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    if (source.game.id !== gid) throw HistoryDisplays.fail(500, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    let scope = 'god';
    if (body.viewerScope === 'player') {
      const humans = (source.game.players || []).filter((p) => p?.isHuman === true);
      if (
        humans.length !== 1 ||
        !Number.isInteger(humans[0].seat) ||
        humans[0].seat < 1 ||
        humans[0].seat > 128 ||
        source.game.players.filter((p) => p?.seat === humans[0].seat).length !== 1
      ) {
        throw HistoryDisplays.fail(404, 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE');
      }
      scope = PrivateDisplays.scopeOf(humans[0].seat);
    }
    return api.json(
      res,
      200,
      api.historyCapabilities.issue({
        profileId: pid,
        gameId: gid,
        scope,
        sourceIdentity: PrivateHistory.sourceIdentity(source),
      })
    );
  } catch (e) {
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

/**
 * 处理 GET /api/profiles/:id/games/:gid/history/private 获取私密历史列表
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {URLSearchParams} query 查询参数（含 token, after, limit）
 */
function handleProfilePrivateHistory(api, res, pid, gid, query) {
  try {
    const source = api._privateHistorySource(pid, gid, query.get('token'));
    const after = parsePagingInt(query, 'after', 0);
    const limit = parsePagingInt(query, 'limit', HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX);
    if (after.error || limit.error || (query.get('displayLocale') && !['en-US', 'zh-CN'].includes(query.get('displayLocale')))) {
      throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    }
    const counts = new Map();
    for (const e of source.events) counts.set(e?.seq, (counts.get(e?.seq) || 0) + 1);
    const visible = source.events.filter((e) => PrivateHistory.isPrivateHistoryEvent(e, source.scope)).sort((a, b) => a.seq - b.seq);
    if (visible.some((e) => counts.get(e.seq) !== 1)) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
    const tail = visible.filter((e) => e.seq > after.value);
    const records = api.privateDisplays.get(pid, gid)[source.scope] || {};
    const rows = tail.slice(0, limit.value).map((e) => {
      const row = PrivateHistory.projectPrivateHistoryRow(e, source.game, source.scope);
      return row.presentation.editable ? HistoryDisplays.applyDisplay(row, records, source.scope) : row;
    });
    return api.json(res, 200, {
      gameId: gid,
      finished: true,
      viewerScope: source.scope,
      rows,
      total: tail.length,
      hasMore: rows.length < tail.length,
      after: after.value,
      limit: limit.value,
      nextAfter: rows.length ? rows[rows.length - 1].seq : after.value,
    });
  } catch (e) {
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

/**
 * 校验并获取特定档案名下对局的已结束公开历史源数据
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {boolean} [allowLive=false] 是否允许进行中对局
 * @returns {object} 历史数据源结构
 */
function ownedPublicHistory(api, pid, gameId, allowLive = false) {
  const reject = (code, message) => { throw Object.assign(new Error(message), { code }); };
  if (api.profiles.get(pid).archivedAt) reject(404, '该档案已归档');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(gameId))) reject(400, 'gameId 非法');
  const file = path.join(api.saveDir, gameId + '.json');
  const read = api._readSaveDocStrict(file);
  const doc = read.ok ? read.doc : null;
  const live = api.games.get(gameId) || null;
  if (live?.game && live.ownerProfileId !== pid) reject(404, '对局不存在或不属于该档案');
  if ((!doc || doc.ownerProfileId !== pid) && (!live?.game || live.ownerProfileId !== pid)) {
    if (!read.ok && !read.missing) reject(500, '存档损坏，无法读取该对局历史：' + read.error);
    reject(404, '对局不存在或不属于该档案');
  }
  if (!(live?.game ? live.game.finished : doc?.game?.finished) && !(allowLive && live?.ownerProfileId === pid && live.game.started)) {
    reject(409, '该对局尚未结束，历史仅对已结束对局开放');
  }
  const lists = [live?.game?.events, doc?.game?.events, doc?.anchor?.events];
  const events = lists.find((x) => Array.isArray(x) && x.length) || lists.find(Array.isArray);
  if (!events) reject(500, '存档缺少事件流（' + path.basename(file) + '），无法生成该对局历史');
  return {
    game: live?.game || doc.game,
    events,
    savedReview: live ? live.review : doc.review,
    mock: live ? live.mock : doc.mock,
    persistence: live ? live.reviewPersistence : 'saved',
  };
}

/**
 * 校验凭证并获取私密历史数据源结构
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} token 私密授权令牌
 * @returns {object} 私密数据源结构
 */
function privateHistorySource(api, pid, gid, token) {
  const lease = api.historyCapabilities.read(token, pid, gid);
  const source = ownedPublicHistory(api, pid, gid);
  if (source.game.finished !== true || source.game.id !== gid || PrivateHistory.sourceIdentity(source) !== lease.sourceIdentity) {
    throw HistoryDisplays.fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
  }
  return { ...source, scope: lease.scope };
}

module.exports = {
  handleProfileGameHistory,
  handleProfilePrivateHistoryAccess,
  handleProfilePrivateHistory,
  ownedPublicHistory,
  privateHistorySource,
};
