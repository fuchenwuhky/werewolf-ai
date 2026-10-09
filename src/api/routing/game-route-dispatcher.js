/**
 * @file game-route-dispatcher.js - 对局实例动作与运行时路由分发器
 * @description 处理 /api/games/:id/* 下的全部子路径（视图、流、操作、打断、复盘等）。
 */
'use strict';

const { isTrustedOrigin } = require('../../platform/security/auth');
const { normalizeLocale } = require('../../../web/shared/locale-state');
const {
  handleAction,
  handleExplode,
  handleDuel,
  handleWolfTalk,
  handleTerminate,
  handleStartGame,
} = require('../domains/games/play/game-action-routes');
const {
  handleView,
  handleLogs,
  handleAgentDebug,
  handleReplay,
} = require('../domains/games/play/game-runtime-routes');
const {
  handleGameAnnotationsGet,
  handleGameAnnotationsPut,
  handleGameAnnotationDelete,
  handleGameNoteTranslationPut,
  handleGameNoteTranslationPreview,
} = require('../domains/games/play/game-notes-routes');
const {
  handleGamePrivateDisplayGet,
  handleGamePrivateDisplayWrite,
} = require('../domains/games/play/game-private-display-routes');
const {
  handleStartReview,
  handleGetReview,
} = require('../domains/games/review/game-review-routes');
const { handleStreamSubscription } = require('../transport/stream-routes');
const { handleResume } = require('../domains/games/play/game-resume-routes');

/**
 * 分发具体对局会话与运行时动作路由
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
function dispatchGameRoutes(api, req, res, pathname, query, method, mgmt) {
  const gameMatch = pathname.match(/^\/api\/games\/([^/]+)(\/.*)?$/);
  if (!gameMatch) return null;
  const id = gameMatch[1];
  const sub = gameMatch[2] || '';

  if ((sub === '/session' || sub === '/tokens') && method === 'GET') {
    const live = api.games.get(id);
    const doc = live || api.loadSaveDoc(id);
    const token = query.get('token');
    const tokenValid = !!doc && !!doc.game && !!token && !!doc.tokens && (token === doc.tokens.player || token === doc.tokens.god);
    if (sub === '/tokens') {
      if (!mgmt) return api._denyManagement(res);
    } else if (!mgmt && !tokenValid) {
      return api.json(res, 403, { error: 'token 无效' });
    }
    if (!doc || !doc.game) return api.json(res, 404, { error: '对局不存在' });
    if (sub === '/tokens') return api.json(res, 200, doc.tokens || {});
    const gm = doc.game;
    const human = (gm.players || []).find((p) => p.isHuman);
    return api.json(res, 200, {
      gameId: id,
      tokenValid,
      inMemory: !!live,
      started: !!gm.started,
      finished: !!gm.finished,
      resumable: !gm.finished && (!gm.started || !!doc.anchor),
      ownerProfileId: doc.ownerProfileId || null,
      ownerNickname: doc.ownerNicknameSnapshot || null,
      ownerEnglishName: api.ownerEnglishName(doc),
      mock: !!doc.mock,
      day: gm.day,
      phase: gm.phase,
      paused: gm.paused || null,
      contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
      me: human ? { seat: human.seat } : null,
    });
  }

  if (sub === '/resume' && method === 'POST') return (async () => handleResume(api, res, id, await api.readBody(req), mgmt))();

  const entry = api.getGame(id) || (mgmt ? null : api._ghostGame(id));
  if (!entry) return api.json(res, 404, { error: '对局不存在' });
  if (sub === '/start' && method === 'POST') return (async () => handleStartGame(api, res, entry, await api.readBody(req)))();
  if (sub === '/terminate' && method === 'POST') return (async () => handleTerminate(api, res, entry, await api.readBody(req)))();
  if (sub === '/view' && method === 'GET') return handleView(api, res, entry, query);
  if (sub === '/stream' && method === 'GET') return handleStreamSubscription(api, req, res, entry, query);
  if (sub === '/action' && method === 'POST') return (async () => handleAction(api, res, entry, await api.readBody(req)))();
  if (sub === '/explode' && method === 'POST') return (async () => handleExplode(api, res, entry, await api.readBody(req)))();
  if (sub === '/duel' && method === 'POST') return (async () => handleDuel(api, res, entry, await api.readBody(req)))();
  if (sub === '/wolftalk' && method === 'POST') return (async () => handleWolfTalk(api, res, entry, await api.readBody(req)))();
  if (sub === '/logs' && method === 'GET') return handleLogs(api, res, entry, query);
  if (sub === '/annotations' && method === 'GET') return handleGameAnnotationsGet(api, res, entry, query, req);
  if (sub === '/annotations' && method === 'PUT') return (async () => handleGameAnnotationsPut(api, res, entry, req, await api.readBody(req)))();
  if (sub === '/annotations' && method === 'DELETE') return handleGameAnnotationDelete(api, res, entry, req, query);
  if (sub === '/annotations/translation' && method === 'PUT') return (async () => handleGameNoteTranslationPut(api, res, entry, req, await api.readBody(req)))();
  if (sub === '/annotations/translation/preview' && method === 'POST') return (async () => handleGameNoteTranslationPreview(api, res, entry, req, await api.readBody(req)))();
  const privateDisplayMatch = sub.match(/^\/private-displays\/([1-9][0-9]{0,15})(\/preview)?$/);
  if (privateDisplayMatch) {
    const [, seq, preview] = privateDisplayMatch;
    if (method === 'GET' && !preview) return handleGamePrivateDisplayGet(api, res, entry, query.get('token'), Number(seq));
    if ((method === 'PUT' && !preview) || (method === 'POST' && preview)) {
      if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
      return (async () => handleGamePrivateDisplayWrite(api, req, res, entry, Number(seq), await api.readBody(req), !!preview))();
    }
    return api.json(res, 405, { error: 'Method not allowed' });
  }
  if (sub === '/agent' && method === 'GET') return handleAgentDebug(api, res, entry, query);
  if (sub === '/replay' && method === 'GET') return handleReplay(api, res, entry, query);
  if (sub === '/review' && method === 'POST') return (async () => handleStartReview(api, res, entry, await api.readBody(req)))();
  if (sub === '/review' && method === 'GET') return handleGetReview(api, res, entry, query);
  if (sub === '/review/save' && method === 'POST') return (async () => api.retryReviewSave(res, entry, await api.readBody(req)))();

  return null;
}

module.exports = {
  dispatchGameRoutes,
};
