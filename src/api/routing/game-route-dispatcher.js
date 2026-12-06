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
 * 位置契约（为什么用可变参数）：调用方固定按
 * `dispatchGameRoutes(api, req, res, pathname, query, method, mgmt)` 传 7 个位置参数，
 * 而结构门槛要求形参不超过 4 个。这里把后四位收进 `...args`，**跨文件调用点一行都不用改**，
 * 位置与语义完全不变；本文件内部所有分发器统一接收一个 ctx 对象，因此也不再需要长形参表。
 *
 * 返回约定：命中子路径时返回该分支的响应——可能是待 await 的 Promise，也可能是
 * "已经写出响应体、返回 undefined"的同步分支，调用方一律按"非 null 即已处理"对待；
 * 完全没命中时返回 null，交由上层继续兜底。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {...any} args 依次为 pathname、URLSearchParams query、string method、boolean mgmt
 * @returns {Promise<any>|any|null} 响应或 null（未命中）
 */
function dispatchGameRoutes(api, req, res, ...args) {
  const [pathname, query, method, mgmt] = args;
  const gameMatch = pathname.match(/^\/api\/games\/([^/]+)(\/.*)?$/);
  if (!gameMatch) return null;
  const ctx = { api, req, res, query, method, mgmt, id: gameMatch[1], sub: gameMatch[2] || '' };
  if ((ctx.sub === '/session' || ctx.sub === '/tokens') && method === 'GET') return dispatchSessionRoute(ctx);
  if (ctx.sub === '/resume' && method === 'POST') return dispatchResume(ctx);
  const entry = resolveGameEntry(api, ctx.id, mgmt);
  if (!entry) return api.json(res, 404, { error: '对局不存在' });
  return dispatchEntryRoutes(ctx, entry);
}

/**
 * 解析对局 Entry：优先取内存实例。
 *
 * 约定：管理会话在没有内存实例时不再降级为"幽灵对局"（管理方应看到 404 而不是半个对局）；
 * 非管理会话允许用幽灵 Entry，让只读接口在进程重启后仍能应答历史对局。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} id 对局 ID
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {object|null} 对局 Entry 或 null
 */
function resolveGameEntry(api, id, mgmt) {
  const live = api.getGame(id);
  if (live) return live;
  return mgmt ? null : api._ghostGame(id);
}

/**
 * 处理 GET /api/games/:id/session 与 /tokens 的会话元数据查询。
 *
 * 约定：/tokens 仅管理会话可读；/session 允许管理会话或持有玩家/上帝令牌的调用方读取。
 * 两条分支都先判权限、再判存档是否存在，因此无权访问时不会泄露"这局是否存在"。
 *
 * @param {object} ctx 路由上下文（api、req、res、id、sub、query、method、mgmt）
 * @returns {Promise<any>|any} 响应
 */
function dispatchSessionRoute(ctx) {
  const { api, res, id, sub, query, mgmt } = ctx;
  const live = api.games.get(id);
  const doc = live || api.loadSaveDoc(id);
  const tokenValid = isSessionTokenValid(doc, query.get('token'));
  if (sub === '/tokens') return respondTokens(api, res, doc, mgmt);
  if (!mgmt && !tokenValid) return api.json(res, 403, { error: 'token 无效' });
  if (!doc || !doc.game) return api.json(res, 404, { error: '对局不存在' });
  return api.json(res, 200, buildSessionPayload(api, doc, { live, id, tokenValid }));
}

/**
 * 判断请求携带的 token 是否命中该对局的玩家令牌或上帝令牌。
 *
 * 约定：存档不存在、缺少 game 或未携带 token 时一律判为无效；
 * 令牌必须与存档里保存的原文完全相等，不做任何模糊或前缀匹配。
 *
 * @param {object|null} doc 存档文档或内存对局文档
 * @param {string|null} token 查询参数里的 token
 * @returns {boolean} 是否有效
 */
function isSessionTokenValid(doc, token) {
  if (!doc || !doc.game || !token || !doc.tokens) return false;
  return token === doc.tokens.player || token === doc.tokens.god;
}

/**
 * 应答 /tokens：仅管理会话可读，且存档必须真实存在。
 *
 * 约定：先判权限再判存在性，无权访问一律返回管理权限拒绝（不暴露对局是否存在）；
 * 这条路径下发的是令牌原文，因此绝不能放宽权限判定。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object|null} doc 存档文档或内存对局文档
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {any} 响应
 */
function respondTokens(api, res, doc, mgmt) {
  if (!mgmt) return api._denyManagement(res);
  if (!doc || !doc.game) return api.json(res, 404, { error: '对局不存在' });
  return api.json(res, 200, doc.tokens || {});
}

/**
 * 组装 /session 响应体：对局进度、可恢复性、归属信息与真人座位。
 *
 * 约定：字段名与形状是前端契约，只能增不能改；resumable 表示"未终局且（未开局或带锚点）"，
 * inMemory 表示本次由内存实例应答（调用方据此判断能否直接下发动作）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} doc 存档文档或内存对局文档
 * @param {{ live: object|undefined, id: string, tokenValid: boolean }} info 本次查询上下文
 * @returns {object} 响应体
 */
function buildSessionPayload(api, doc, info) {
  const gm = doc.game;
  // 查找回调：取真人玩家（每局至多一个），找不到表示观战或无真人
  const human = (gm.players || []).find((p) => p.isHuman);
  return {
    gameId: info.id,
    tokenValid: info.tokenValid,
    inMemory: !!info.live,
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
  };
}

/**
 * 处理 POST /api/games/:id/resume：先读取 JSON 请求体，再交给恢复处理器。
 *
 * 约定：请求体读取失败时返回的 Promise 直接拒绝，由上层统一错误封包；
 * 恢复可能重建内存实例，因此这条分支必须先于 Entry 解析执行（否则会被 404 拦掉）。
 *
 * @param {object} ctx 路由上下文
 * @returns {Promise<any>} 恢复处理器结果
 */
async function dispatchResume(ctx) {
  const { api, req, res, id, mgmt } = ctx;
  return handleResume(api, res, id, await api.readBody(req), mgmt);
}

/**
 * 对局子路径分发器链：按序调用，首个非 null 结果即为最终响应。
 *
 * 约定：链上各分发器覆盖的 (子路径, HTTP 方法) 组合互不重叠，因此顺序只影响可读性、
 * 不影响命中结果；新增子路径时把新分发器追加到链尾即可。
 */
const ENTRY_ROUTE_GROUPS = Object.freeze([
  dispatchActionRoutes,
  dispatchQueryRoutes,
  dispatchNoteRoutes,
  dispatchNoteTranslationRoutes,
  dispatchPrivateDisplayRoute,
  dispatchReviewRoutes,
]);

/**
 * 分发已定位到对局实例之后的子路径路由。
 *
 * 约定：依次询问各分发器，谁先给出非 null 结果就立即短路返回——已经写出响应体的分支
 * 返回 undefined，同样算"已处理"；全部不匹配时返回 null，交回上层兜底。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|any|null} 响应或 null
 */
function dispatchEntryRoutes(ctx, entry) {
  for (const group of ENTRY_ROUTE_GROUPS) {
    const result = group(ctx, entry);
    if (result !== null) return result;
  }
  return null;
}

/**
 * 分发动作类 POST 子路径（开局、终止、行动、自爆、决斗、狼人发言）。
 *
 * 约定：这些分支形状一致——先读 JSON 请求体再交给处理器；请求体解析失败时返回的
 * Promise 拒绝，由上层统一封包，绝不会出现"先写成功响应再报错"的半成品。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|null} 响应 Promise；子路径不匹配返回 null
 */
function dispatchActionRoutes(ctx, entry) {
  const { sub, method } = ctx;
  if (method !== 'POST') return null;
  if (sub === '/start') return dispatchWithBody(ctx, entry, handleStartGame);
  if (sub === '/terminate') return dispatchWithBody(ctx, entry, handleTerminate);
  if (sub === '/action') return dispatchWithBody(ctx, entry, handleAction);
  if (sub === '/explode') return dispatchWithBody(ctx, entry, handleExplode);
  if (sub === '/duel') return dispatchWithBody(ctx, entry, handleDuel);
  if (sub === '/wolftalk') return dispatchWithBody(ctx, entry, handleWolfTalk);
  return null;
}

/**
 * 分发只读查询类 GET 子路径（视图、事件流、日志、智能体调试、复盘回放）。
 *
 * 约定：全部只读，不改动对局进程与存档；/stream 额外需要原始 req 以建立长连接，
 * 其响应可能长时间不结束，因此这里只负责把请求原样交出去。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|any|null} 响应或 null
 */
function dispatchQueryRoutes(ctx, entry) {
  const { api, req, res, sub, query, method } = ctx;
  if (method !== 'GET') return null;
  if (sub === '/view') return handleView(api, res, entry, query);
  if (sub === '/stream') return handleStreamSubscription(api, req, res, entry, query);
  if (sub === '/logs') return handleLogs(api, res, entry, query);
  if (sub === '/agent') return handleAgentDebug(api, res, entry, query);
  if (sub === '/replay') return handleReplay(api, res, entry, query);
  return null;
}

/**
 * 分发对局批注的读、写、删子路径。
 *
 * 约定：三条分支都要求子路径恰为 /annotations；GET 与 DELETE 走查询参数鉴权，
 * PUT 需要读 JSON 请求体；三者都只碰批注数据，不改动对局进程本身。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|any|null} 响应或 null
 */
function dispatchNoteRoutes(ctx, entry) {
  const { api, req, res, sub, query, method } = ctx;
  if (sub !== '/annotations') return null;
  if (method === 'GET') return handleGameAnnotationsGet(api, res, entry, query, req);
  if (method === 'DELETE') return handleGameAnnotationDelete(api, res, entry, req, query);
  if (method === 'PUT') return dispatchWithBodyAndReq(ctx, entry, handleGameAnnotationsPut);
  return null;
}

/**
 * 分发批注翻译的写入与预览子路径。
 *
 * 约定：两者都要读 JSON 请求体并需要原始 req；预览只计算不落盘，写入才改存档。
 * 其余方法一律不匹配，交回上层兜底。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|null} 响应 Promise；子路径不匹配返回 null
 */
function dispatchNoteTranslationRoutes(ctx, entry) {
  const { sub, method } = ctx;
  if (sub === '/annotations/translation' && method === 'PUT') {
    return dispatchWithBodyAndReq(ctx, entry, handleGameNoteTranslationPut);
  }
  if (sub === '/annotations/translation/preview' && method === 'POST') {
    return dispatchWithBodyAndReq(ctx, entry, handleGameNoteTranslationPreview);
  }
  return null;
}

/**
 * 分发私有展示（按座次快照的发言与夜间信息）的读取与写入子路径。
 *
 * 约定：GET 凭 token 读取，不做管理权限校验（玩家只看自己那份）；写入（PUT 与预览 POST）
 * 必须是管理会话且来源可信，否则统一按管理权限拒绝；序号限 1~16 位正整数，其余一律 405。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|any|null} 响应；子路径不匹配返回 null
 */
function dispatchPrivateDisplayRoute(ctx, entry) {
  const { api, req, res, sub, query, method, mgmt } = ctx;
  const m = sub.match(/^\/private-displays\/([1-9][0-9]{0,15})(\/preview)?$/);
  if (!m) return null;
  const [, seq, preview] = m;
  if (method === 'GET' && !preview) return handleGamePrivateDisplayGet(api, res, entry, query.get('token'), Number(seq));
  if ((method === 'PUT' && !preview) || (method === 'POST' && preview)) {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    return dispatchPrivateDisplayWrite(ctx, entry, Number(seq), !!preview);
  }
  return api.json(res, 405, { error: 'Method not allowed' });
}

/**
 * 读取 JSON 请求体后调用私有展示写入处理器。
 *
 * 约定：参数顺序与旧实现一致（api、req、res、entry、序号、body、是否预览）；
 * 读体失败时返回的 Promise 拒绝，不写出任何成功响应。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @param {number} seq 座次序号
 * @param {boolean} preview 是否只预览不落盘
 * @returns {Promise<any>} 处理器结果
 */
async function dispatchPrivateDisplayWrite(ctx, entry, seq, preview) {
  const { api, req, res } = ctx;
  return handleGamePrivateDisplayWrite(api, req, res, entry, seq, await api.readBody(req), preview);
}

/**
 * 分发复盘相关子路径（发起复盘、查询复盘、失败后重试落盘）。
 *
 * 约定：/review/save 的处理器挂在 api 上且不接收 api 自身，这里用一个适配回调补齐成
 * 统一的 (api, res, entry, body) 形态；两个 POST 都要读 JSON 请求体，GET 只读查询。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @returns {Promise<any>|any|null} 响应或 null
 */
function dispatchReviewRoutes(ctx, entry) {
  const { api, res, sub, query, method } = ctx;
  if (sub === '/review/save' && method === 'POST') {
    // 适配回调：api.retryReviewSave 自身即持有 api，这里补齐成 (api, res, entry, body) 统一形态
    return dispatchWithBody(ctx, entry, (a, r, e, body) => a.retryReviewSave(r, e, body));
  }
  if (sub === '/review' && method === 'POST') return dispatchWithBody(ctx, entry, handleStartReview);
  if (sub === '/review' && method === 'GET') return handleGetReview(api, res, entry, query);
  return null;
}

/**
 * 读取 JSON 请求体后调用统一形态的动作处理器。
 *
 * 约定：与旧的立即执行异步箭头 `(async () => handler(api, res, entry, await api.readBody(req)))()`
 * 等价——同步发起读取、以 Promise 形式返回处理器结果；读体失败时 Promise 拒绝而非静默返回。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @param {Function} handler 形如 (api, res, entry, body) 的处理器
 * @returns {Promise<any>} 处理器结果
 */
async function dispatchWithBody(ctx, entry, handler) {
  const { api, req, res } = ctx;
  return handler(api, res, entry, await api.readBody(req));
}

/**
 * 读取 JSON 请求体后调用需要原始 req 的处理器。
 *
 * 约定：处理器形态为 (api, res, entry, req, body)；读体失败时 Promise 拒绝，
 * 由上层统一错误封包，不会出现"只读了半个请求体就当成功"的情况。
 *
 * @param {object} ctx 路由上下文
 * @param {object} entry 对局 Entry
 * @param {Function} handler 形如 (api, res, entry, req, body) 的处理器
 * @returns {Promise<any>} 处理器结果
 */
async function dispatchWithBodyAndReq(ctx, entry, handler) {
  const { api, req, res } = ctx;
  return handler(api, res, entry, req, await api.readBody(req));
}

module.exports = {
  dispatchGameRoutes,
};
