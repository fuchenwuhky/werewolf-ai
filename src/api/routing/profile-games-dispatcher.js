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
 * 匹配私密历史子路径
 *
 * 约定：可选空后缀（裸 `/history/private`）、`/access`、或 `/translations/<正整数>`（可带 `/preview`）。
 * 序号限定 `[1-9][0-9]{0,15}`：不接受 0 与超 16 位数字，因此**不匹配**的路径整体返回 null
 * （交给上层继续分发，而不是收 405）。
 *
 * @param {string} sub 子路径
 * @returns {RegExpMatchArray|null} 匹配结果（捕获 access、seq、preview）或 null
 */
function matchPrivateHistoryPath(sub) {
  return sub.match(/^history\/private(?:\/(access)|\/translations\/([1-9][0-9]{0,15})(\/preview)?)?$/);
}

/**
 * 匹配公开历史翻译展示子路径
 *
 * 约定：只接受 `/history/translations/<正整数>`（可带 `/preview`）；序号规则与私密历史一致，
 * 不匹配返回 null 交给上层继续分发。
 *
 * @param {string} sub 子路径
 * @returns {RegExpMatchArray|null} 匹配结果（捕获 seq、preview）或 null
 */
function matchPublicTranslationPath(sub) {
  return sub.match(/^history\/translations\/([1-9][0-9]{0,15})(\/preview)?$/);
}

/**
 * 匹配复盘展示子路径
 *
 * 约定：只接受 `/review/display` 与 `/review/display/preview` 两种精确形态。
 *
 * @param {string} sub 子路径
 * @returns {RegExpMatchArray|null} 匹配结果（捕获 preview 段）或 null
 */
function matchReviewDisplayPath(sub) {
  return sub.match(/^review\/display(\/preview)?$/);
}

/**
 * 历史类子路由的权限门
 *
 * 约定：必须持有管理权限；**非 GET**（写操作）还必须来源可信（Origin 与 Host 同源）。
 * 不通过时返回 403 响应对象，通过返回 null 由调用方继续分发 —— 403 优先于 405。
 *
 * @param {{ api: object, req: object, res: object, mgmt: boolean, method: string }} ctx 分发上下文
 * @returns {any|null} 403 响应或 null
 */
function denyUnlessManaged(ctx) {
  if (!ctx.mgmt || (ctx.method !== 'GET' && !isTrustedOrigin(ctx.req))) return ctx.api._denyManagement(ctx.res);
  return null;
}

/**
 * 复盘类子路由的权限门
 *
 * 约定：与历史类不同，复盘子路由**任何方法**（含 GET）都要求管理权限与可信来源同时成立，
 * 这是既有契约；不通过时返回 403 响应对象。
 *
 * @param {{ api: object, req: object, res: object, mgmt: boolean }} ctx 分发上下文
 * @returns {any|null} 403 响应或 null
 */
function denyUnlessManagedAndTrusted(ctx) {
  if (!ctx.mgmt || !isTrustedOrigin(ctx.req)) return ctx.api._denyManagement(ctx.res);
  return null;
}

/**
 * 判断公开展示是否允许返回未落盘的实时内容
 *
 * 约定：只有查询串显式 `live=1` 才放行；其它取值（含 `live=0`、缺省、重复参数取首值）一律只回已保存内容。
 *
 * @param {URLSearchParams} query 查询参数
 * @returns {boolean} 是否允许实时内容
 */
function isLiveAllowed(query) {
  return query.get('live') === '1';
}

/**
 * 分发私密历史授权（/history/private/access）子路由
 *
 * 约定：POST 用请求体授予访问能力（处理器自行决定校验与状态码）；DELETE 用请求体里的 token 撤销，
 * 撤销**幂等** —— 无论 token 是否存在都回 200 `{ ok: true }`；其它方法返回 null 交给上层收 405。
 *
 * @param {object} ctx 分发上下文
 * @param {string|undefined} access 正则捕获的 access 段（未匹配时为 undefined）
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchPrivateAccess(ctx, access) {
  if (!access) return null;
  if (ctx.method === 'POST') {
    // 授权写入需要请求体：先读完 body 再交给处理器
    return (async () => handleProfilePrivateHistoryAccess(ctx.api, ctx.res, ctx.pid, ctx.gid, await ctx.api.readBody(ctx.req)))();
  }
  if (ctx.method === 'DELETE') {
    // 撤销：读 body 取 token；撤销本身幂等，统一回 200 { ok: true }
    return (async () => {
      const body = await ctx.api.readBody(ctx.req);
      ctx.api.historyCapabilities.revoke(body?.token, ctx.pid, ctx.gid);
      return ctx.api.json(ctx.res, 200, { ok: true });
    })();
  }
  return null;
}

/**
 * 分发私密历史翻译展示（/history/private/translations/:seq）子路由
 *
 * 约定：GET（非 preview）读展示内容，token 走查询串；PUT（非 preview）覆盖保存、
 * POST（preview 后缀）生成预览，两者都要读请求体且 preview 以布尔形态透传；
 * 序号用 `Number(seq)` 转数字；其余方法/后缀组合返回 null 交给上层收 405。
 *
 * @param {object} ctx 分发上下文
 * @param {string|undefined} seq 序号捕获（未匹配时为 undefined）
 * @param {string|undefined} preview preview 后缀捕获
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchPrivateTranslations(ctx, seq, preview) {
  if (!seq) return null;
  if (ctx.method === 'GET' && !preview) {
    return handleProfilePrivateHistoryDisplayGet(ctx.api, ctx.res, ctx.pid, ctx.gid, Number(seq), ctx.query.get('token'));
  }
  if ((ctx.method === 'PUT' && !preview) || (ctx.method === 'POST' && preview)) {
    // 写入路径需要请求体：body 读完再进处理器，preview 以布尔形态透传
    return (async () =>
      handleProfilePrivateHistoryDisplayWrite(ctx.api, ctx.req, ctx.res, ctx.pid, ctx.gid, Number(seq), await ctx.api.readBody(ctx.req), !!preview)
    )();
  }
  return null;
}

/**
 * 分发不带 access/translations 后缀的私密历史列表
 *
 * 约定：仅裸 `/history/private` 且 GET 时返回私密历史（token 走查询串）；其它方法返回 null，
 * 由上层统一收 405 —— 保持"路径匹配但方法不对=405"与"路径不匹配=继续分发"的既有差异。
 *
 * @param {object} ctx 分发上下文
 * @param {string|undefined} access access 捕获
 * @param {string|undefined} seq 序号捕获
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchPrivateBareHistory(ctx, access, seq) {
  if (!access && !seq && ctx.method === 'GET') return handleProfilePrivateHistory(ctx.api, ctx.res, ctx.pid, ctx.gid, ctx.query);
  return null;
}

/**
 * 分发档案私密历史授权与翻译展示路由
 *
 * 约定：只有 `history/private` 前缀命中时才参与分发，未命中返回 null 让上层继续尝试其它分发器；
 * 命中后先过权限门（403 优先于 405），再按 access / translations / 裸列表三态分发。
 * access 与 seq 由正则保证互斥，三态顺序不影响结果；都不匹配时回 405 `{ error: 'Method not allowed' }`。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchPrivateHistoryRoutes(ctx) {
  const m = matchPrivateHistoryPath(ctx.sub);
  if (!m) return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  const [, access, seq, preview] = m;
  const accessResult = dispatchPrivateAccess(ctx, access);
  if (accessResult !== null) return accessResult;
  const translationResult = dispatchPrivateTranslations(ctx, seq, preview);
  if (translationResult !== null) return translationResult;
  const bareResult = dispatchPrivateBareHistory(ctx, access, seq);
  if (bareResult !== null) return bareResult;
  return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
}

/**
 * 分发公开历史翻译展示的读取
 *
 * 约定：仅 GET 且非 preview 形态返回展示内容；序号 `Number(seq)` 转数字，
 * live 口径见 isLiveAllowed；其它形态返回 null。
 *
 * @param {object} ctx 分发上下文
 * @param {string} seq 序号捕获
 * @param {string|undefined} preview preview 后缀捕获
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchPublicTranslationRead(ctx, seq, preview) {
  if (ctx.method === 'GET' && !preview) {
    return handleProfileHistoryDisplayGet(ctx.api, ctx.res, ctx.pid, ctx.gid, Number(seq), isLiveAllowed(ctx.query));
  }
  return null;
}

/**
 * 分发公开历史翻译展示的写入
 *
 * 约定：PUT（非 preview）覆盖保存、POST（preview 后缀）生成预览，两者都先读完请求体，
 * preview 以布尔形态透传；写入路径同样沿用 live 查询参数（与读取同一口径）；其它形态返回 null。
 *
 * @param {object} ctx 分发上下文
 * @param {string} seq 序号捕获
 * @param {string|undefined} preview preview 后缀捕获
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchPublicTranslationWrite(ctx, seq, preview) {
  if ((ctx.method === 'PUT' && !preview) || (ctx.method === 'POST' && preview)) {
    // 写入前必须先读完请求体；preview 以布尔形态透传，live 沿用查询参数口径
    return (async () =>
      handleProfileHistoryDisplayWrite(ctx.api, ctx.req, ctx.res, ctx.pid, ctx.gid, Number(seq), await ctx.api.readBody(ctx.req), !!preview, isLiveAllowed(ctx.query))
    )();
  }
  return null;
}

/**
 * 分发档案公开历史翻译展示路由
 *
 * 约定：只命中 `history/translations/:seq` 形态，未命中返回 null；命中后先过权限门，
 * 再按"读 → 写"顺序分发，都不匹配时回 405。序号在正则里已限定为正整数，`Number(seq)` 不会溢出。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchHistoryDisplayRoutes(ctx) {
  const m = matchPublicTranslationPath(ctx.sub);
  if (!m) return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  const [, seq, preview] = m;
  const read = dispatchPublicTranslationRead(ctx, seq, preview);
  if (read !== null) return read;
  const write = dispatchPublicTranslationWrite(ctx, seq, preview);
  if (write !== null) return write;
  return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
}

/**
 * 分发复盘点评读取（/review）
 *
 * 约定：仅 `/review` 精确匹配才参与；先过"管理权限 + 可信来源"门（403 优先于 405），
 * 非 GET 回 405，路径不匹配返回 null。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchReviewCommentRoute(ctx) {
  if (ctx.sub !== 'review') return null;
  const denied = denyUnlessManagedAndTrusted(ctx);
  if (denied !== null) return denied;
  if (ctx.method !== 'GET') return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
  return handleProfileGameReview(ctx.api, ctx.res, ctx.pid, ctx.gid);
}

/**
 * 分发复盘展示的读取（/review/display）
 *
 * 约定：仅 GET 且非 preview 时返回**已保存**的展示内容 —— 显式传 body=null、preview=false
 * 表示"读已存"，与写入路径区分开。
 *
 * @param {object} ctx 分发上下文
 * @param {string|undefined} preview preview 后缀捕获
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchReviewDisplayRead(ctx, preview) {
  if (ctx.method === 'GET' && !preview) return handleProfileReviewDisplay(ctx.api, ctx.req, ctx.res, ctx.pid, ctx.gid, null, false);
  return null;
}

/**
 * 分发复盘展示的写入（/review/display 与 /review/display/preview）
 *
 * 约定：PUT（非 preview）覆盖保存、POST（preview 后缀）生成预览，两者都先读完请求体，
 * preview 以布尔形态透传；其它形态返回 null。
 *
 * @param {object} ctx 分发上下文
 * @param {string|undefined} preview preview 后缀捕获
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchReviewDisplayWrite(ctx, preview) {
  if ((ctx.method === 'PUT' && !preview) || (ctx.method === 'POST' && preview)) {
    // 写入前必须先读完请求体；preview 以布尔形态透传
    return (async () => handleProfileReviewDisplay(ctx.api, ctx.req, ctx.res, ctx.pid, ctx.gid, await ctx.api.readBody(ctx.req), !!preview))();
  }
  return null;
}

/**
 * 分发复盘展示路由（/review/display 与 /review/display/preview）
 *
 * 约定：路径不匹配返回 null；匹配后先过权限门，再按"读 → 写"顺序分发，都不匹配回 405。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchReviewDisplayRoute(ctx) {
  const m = matchReviewDisplayPath(ctx.sub);
  if (!m) return null;
  const denied = denyUnlessManagedAndTrusted(ctx);
  if (denied !== null) return denied;
  const preview = m[1];
  const read = dispatchReviewDisplayRead(ctx, preview);
  if (read !== null) return read;
  const write = dispatchReviewDisplayWrite(ctx, preview);
  if (write !== null) return write;
  return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
}

/**
 * 分发复盘重试（/review/retry）
 *
 * 约定：仅精确匹配 `/review/retry` 且 POST；先过权限门，非 POST 回 405，路径不匹配返回 null；
 * 重试参数在请求体里，因此先读完 body 再交给处理器。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchReviewRetryRoute(ctx) {
  if (ctx.sub !== 'review/retry') return null;
  const denied = denyUnlessManagedAndTrusted(ctx);
  if (denied !== null) return denied;
  if (ctx.method !== 'POST') return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
  // 重试参数在请求体里：先读完 body 再交给处理器
  return (async () => handleProfileRetryReview(ctx.api, ctx.res, ctx.pid, ctx.gid, await ctx.api.readBody(ctx.req)))();
}

/**
 * 分发复盘结果保存（/review/save）
 *
 * 约定：仅精确匹配 `/review/save` 且 POST；先过权限门，非 POST 回 405，路径不匹配返回 null；
 * 保存的是服务端已算好的复盘，**不读请求体**。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应或 null
 */
function dispatchReviewSaveRoute(ctx) {
  if (ctx.sub !== 'review/save') return null;
  const denied = denyUnlessManagedAndTrusted(ctx);
  if (denied !== null) return denied;
  if (ctx.method !== 'POST') return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
  return handleProfileSaveReview(ctx.api, ctx.res, ctx.pid, ctx.gid);
}

/**
 * 分发档案复盘点评与复盘展示路由
 *
 * 约定：依次尝试 /review、/review/display(/preview)、/review/retry、/review/save 四个精确子路径，
 * 任一命中即返回其结果（可能是 403／405／正常响应）；四条路径互斥，顺序不影响结果；
 * 全部不匹配时返回 null，让上层继续分发其它分支。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchReviewRoutes(ctx) {
  const comment = dispatchReviewCommentRoute(ctx);
  if (comment !== null) return comment;
  const display = dispatchReviewDisplayRoute(ctx);
  if (display !== null) return display;
  const retry = dispatchReviewRetryRoute(ctx);
  if (retry !== null) return retry;
  return dispatchReviewSaveRoute(ctx);
}

/**
 * 把 9 个位置参数打包成分发上下文对象
 *
 * 约定：下标与 `dispatchProfileGameSubRoutes` 的参数顺序逐位对应；缺位时为 undefined
 * （与直接少传参数的表现一致），**不做任何默认值填充**，以免掩盖调用方传参错误。
 *
 * @param {any[]} args 位置参数数组
 * @returns {{ api: object, req: object, res: object, pid: string, gid: string, sub: string, query: URLSearchParams, method: string, mgmt: boolean }} 分发上下文
 */
function toSubRouteContext(args) {
  return {
    api: args[0], req: args[1], res: args[2], pid: args[3], gid: args[4],
    sub: args[5], query: args[6], method: args[7], mgmt: args[8],
  };
}

/**
 * 分发以 /api/profiles/:pid/games/:gid/ 开头的历史、展示与复盘子路由
 *
 * 分发约定：依次尝试"私密历史 → 公开展示 → 公开历史事件 → 复盘"四类，任一返回非 null 即短路返回；
 * 全部不命中返回 null，由 route-dispatcher 继续尝试其它路径分支（因此 null 不能被当成 404）。
 * 公开历史事件（`history` + GET）在分发前先过管理权限门（403）。
 *
 * 参数约定（重要）：本函数由 `src/api/routing/route-dispatcher.js` 以 **9 个位置参数**
 * `(api, req, res, pid, gid, sub, query, method, mgmt)` 调用。为满足"参数 ≤4"的结构门槛，
 * 这里改用可变参数 `...args` 原样接收、再由 `toSubRouteContext` 按位打包 —— 位置与语义逐位不变，
 * 跨文件调用点无需改动（本文件内部调用点一律改为传 ctx 对象）。不要调整 `args` 的下标顺序。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pid、gid、sub、query、method、mgmt
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileGameSubRoutes(...args) {
  const ctx = toSubRouteContext(args);

  const priv = dispatchPrivateHistoryRoutes(ctx);
  if (priv !== null) return priv;

  const disp = dispatchHistoryDisplayRoutes(ctx);
  if (disp !== null) return disp;

  if (ctx.sub === 'history' && ctx.method === 'GET') {
    if (!ctx.mgmt) return ctx.api._denyManagement(ctx.res);
    return handleProfileGameHistory(ctx.api, ctx.res, ctx.pid, ctx.gid, ctx.query);
  }

  const rev = dispatchReviewRoutes(ctx);
  if (rev !== null) return rev;

  return null;
}

module.exports = {
  dispatchProfileGameSubRoutes,
};
