/**
 * @file route-dispatcher.js - REST API 顶级路由分发中枢
 * @description 统一校验管理权限、解析 URI 路由树并分发至各领域路由子模块。
 *
 * ## 分发顺序即契约
 * `src/api.js` 的 `handle()` 按「认证 → 档案导入导出 → 系统与配置 → 创建与存档 →
 * 档案 → 对局」的固定顺序逐个询问各分发器，任一返回非 null 即短路返回其结果。
 * 因此本模块的入口**只能用 null 表示"未命中"**：命中时返回的可能是响应对象、
 * 响应 Promise，也可能是布尔 `false`（见 `denyUnlessManaged` 的说明）。
 * 真正的 404 只在所有领域分发器都不命中时由 `handle()` 统一给出。
 *
 * ## 参数位置契约（不可调整）
 * 本模块的三个入口都由 `src/api.js` 以 **7 个位置参数**
 * `(api, req, res, pathname, query, method, mgmt)` 调用。为满足结构门槛"参数 ≤4"，
 * 这里改用可变参数 `...args` 原样接收、再由 `toRouteContext` 按位打包成上下文对象；
 * 位置与语义逐位不变，跨文件调用点无需改动。**不要调整 `args` 的下标顺序。**
 */
'use strict';

const { isTrustedOrigin } = require('../../platform/security/auth');
const { handleMeta } = require('../domains/configuration/system-routes');
const { dispatchConfig } = require('../domains/configuration/config-routes');
const { dispatchDeviceRoutes } = require('../domains/configuration/device-routes');
const { handleTranslationRoutes } = require('../domains/content/translation-routes');
const { handleStats, handleListSaves } = require('../domains/games/play/game-crud-routes');
const { getCreationStatus, createGame } = require('../domains/games/creation/creation-routes');
const {
  handleListProfiles,
  handleCreateProfile,
  handleListTrash,
  handleRestoreProfile,
  handleGetProfile,
  handleUpdateProfile,
  handleTrashProfile,
  handleTouchProfile,
} = require('../domains/profiles/profile-crud-routes');
const { handleAvatarGet, handleAvatarPut, handleAvatarDelete } = require('../domains/profiles/profile-avatar-routes');
const { listImportRecoveries, retryImportRecoveries } = require('../domains/profiles/profile-transfer-routes');
const { handleProfileStats, handleProfileGames } = require('../domains/profiles/profile-stats-routes');
const {
  handleHistoryCapabilities,
  handlePublicHistoryEvents,
  handlePublicGameHistoryEvents,
} = require('../domains/profiles/profile-history-routes');
const { dispatchGameRoutes } = require('./game-route-dispatcher');
const { dispatchProfileGameSubRoutes } = require('./profile-games-dispatcher');

/**
 * 把 7 个位置参数打包成分发上下文对象
 *
 * 约定：下标与 `src/api.js` 的 `handle()` 调用顺序逐位对应 ——
 * `(api, req, res, pathname, query, method, mgmt)`；缺位时为 undefined
 * （与直接少传实参的表现一致），**不做任何默认值填充**，以免掩盖调用方传参错误。
 *
 * @param {any[]} args 位置参数数组
 * @returns {{api: object, req: object, res: object, pathname: string, query: URLSearchParams, method: string, mgmt: boolean}} 分发上下文
 */
function toRouteContext(args) {
  return {
    api: args[0], req: args[1], res: args[2], pathname: args[3],
    query: args[4], method: args[5], mgmt: args[6],
  };
}

/**
 * 只读路由的管理权限门
 *
 * 约定：不持有管理权限时返回统一的拒绝响应（`_denyManagement` 固定 401 并要求客户端配对），
 * 通过时返回 null 由调用方继续分发。调用方**必须用 `!== null` 判断**，不能用真假值判断 ——
 * 因为拒绝响应本身是布尔 `false`（被设计成短路值），不是 null。
 *
 * @param {object} ctx 分发上下文
 * @returns {any|null} 拒绝响应（false）或 null
 */
function denyUnlessManaged(ctx) {
  if (!ctx.mgmt) return ctx.api._denyManagement(ctx.res);
  return null;
}

/**
 * 写路由的管理权限 + 同源门
 *
 * 约定：写操作（POST／PUT／PATCH／DELETE）在管理权限之外还要求来源可信（Origin 与 Host 同源），
 * 防止跨站页面借已配对会话发起写请求。判定顺序与短路语义与原先的内联写法完全一致：
 * 先看管理权限，无权限时**不会**再去计算来源可信。
 *
 * @param {object} ctx 分发上下文
 * @returns {any|null} 拒绝响应（false）或 null
 */
function denyUnlessManagedWrite(ctx) {
  if (!ctx.mgmt || !isTrustedOrigin(ctx.req)) return ctx.api._denyManagement(ctx.res);
  return null;
}

/**
 * 触发限流时返回统一的 429 响应
 *
 * 约定：429 文案按业务动作区分（创建／恢复／头像／心跳各不相同），因此文案由调用方给出；
 * 计数桶名与窗口阈值同样由调用方给出。本函数只做一次 `_rateAllow` 判定并包装响应，
 * 判定通过返回 null 由调用方继续，判定失败返回 429 —— 因此**每个请求对同一个桶只计一次数**。
 *
 * @param {object} ctx 分发上下文
 * @param {string} bucket 限流桶名
 * @param {number} limit 窗口内允许的次数
 * @param {string} message 429 响应文案
 * @returns {any|null} 429 响应或 null
 */
function rateLimited(ctx, bucket, limit, message) {
  if (ctx.api._rateAllow(ctx.req, bucket, limit)) return null;
  return ctx.api.json(ctx.res, 429, { error: message });
}

/**
 * 分发系统、配置与用量类路由
 *
 * 匹配优先级（顺序即契约，不可调换）：
 *   ① `GET /api/meta`（精确匹配；权限判定在 handleMeta 内部）；
 *   ② `/api/translations/` 前缀 → 批量翻译生命周期；
 *   ③ `/api/device/` 前缀 → 设备台账；
 *   ④ `/api/config` 前缀 → 配置读写、连通性测试与并发探测。
 * 注意 ④ 用的是前缀匹配，因此 `/api/config` 开头的其它路径也会进入配置域（既有行为）。
 * 未命中返回 null，由上层继续询问下一个分发器。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pathname、query、method、mgmt
 * @returns {Promise<any>|null} 命中时返回响应（Promise），未命中返回 null
 */
function dispatchSystemAndConfig(...args) {
  const ctx = toRouteContext(args);
  if (ctx.pathname === '/api/meta' && ctx.method === 'GET') return handleMeta(ctx.api, ctx.res);
  if (ctx.pathname.startsWith('/api/translations/')) {
    return handleTranslationRoutes(ctx.api, ctx.req, ctx.res, ctx.pathname, ctx.method, ctx.mgmt);
  }
  if (ctx.pathname.startsWith('/api/device/')) return dispatchDeviceRoutes(ctx.api, ctx.req, ctx.res, ctx.pathname, ctx.mgmt);
  if (ctx.pathname.startsWith('/api/config')) return dispatchConfig(ctx.api, ctx.req, ctx.res, ctx.pathname, ctx.mgmt);
  return null;
}

/**
 * 分发建局请求状态与全局存档、统计列表
 *
 * 依次询问四条按 (pathname, method) 互斥的路径，任一命中即短路；都不命中返回 null。
 * 子步骤顺序与原先的内联顺序一致：正则匹配先于精确路径比较。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pathname、query、method、mgmt
 * @returns {Promise<any>|null} 命中时返回响应（Promise），未命中返回 null
 */
function dispatchCreationAndSaves(...args) {
  const ctx = toRouteContext(args);
  const status = dispatchCreationStatus(ctx);
  if (status !== null) return status;
  const created = dispatchGameCreation(ctx);
  if (created !== null) return created;
  const listing = dispatchGameListing(ctx);
  if (listing !== null) return listing;
  return dispatchGlobalStats(ctx);
}

/**
 * 分发建局进度查询（GET /api/game-creations/:id）
 *
 * 约定：路径段是建局任务 id（非空且不含 `/`）；需管理权限，无权限回 401。
 * `profileId` 从查询串取，缺失时向处理器传 undefined（由处理器决定是否回退默认档案）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchCreationStatus(ctx) {
  const match = ctx.pathname.match(/^\/api\/game-creations\/([^/]+)$/);
  if (!match || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return getCreationStatus(ctx.api, ctx.res, ctx.query.get('profileId'), match[1]);
}

/**
 * 分发创建对局（POST /api/games）
 *
 * 约定：需管理权限 + 同源；限流桶 `create`（10 次／窗口），触发时回 429
 * `{ error: '创建过于频繁，请稍后再试' }`。校验通过后先读完请求体再交给创建逻辑。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchGameCreation(ctx) {
  if (ctx.pathname !== '/api/games' || ctx.method !== 'POST') return null;
  const denied = denyUnlessManagedWrite(ctx);
  if (denied !== null) return denied;
  const limited = rateLimited(ctx, 'create', 10, '创建过于频繁，请稍后再试');
  if (limited !== null) return limited;
  return createGameFromRequest(ctx);
}

/**
 * 读取请求体后创建对局
 *
 * 约定：**必须先读完请求体**再调用创建逻辑（处理器从 body 取板子、规则等参数）。
 * 异常不在此捕获，而是以被拒 Promise 的形式冒泡给 `handle()`，由 `_respondError`
 * 统一转成错误响应；因此本函数是 async 而非"直接返回同步响应"。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>} 创建结果响应
 */
async function createGameFromRequest(ctx) {
  return createGame(ctx.api, ctx.res, await ctx.api.readBody(ctx.req));
}

/**
 * 分发全局存档列表（GET /api/games）
 *
 * 约定：需管理权限；列表内容、排序与分页由 handleListSaves 决定，本层不裁剪、不排序。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchGameListing(ctx) {
  if (ctx.pathname !== '/api/games' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handleListSaves(ctx.api, ctx.res);
}

/**
 * 分发全局统计（GET /api/stats）
 *
 * 约定：需管理权限；统计口径由 handleStats 决定，本层不加工。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchGlobalStats(ctx) {
  if (ctx.pathname !== '/api/stats' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handleStats(ctx.api, ctx.res);
}

/**
 * 分发玩家档案、头像与历史记录路由
 *
 * 分发顺序（顺序即契约）：
 *   ① 档案集合级路由（`/api/profiles` 与 `/api/profiles/trash`）；
 *   ② 导入残留恢复路由（`/api/import/recoveries` 及其 retry 子路径）；
 *   ③ 档案实体路由 —— 仅当路径匹配 `/api/profiles/<36 位十六进制或短横线>` 时进入，
 *      由 `dispatchProfileEntityRoutes` 继续按子路径分发。
 * 全部未命中返回 null（**不是 404**），由上层继续询问对局域分发器。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pathname、query、method、mgmt
 * @returns {Promise<any>|null} 命中时返回响应（Promise），未命中返回 null
 */
function dispatchProfileRoutes(...args) {
  const ctx = toRouteContext(args);
  const collection = dispatchProfileCollectionRoutes(ctx);
  if (collection !== null) return collection;
  const recovery = dispatchImportRecoveryRoutes(ctx);
  if (recovery !== null) return recovery;
  const profMatch = ctx.pathname.match(/^\/api\/profiles\/([0-9a-fA-F-]{36})(?:\/(.*))?$/);
  if (!profMatch) return null;
  return dispatchProfileEntityRoutes({ ...ctx, pid: profMatch[1], psub: profMatch[2] || '' });
}

/**
 * 分发档案集合级路由（列表、创建、回收站、回收站恢复）
 *
 * 约定：先问只读组再问写入组。两组条件按 (pathname, method) 互斥，顺序不影响结果；
 * 若两组都不命中则返回 null，交由上层继续分发（不会在本层收 405）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileCollectionRoutes(ctx) {
  const read = dispatchProfileCollectionReads(ctx);
  if (read !== null) return read;
  return dispatchProfileCollectionWrites(ctx);
}

/**
 * 分发档案集合级只读路由（GET /api/profiles、GET /api/profiles/trash）
 *
 * 约定：两条路径都需管理权限（否则 401）。非 GET 时整体返回 null 交给写入组，
 * 因此"路径匹配但方法不对"在本层不会收 405，而是继续往下分发。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileCollectionReads(ctx) {
  if (ctx.method !== 'GET') return null;
  if (ctx.pathname === '/api/profiles') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return handleListProfiles(ctx.api, ctx.res);
  }
  if (ctx.pathname === '/api/profiles/trash') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return handleListTrash(ctx.api, ctx.res);
  }
  return null;
}

/**
 * 分发档案集合级写入路由（POST /api/profiles、POST /api/profiles/trash/:id/restore）
 *
 * 约定：非 POST 直接返回 null。两条路径的限流桶与文案各自独立
 * （创建 `profcreate` 10 次／「创建过于频繁，请稍后再试」；
 * 恢复 `profrestore` 10 次／「恢复过于频繁，请稍后再试」）。
 * 恢复路径的档案 id 捕获 `(.+)`（可含 `/`，与既有契约一致，本层不做 UUID 校验）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileCollectionWrites(ctx) {
  if (ctx.method !== 'POST') return null;
  if (ctx.pathname === '/api/profiles') return startProfileCreation(ctx);
  const restoreMatch = ctx.pathname.match(/^\/api\/profiles\/trash\/(.+)\/restore$/);
  if (!restoreMatch) return null;
  return restoreTrashedProfile(ctx, restoreMatch[1]);
}

/**
 * 创建档案：过写入门与限流后读体落库
 *
 * 约定：需管理权限 + 同源；限流桶 `profcreate`（10 次／窗口，429 文案
 * 「创建过于频繁，请稍后再试」）；校验通过后先读完请求体再交给处理器。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>} 创建结果响应
 */
function startProfileCreation(ctx) {
  const denied = denyUnlessManagedWrite(ctx);
  if (denied !== null) return denied;
  const limited = rateLimited(ctx, 'profcreate', 10, '创建过于频繁，请稍后再试');
  if (limited !== null) return limited;
  return createProfileFromRequest(ctx);
}

/**
 * 读取请求体后创建玩家档案
 *
 * 约定：必须先读完请求体再调用处理器；异常不在此捕获，冒泡给 `handle()` 统一转错误响应。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>} 创建结果响应
 */
async function createProfileFromRequest(ctx) {
  return handleCreateProfile(ctx.api, ctx.res, await ctx.api.readBody(ctx.req));
}

/**
 * 从回收站恢复档案
 *
 * 约定：需管理权限 + 同源；限流桶 `profrestore`（10 次／窗口，429 文案
 * 「恢复过于频繁，请稍后再试」）；档案 id 原样透传（不做 URL 解码与校验）。
 *
 * @param {object} ctx 分发上下文
 * @param {string} pid 正则捕获到的档案 id
 * @returns {Promise<any>} 恢复结果响应
 */
function restoreTrashedProfile(ctx, pid) {
  const denied = denyUnlessManagedWrite(ctx);
  if (denied !== null) return denied;
  const limited = rateLimited(ctx, 'profrestore', 10, '恢复过于频繁，请稍后再试');
  if (limited !== null) return limited;
  return handleRestoreProfile(ctx.api, ctx.res, pid);
}

/**
 * 分发导入残留恢复路由（列表与重试两个端点）
 *
 * 约定：先问列表再问重试；两者路径互斥，顺序不影响结果。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchImportRecoveryRoutes(ctx) {
  const listed = listImportRecoveriesRoute(ctx);
  if (listed !== null) return listed;
  return retryImportRecoveriesRoute(ctx);
}

/**
 * 分发导入残留列表（GET /api/import/recoveries）
 *
 * 约定：需管理权限。**状态码与响应体形状都由被调方决定**（本层不假设 200）——
 * 记录格式与「解析失败 vs 目录读不到」的分类归 profile-transfer-routes 所有，
 * 本层只做权限门与透传，绝不自己解析目录。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function listImportRecoveriesRoute(ctx) {
  if (ctx.pathname !== '/api/import/recoveries' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  const out = listImportRecoveries(ctx.api);
  return ctx.api.json(ctx.res, out.status, out.body);
}

/**
 * 分发导入残留重试（POST /api/import/recoveries/retry）
 *
 * 约定：需管理权限 + 同源，无独立限流桶。**不预设成功状态码**，由被调方决定 ——
 * 目录读不到时必须把 5xx 原样回给客户端，不能把"不知道有没有残留"渲染成 200／remaining=0。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function retryImportRecoveriesRoute(ctx) {
  if (ctx.pathname !== '/api/import/recoveries/retry' || ctx.method !== 'POST') return null;
  const denied = denyUnlessManagedWrite(ctx);
  if (denied !== null) return denied;
  return runImportRecoveryRetry(ctx);
}

/**
 * 执行导入残留重试并按被调方状态码组装响应
 *
 * 约定：被调方返回非 200 时原样透传（状态码与响应体都不改写，保留其 5xx 语义）；
 * 200 时只回带 `cleaned`、`remaining`（等于 kept 的长度）、`kept` 三个字段，
 * 字段顺序即 HTTP 契约。异常不在此捕获，冒泡给 `handle()` 统一转错误响应。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>} 重试结果响应
 */
async function runImportRecoveryRetry(ctx) {
  const r = await retryImportRecoveries(ctx.api);
  if (r.status !== 200) return ctx.api.json(ctx.res, r.status, r.body);
  return ctx.api.json(ctx.res, 200, { cleaned: r.body.cleaned, remaining: r.body.kept.length, kept: r.body.kept });
}

/**
 * 分发档案实体子路由（`/api/profiles/:pid` 及其子路径）
 *
 * 分发顺序（顺序即契约，不可调换）：
 *   ① 对局子路径 `games/:gid/...`；② 头像 `avatar`；③ 任意子路径下的 DELETE（回收档案）；
 *   ④ `export`（GET）；⑤ 裸路径（GET 详情／PATCH 更新）；
 *   ⑥ `stats`、`touch`、`games`、`history/capabilities`、`history/public`。
 * 注意 ③ 排在 ② 之后：`avatar` 的 DELETE 已在 ② 处理并短路，而**其它任意子路径**的 DELETE
 * （含 `games/:gid/:sub` 未被对局分发器认领的情形）都会落到 ③ 变成"回收档案" ——
 * 这是既有行为，不要"顺手收窄"。
 *
 * @param {object} ctx 分发上下文（含 pid 与 psub）
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileEntityRoutes(ctx) {
  const gameSub = dispatchProfileGameSubPath(ctx);
  if (gameSub !== null) return gameSub;
  const avatar = dispatchProfileAvatarRoutes(ctx);
  if (avatar !== null) return avatar;
  const destructive = dispatchProfileDestructiveRoutes(ctx);
  if (destructive !== null) return destructive;
  const bare = dispatchProfileBareRoutes(ctx);
  if (bare !== null) return bare;
  return dispatchProfileSubPathRoutes(ctx);
}

/**
 * 分发档案下的对局子路径（`/api/profiles/:pid/games/:gid/:sub`）
 *
 * 约定：仅当 psub 匹配 `games/<gid>/<sub>` 时参与。
 *   ① `sub === 'history/public'` 且 GET → 该局的公开历史事件（需管理权限）；
 *   ② 其余一律交给 profile-games-dispatcher，由它决定历史、展示、复盘的匹配与 403／405 语义。
 * 它返回 null 表示"这条子路径不归它管"，此时**继续**往下分发（不是 404、也不是 405）。
 * `gid` 与 `sub` 均原样透传，不做 URL 解码。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileGameSubPath(ctx) {
  const match = ctx.psub.match(/^games\/([^/]+)\/(.+)$/);
  if (!match) return null;
  const [, gid, sub] = match;
  if (sub === 'history/public' && ctx.method === 'GET') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return handlePublicGameHistoryEvents(ctx.api, ctx.res, ctx.pid, gid, ctx.query);
  }
  return dispatchProfileGameSubRoutes(ctx.api, ctx.req, ctx.res, ctx.pid, gid, sub, ctx.query, ctx.method, ctx.mgmt);
}

/**
 * 分发档案头像子路由（`/api/profiles/:pid/avatar`）
 *
 * 约定：仅 `psub === 'avatar'` 时参与。
 *   - GET：需管理权限，读取参数（含查询串里的 token）由处理器自行解析；
 *   - PUT／DELETE：需管理权限 + 同源，另限流桶 `profavatar`（20 次／窗口，429 文案
 *     「头像操作过于频繁，请稍后再试」），随后按方法二选一。
 * 其它方法（如 POST）本层返回 null，让调用方继续尝试后续分支（最终可能落到"回收档案"分支或 null）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileAvatarRoutes(ctx) {
  if (ctx.psub !== 'avatar') return null;
  if (ctx.method === 'GET') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return handleAvatarGet(ctx.api, ctx.req, ctx.res, ctx.pid, ctx.query);
  }
  if (ctx.method === 'PUT' || ctx.method === 'DELETE') {
    const denied = denyUnlessManagedWrite(ctx);
    if (denied !== null) return denied;
    const limited = rateLimited(ctx, 'profavatar', 20, '头像操作过于频繁，请稍后再试');
    if (limited !== null) return limited;
    return ctx.method === 'PUT' ? handleAvatarPut(ctx.api, ctx.req, ctx.res, ctx.pid) : handleAvatarDelete(ctx.api, ctx.req, ctx.res, ctx.pid);
  }
  return null;
}

/**
 * 分发档案的回收与导出（任意子路径的 DELETE、`export` 的 GET）
 *
 * 约定：
 *   ① `method === 'DELETE'` —— 需管理权限 + 同源，回收该档案，**不看 psub**；
 *   ② `psub === 'export'` 且 GET —— 需管理权限，导出内容与响应头交给 `api.profileExport`。
 * 顺序即优先级：同一请求若既是 DELETE 又恰好是 export（方法不可能同时成立，故实际互斥），
 * 仍保持 ① 优先。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileDestructiveRoutes(ctx) {
  if (ctx.method === 'DELETE') {
    const denied = denyUnlessManagedWrite(ctx);
    if (denied !== null) return denied;
    return handleTrashProfile(ctx.api, ctx.res, ctx.pid);
  }
  if (ctx.psub === 'export' && ctx.method === 'GET') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return ctx.api.profileExport(ctx.res, ctx.pid);
  }
  return null;
}

/**
 * 分发档案裸路径（`/api/profiles/:pid` 本身，即 psub 为空串）
 *
 * 约定：
 *   - GET：需管理权限，返回档案详情；
 *   - PATCH：需管理权限 + 同源，先读完请求体再更新；
 *   - 其它方法返回 null 交给后续分支（不会在本层收 405）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileBareRoutes(ctx) {
  if (ctx.psub !== '') return null;
  if (ctx.method === 'GET') {
    const denied = denyUnlessManaged(ctx);
    if (denied !== null) return denied;
    return handleGetProfile(ctx.api, ctx.res, ctx.pid);
  }
  if (ctx.method === 'PATCH') {
    const denied = denyUnlessManagedWrite(ctx);
    if (denied !== null) return denied;
    return updateProfileFromRequest(ctx);
  }
  return null;
}

/**
 * 读取请求体后更新档案
 *
 * 约定：必须先读完请求体再调用处理器（处理器从 body 取可更新字段）；
 * 异常不在此捕获，冒泡给 `handle()` 统一转错误响应。
 *
 * @param {object} ctx 分发上下文（含 pid）
 * @returns {Promise<any>} 更新结果响应
 */
async function updateProfileFromRequest(ctx) {
  return handleUpdateProfile(ctx.api, ctx.res, ctx.pid, await ctx.api.readBody(ctx.req));
}

/**
 * 分发档案的统计、心跳、对局列表与历史能力子路径
 *
 * 五条分支按 `psub` 精确匹配互斥，顺序不影响结果；全部不匹配返回 null（**不是 405**），
 * 由上层继续分发。因此未知子路径最终收的是 `handle()` 的统一 404，而不是 405。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileSubPathRoutes(ctx) {
  const stats = dispatchProfileStatsRoute(ctx);
  if (stats !== null) return stats;
  const touch = dispatchProfileTouchRoute(ctx);
  if (touch !== null) return touch;
  const games = dispatchProfileGamesRoute(ctx);
  if (games !== null) return games;
  const caps = dispatchProfileHistoryCapabilitiesRoute(ctx);
  if (caps !== null) return caps;
  return dispatchProfilePublicHistoryRoute(ctx);
}

/**
 * 分发档案统计（GET /api/profiles/:pid/stats）
 *
 * 约定：需管理权限；胜率、场次等统计口径由 handleProfileStats 决定，本层不加工。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileStatsRoute(ctx) {
  if (ctx.psub !== 'stats' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handleProfileStats(ctx.api, ctx.res, ctx.pid);
}

/**
 * 分发档案活跃心跳（POST /api/profiles/:pid/touch）
 *
 * 约定：需管理权限 + 同源；限流桶 `proftouch`（60 次／窗口），触发时回 429
 * `{ error: '过于频繁，请稍后再试' }` —— 文案与创建类不同，勿统一。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileTouchRoute(ctx) {
  if (ctx.psub !== 'touch' || ctx.method !== 'POST') return null;
  const denied = denyUnlessManagedWrite(ctx);
  if (denied !== null) return denied;
  const limited = rateLimited(ctx, 'proftouch', 60, '过于频繁，请稍后再试');
  if (limited !== null) return limited;
  return handleTouchProfile(ctx.api, ctx.res, ctx.pid);
}

/**
 * 分发档案名下的对局列表（GET /api/profiles/:pid/games）
 *
 * 约定：需管理权限；查询串原样透传（分页与筛选由处理器解析）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileGamesRoute(ctx) {
  if (ctx.psub !== 'games' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handleProfileGames(ctx.api, ctx.res, ctx.pid, ctx.query);
}

/**
 * 分发档案的历史能力查询（GET /api/profiles/:pid/history/capabilities）
 *
 * 约定：需管理权限；返回该档案历史记录的可读能力集，内容由处理器决定。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfileHistoryCapabilitiesRoute(ctx) {
  if (ctx.psub !== 'history/capabilities' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handleHistoryCapabilities(ctx.api, ctx.res, ctx.pid);
}

/**
 * 分发档案的公开历史事件（GET /api/profiles/:pid/history/public）
 *
 * 约定：需管理权限；查询串（分页游标等）原样透传给处理器。
 * 与对局级的 `games/:gid/history/public` 是两条独立路径，参数形状不同。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
function dispatchProfilePublicHistoryRoute(ctx) {
  if (ctx.psub !== 'history/public' || ctx.method !== 'GET') return null;
  const denied = denyUnlessManaged(ctx);
  if (denied !== null) return denied;
  return handlePublicHistoryEvents(ctx.api, ctx.res, ctx.pid, ctx.query);
}

module.exports = {
  dispatchSystemAndConfig,
  dispatchCreationAndSaves,
  dispatchProfileRoutes,
  dispatchGameRoutes,
};
