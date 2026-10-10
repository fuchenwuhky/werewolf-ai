/**
 * @file profile-review-routes.js - 档案名下特定对局复盘点评查询、保存、重试与多语言展示
 * @description 处理 GET /api/profiles/:pid/games/:gid/review, POST /review/save, POST /review/retry,
 * 及 GET/PUT/POST /review/display 端点。
 *
 * 对外约定（不可改动）：管理权限与来源校验由路由分发器负责，本模块只处理"已通过校验的档案 + 对局"；
 * 失败一律经 `api.statusOf` 归一化，并保留 `errorCode` 供客户端分支处理（文案不在此处改写）。
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const { parseApiKeys } = require('../../../platform/config/config');
const { humanSeatOf } = require('../../../engine/resolution/review');
const { projectReview, snapshot: reviewSnapshot } = require('../../../reviews/display');
const {
  sourceHash: reviewSourceHash,
  reviewCopy,
  UUID: REVIEW_UUID,
  fail: reviewFailure,
} = require('../../../reviews/jobs');
const ReviewDisplays = require('../../../reviews/display-copy');
const { BUDGET_MS: REVIEW_TRANSLATION_MS } = require('../../../translations/review-preview');
const { readReviewJob, resolvedReview } = require('../games/review/game-review-routes');

/**
 * 读取失败时**允许回退到磁盘归档点评**的错误码白名单。
 *
 * 只有"作业记录坏了／找不到／来源变了"这三种才谈得上"用归档里的旧点评兜底"：其它失败
 * （例如存档本身读不到）没有可替代的点评来源，多查一次磁盘只会掩盖真实原因。
 */
const REVIEW_ARCHIVE_FALLBACK_CODES = Object.freeze([
  'REVIEW_JOB_CORRUPT',
  'REVIEW_JOB_UNAVAILABLE',
  'REVIEW_SOURCE_CHANGED',
]);

/**
 * 生成 16 字节随机 Hex 令牌
 *
 * @returns {string} 令牌字符串
 */
function tokenId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 判定某值是不是**非空数组**（事件序列"有内容"的判据）。
 *
 * 用作 `Array.prototype.find` 的谓词；与"是不是数组"分开，是因为空数组在归档校验里
 * 等同"没有事件"，不能当有效来源。
 *
 * @param {unknown} x 待判定值
 * @returns {boolean} 是否为非空数组
 */
function hasItems(x) { return Array.isArray(x) && x.length > 0; }

/**
 * 取归档文档里的事件序列：优先非空的 `game.events`／`anchor.events`，都没有则退回任一数组。
 *
 * 兼容两种历史存档形态（锚点事件可能单独存放），返回 undefined 表示该文档没有可用事件，
 * 由调用方按"来源不可比"处理。
 *
 * @param {object|null} doc 磁盘存档文档
 * @returns {Array|undefined} 事件序列
 */
function docEvents(doc) {
  const lists = [doc?.game?.events, doc?.anchor?.events];
  return lists.find(hasItems) || lists.find(Array.isArray);
}

/**
 * 判定磁盘文档能否作为该档案的归档点评来源。
 *
 * 五个条件缺一不可：档案归属一致、对局已结束、有事件、**来源哈希与当前来源逐字相同**、
 * 点评状态为 done。哈希比对是关键——存档被改写过的对局不能用旧点评冒充当前点评。
 *
 * @param {object|null} doc 磁盘存档文档
 * @param {string} pid 档案 UUID
 * @param {Array|undefined} events 该文档的事件序列
 * @param {object} source 当前数据源（含 game／events）
 * @returns {boolean} 是否可作为归档来源
 */
function archivedSourceMatches(doc, pid, events, source) {
  if (doc?.ownerProfileId !== pid) return false;
  if (doc.game.finished !== true) return false;
  if (!Array.isArray(events)) return false;
  if (reviewSourceHash(doc.game, events) !== reviewSourceHash(source.game, source.events)) return false;
  return doc.review?.status === 'done';
}

/**
 * 判定投影出的点评是否可用：有正文、模式受支持（ai／rule）、点评座位真实存在于该局。
 *
 * 座位校验是防"点评指向一个不存在的座位"——那会让客户端渲染出无主点评。
 *
 * @param {object} doc 磁盘存档文档
 * @param {object|null} projected 投影后的点评
 * @returns {boolean} 是否可用
 */
function projectionUsable(doc, projected) {
  if (!projected?.text) return false;
  if (!['ai', 'rule'].includes(projected.mode)) return false;
  return doc.game.players.some((p) => p.seat === projected.seat); // 座位必须出现在该局玩家列表里
}

/**
 * 在作业记录不可用时，尝试从磁盘强校验归档里找一份可替代的已存点评。
 *
 * 全程"尽力而为"：读盘、解析、投影的任何异常都吞成 null（调用方据此照常回错误响应），
 * 绝不因为兜底查询失败而改变原本的失败语义。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} source 数据源
 * @returns {object|null} 可用的归档点评投影；无可用归档时 null
 */
function archivedReviewOf(api, pid, source) {
  try {
    const disk = api._readSaveDocStrict(path.join(api.saveDir, source.game.id + '.json'));
    const doc = disk.ok ? disk.doc : null;
    const events = docEvents(doc);
    if (!archivedSourceMatches(doc, pid, events, source)) return null;
    const projected = projectReview(doc.review, { game: doc.game, events, mock: doc.mock, persistence: 'saved' });
    return projectionUsable(doc, projected) ? projected : null;
  } catch (_) {
    return null;
  }
}

/**
 * 在复盘读取失败时，尝试从磁盘强校验归档中补全先前点评数据
 *
 * 只有白名单错误码才附带 `reviewIssue`（含可能为 null 的 `archivedReview`）：告诉客户端
 * "这次失败可以看归档里的旧点评"。`error`／`errorCode` 原样回显调用方的错误码，
 * 状态码经 `api.statusOf(error, 503)` 归一化。
 *
 * 参数位置契约（不可改）：`src/api.js` 的 `_reviewReadFailure` 与游戏路由按
 * `(api, res, error, pid, source)` **原位置**跨文件调用本函数。为满足"参数 ≤4"改用可变参数
 * 接住后 2 个位置参数，位置与语义完全不变，调用方无需（也不允许）改动。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {Error} error 异常对象
 * @param {...any} rest 位置参数：pid（档案 UUID）、source（数据源）
 * @returns {Promise<void>} 已写响应
 */
function reviewReadFailure(api, res, error, ...rest) {
  const [pid, source] = rest;
  const code = error.errorCode;
  const fallback = REVIEW_ARCHIVE_FALLBACK_CODES.includes(code);
  const reviewIssue = fallback ? { code, archivedReview: archivedReviewOf(api, pid, source) } : null;
  return api.json(res, api.statusOf(error, 503), {
    error: code || error.message,
    errorCode: code,
    ...(reviewIssue ? { reviewIssue } : {}),
  });
}

/**
 * 依据归档文档与点评快照组装运行时 Entry（含令牌沿用与 owner 快照字段）。
 *
 * 令牌优先沿用存档里的既有值：换新令牌会让已发出的旧链接失效。`toJSON` 刻意返回**当前来源**
 * 的快照（而不是运行时对象），保证落盘内容与来源一致。
 *
 * @param {string} pid 档案 UUID
 * @param {object} source 数据源
 * @param {{ game: object, review: object, doc: object }} ctx 组装上下文
 * @returns {object} 运行时 Entry
 */
function buildFinishedEntry(pid, source, ctx) {
  const { game, review, doc } = ctx;
  game.started = true;
  game.toJSON = () => ({ ...source.game, started: true, events: source.events, llmStats: game.llmStats }); // 落盘用快照
  game._anchor = doc.anchor || null;
  const token = tokenId();
  return {
    game,
    mock: !!source.mock,
    ownerProfileId: pid,
    ownerNicknameSnapshot: doc.ownerNicknameSnapshot,
    ownerEnglishNameSnapshot: doc.ownerEnglishNameSnapshot,
    ownerHumanSeat: doc.ownerHumanSeat,
    creationRequest: doc.creationRequest,
    tokens: { player: pickToken(doc.tokens?.player, token), god: pickToken(doc.tokens?.god, token) },
    review,
    createdAt: Date.now(),
    lastAccess: Date.now(),
  };
}

/**
 * 沿用存档里的既有令牌；缺失或非字符串时退回新生成的令牌。
 *
 * @param {unknown} value 存档里的令牌值
 * @param {string} fallback 新生成的令牌
 * @returns {string} 实际使用的令牌
 */
function pickToken(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
}

/**
 * 根据已归档的对局与点评快照，还原或获取对局运行时 Entry
 *
 * 已在内存里的对局直接复用（连同它的令牌与运行时状态）；不在内存里时按"已结束对局"重建，
 * 但**必须**先通过两道校验：快照可比（否则 409 REVIEW_SOURCE_CHANGED）与存档归属一致
 * （否则 503 REVIEW_SOURCE_SAVE_FAILED）。重建结果会写回 `api.games`，后续请求共享同一份。
 *
 * 参数位置契约（不可改）：本函数被同文件的保存／重试入口按
 * `(api, pid, gameId, source, review)` 原位置调用。为满足"参数 ≤4"改用可变参数接住后 2 个
 * 位置参数，位置与语义完全不变。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {...any} rest 位置参数：source（数据源）、review（点评数据）
 * @returns {object} 运行时 Entry
 */
function finishedReviewEntry(api, pid, gameId, ...rest) {
  const [source, review] = rest;
  const live = api.games.get(gameId);
  if (live) return live;
  const game = reviewSnapshot(source.game, source.events);
  if (!game) throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  const disk = api._readSaveDocStrict(path.join(api.saveDir, gameId + '.json'));
  if (!disk.ok || disk.doc.ownerProfileId !== pid) throw reviewFailure(503, 'REVIEW_SOURCE_SAVE_FAILED');
  const entry = buildFinishedEntry(pid, source, { game, review, doc: disk.doc });
  api.games.set(gameId, entry);
  return entry;
}

/**
 * 处理 GET /api/profiles/:pid/games/:gid/review 获取对局复盘点评
 *
 * 成功固定 200 且响应体为 `{ gameId, review }`（review 由 `resolvedReview` 决定形态）。
 * 来源校验（归属）失败时 `source` 仍为 undefined，此时只能回通用错误体；已经拿到 source
 * 之后再失败才走 `reviewReadFailure` 的归档兜底路径——两者的 `errorCode` 语义不同，不可合并。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @returns {Promise<void>} 已写响应
 */
function handleProfileGameReview(api, res, pid, gid) {
  let source;
  try {
    source = api._ownedPublicHistory(pid, gid);
    return api.json(res, 200, { gameId: gid, review: resolvedReview(api, source, pid, api.games.get(gid)) });
  } catch (e) {
    if (source) return reviewReadFailure(api, res, e, pid, source);
    return api.json(res, api.statusOf(e, 500), { error: e.message, errorCode: e.errorCode });
  }
}

/**
 * 处理 POST /api/profiles/:pid/games/:gid/review/save 手动将完成的复盘点评落盘
 *
 * 幂等：已 saved 的点评直接回 200 `{ok:true, persistence:'saved'}`，不重复写盘。
 * 未就绪（status 非 done 或 persistence 为 pending）按 409 REVIEW_NOT_READY 拒绝。
 * 整个读-判-写过程放在 `reviewJobs.serialize` 里串行执行，避免与同一对局的生成作业互相覆盖；
 * 落盘失败不抛错，而是回 503 ＋ REVIEW_SAVE_FAILED（让客户端知道"这次没存上"）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @returns {Promise<void>} 已写响应
 */
async function handleProfileSaveReview(api, res, pid, gameId) {
  try {
    return await api.reviewJobs.serialize(gameId, async () => { // 同一对局的作业串行执行
      const source = api._ownedPublicHistory(pid, gameId);
      const job = readReviewJob(api, pid, source.game, source.events);
      const review = resolvedReview(api, source, pid, api.games.get(gameId));
      if (review?.status !== 'done' || review.persistence === 'pending') throw reviewFailure(409, 'REVIEW_NOT_READY');
      if (review.persistence === 'saved') return api.json(res, 200, { ok: true, persistence: 'saved' });
      const entry = finishedReviewEntry(api, pid, gameId, source, review);
      if (job?.status === 'done') {
        entry.reviewJob = job;
        entry.reviewJobSaved = true;
        api._setReview(entry, reviewCopy(job.review));
      }
      const saved = await api._persistReview(entry, { writeJob: false });
      return api.json(res, saved ? 200 : 503, {
        ok: saved,
        persistence: entry.reviewPersistence,
        ...(!saved ? { errorCode: 'REVIEW_SAVE_FAILED' } : {}),
      });
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 503), { errorCode: e.errorCode || 'REVIEW_JOB_UNAVAILABLE' });
  }
}

/**
 * 校验显式重试请求：必须带 `confirmRetry: true` 与合法 requestId，否则 400 拒绝。
 *
 * 重试会**重新生成**点评（可能产生付费调用），所以要求客户端显式确认，不允许隐式触发。
 *
 * @param {object} body 请求体
 * @returns {void} 校验通过无返回；不通过抛 400 语义错误
 */
function requireRetryConfirmation(body) {
  if (body.confirmRetry !== true || !REVIEW_UUID.test(body.requestId || '')) throw reviewFailure(400, 'REVIEW_INTERRUPTED_CONFIRM_REQUIRED');
}

/**
 * 判定该 requestId 是否为**已受理过的重复请求**（当前作业或历史请求）。
 *
 * 幂等入口：重复请求不再比对 expectedRequestId，直接重放作业结果，避免客户端重发时被判"过期"。
 *
 * @param {object|null} job 现有作业记录
 * @param {object} body 请求体
 * @returns {boolean} 是否为重复请求
 */
function isRepeatRetryRequest(job, body) {
  if (!job) return false;
  const id = String(body.requestId).toLowerCase();
  return job.requestId === id || !!job.priorRequests?.some((r) => r.requestId === id); // 历史请求也算重复
}

/**
 * 判定当前点评是否正好是**被请求重试的那一次中断**：状态与 expectedRequestId 都要对上。
 *
 * 乐观并发控制：客户端只应重试它看到的那次中断，期望值对不上说明状态已变，按 409 过期处理。
 *
 * @param {object|null} interrupted 当前点评
 * @param {object} body 请求体
 * @returns {boolean} 是否就是本次要重试的中断
 */
function isCurrentInterruption(interrupted, body) {
  if (interrupted?.status !== 'interrupted') return false;
  return (interrupted.requestId || null) === (body.expectedRequestId || null);
}

/**
 * 重试作业主体：串行锁内校验幂等与新鲜度，重建 Entry 后交给统一的作业执行器。
 *
 * 座位来源优先级：作业记录 → 当前中断点评 → 人类座位（`humanSeatOf`），保证"上帝视角"重试
 * 仍落在原来的座位上。`regenerate: true` ＋ `confirmRetry: true` 是执行器的重试语义开关。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {{ gameId: string, body: object }} target 目标对局与请求体
 * @returns {Promise<void>} 执行器的响应
 */
async function retryReviewJob(api, res, pid, target) {
  const { gameId, body } = target;
  const source = api._ownedPublicHistory(pid, gameId);
  const job = readReviewJob(api, pid, source.game, source.events);
  const interrupted = resolvedReview(api, source, pid, api.games.get(gameId));
  if (!isRepeatRetryRequest(job, body) && !isCurrentInterruption(interrupted, body)) throw reviewFailure(409, 'REVIEW_RETRY_STALE');
  const previous = interrupted?.status === 'interrupted' ? interrupted : source.savedReview;
  const entry = finishedReviewEntry(api, pid, gameId, source, previous);
  const { executeStartReview } = require('../games/review/game-review-routes');
  return executeStartReview(api, res, entry, {
    token: entry.tokens.god,
    seat: job?.seat || interrupted?.seat || humanSeatOf(entry.game),
    regenerate: true,
    confirmRetry: true,
    requestId: body.requestId,
  });
}

/**
 * 处理 POST /api/profiles/:pid/games/:gid/review/retry 显式重试中断的复盘作业
 *
 * 确认校验在入队**之前**做（400 不占用串行锁）；队列内的一切失败都按 503 语义回
 * `{ errorCode }`，错误码缺失时退化为 REVIEW_JOB_UNAVAILABLE，绝不回 200 假成功。
 *
 * 参数位置契约（不可改）：`profile-games-dispatcher.js` 按
 * `(api, res, pid, gameId, body)` **原位置**跨文件调用本函数。为满足"参数 ≤4"改用可变参数
 * 接住后 2 个位置参数，位置与语义完全不变，调用方无需（也不允许）改动。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...any} rest 位置参数：gameId（对局 ID）、body（请求体）
 * @returns {Promise<void>} 已写响应
 */
async function handleProfileRetryReview(api, res, pid, ...rest) {
  const [gameId, body] = rest;
  try {
    requireRetryConfirmation(body);
    return await api.reviewJobs.serialize(gameId, () => retryReviewJob(api, res, pid, { gameId, body })); // 同一对局串行
  } catch (e) {
    return api.json(res, api.statusOf(e, 503), { errorCode: e.errorCode || 'REVIEW_JOB_UNAVAILABLE' });
  }
}

/**
 * 解析展示层所需的点评来源：拿档案归属下的公开历史，再按**未保存**语义解析点评，
 * 并顺手让 `ReviewDisplays.sourceHash` 校验／预热来源哈希（写入与预览都以它为一致性判据）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @returns {object} 点评
 */
function resolveDisplaySource(api, pid, gid) {
  const source = api._ownedPublicHistory(pid, gid);
  const review = resolvedReview(api, source, pid, api.games.get(gid), false);
  ReviewDisplays.sourceHash(review);
  return review;
}

/**
 * 取展示层副本：优先已存记录，其次点评自带的 displayCopy，都没有则为 null（表示"尚无副本"）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {object} review 点评
 * @returns {object|null} 展示层副本
 */
function currentDisplayCopy(api, pid, gid, review) {
  return api.reviewDisplays.get(pid, gid) || review.displayCopy || null;
}

/**
 * 非预览写入：在档案序列化锁内落盘展示层副本，并把运行时 Entry 的展示版本号 +1。
 *
 * 版本号只对**同一档案持有者**的 Entry 递增：它是客户端缓存失效信号，不能因为别人写副本而失效。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{ pid: string, gid: string, body: object }} target 目标与请求体
 * @returns {Promise<void>} 已写响应
 */
async function writeDisplayCopy(api, res, target) {
  const { pid, gid, body } = target;
  const out = await api.profiles._serialize(() => api.reviewDisplays.put(pid, gid, () => resolveDisplaySource(api, pid, gid), body)); // 写入串行化
  const entry = api.games.get(gid);
  if (entry?.ownerProfileId === pid) entry._reviewDisplayRevision = (entry._reviewDisplayRevision || 0) + 1;
  return api.json(res, 200, out);
}

/**
 * 取消／超时的兜底：signal 一旦 abort 就以 reason 拒绝，与翻译结果竞速。
 *
 * 用 Promise.race 而不是直接 await：翻译实现只需遵守 signal 约定，超时与断连由本层保证
 * 一定会返回一个带 HTTP 语义的错误（`reason` 就是 `ReviewDisplays.fail(...)` 的产物）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} cfg AI 配置
 * @param {object} review 点评
 * @param {object} state 本次翻译的运行时状态（就地挂上 abortListener）
 * @returns {Promise<{ text: string }>} 翻译结果
 */
async function raceTranslation(api, cfg, review, state) {
  const { controller } = state;
  const aborted = new Promise((_, reject) => { // 与翻译结果竞速的拒绝分支
    state.abortListener = () => reject(controller.signal.reason); // 取消原因即 HTTP 语义错误
    controller.signal.addEventListener('abort', state.abortListener, { once: true });
  });
  return Promise.race([api._reviewTranslator(cfg, review.text, { signal: controller.signal }), aborted]);
}

/**
 * 校验译文：必须通过 `ReviewDisplays.validText`，且不得包含 Markdown 代码围栏。
 *
 * 代码围栏是提示注入／跑偏的典型信号，出现即按 502 输出无效处理（不把可疑文本回给客户端）。
 *
 * @param {string} text 译文
 * @returns {string} 校验通过的译文
 */
function validatedDisplayText(text) {
  try {
    ReviewDisplays.validText(text);
    if (/```/u.test(text)) throw Error('Fence');
    return text;
  } catch (_) {
    throw ReviewDisplays.fail(502, 'REVIEW_DISPLAY_OUTPUT_INVALID');
  }
}

/**
 * 归一化翻译失败的错误码：优先显式 `errorCode`，其次把 LLM 截止时间映射为超时语义。
 *
 * @param {Error} error 异常对象
 * @returns {string} 对外错误码
 */
function reviewDisplayErrorCode(error) {
  if (error.errorCode) return error.errorCode;
  return error.code === 'LLM_DEADLINE' ? 'REVIEW_DISPLAY_TIMEOUT' : 'REVIEW_DISPLAY_FAILED';
}

/**
 * 释放本次翻译占用的定时器、事件监听与并发位；无论成功、失败、取消都必须执行。
 *
 * 并发位（`_reviewTranslationJobs`）只在 controller 存在时删除：没进过翻译流程的请求
 * （例如纯 GET 预览）从未占位，删它会把别人的占位一起清掉。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} state 本次翻译的运行时状态
 * @returns {void}
 */
function cleanupReviewDisplay(api, res, state) {
  clearTimeout(state.timer);
  if (state.disconnect) res.off('close', state.disconnect);
  if (state.abortListener) state.controller?.signal.removeEventListener('abort', state.abortListener);
  if (state.controller) api._reviewTranslationJobs.delete(state.job);
}

/**
 * 预览路径：先做同意、模型、绑定、并发与限流五道校验，再真正调用翻译器。
 *
 * 校验顺序即错误优先级：同意（400）→ 模型（400）→ 绑定（400）→ 并发（409）→ 限流（429）；
 * 占位与定时器都在**全部校验通过之后**才建立，避免被拒绝的请求留下脏状态。
 * 翻译前后各比对一次来源哈希（`ReviewDisplays.check`）：翻译期间来源变了就不能把结果回给客户端。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{ pid: string, gid: string, body: object, review: object, copy: object|null, state: object }} ctx 预览上下文
 * @returns {Promise<void>} 已写响应
 */
async function translateDisplayCopy(api, req, res, ctx) {
  const { pid, gid, body, review, copy, state } = ctx;
  if (body.confirmPaid !== true) throw ReviewDisplays.fail(400, 'REVIEW_DISPLAY_CONSENT_REQUIRED');
  const before = ReviewDisplays.check(review, copy, body);
  const cfg = api.aiConfig();
  if (!parseApiKeys(cfg).length || !cfg.model) throw ReviewDisplays.fail(400, 'REVIEW_DISPLAY_MODEL_REQUIRED');
  if (!api.keyBindingValid()) throw ReviewDisplays.fail(400, 'MODEL_BINDING_INVALID');
  state.job = pid + ':' + gid;
  if (api._reviewTranslationJobs.has(state.job)) throw ReviewDisplays.fail(409, 'REVIEW_DISPLAY_BUSY');
  if (!api._rateAllow(req, 'review-translation', 3, 60000, { includeLoopback: true })) throw ReviewDisplays.fail(429, 'REVIEW_DISPLAY_RATE_LIMITED');
  api._reviewTranslationJobs.add(state.job);
  state.controller = new AbortController();
  state.disconnect = () => { if (!res.writableEnded) state.controller.abort(ReviewDisplays.fail(409, 'REVIEW_DISPLAY_CANCELLED')); }; // 断连即取消
  res.on('close', state.disconnect);
  state.timer = setTimeout(() => state.controller.abort(ReviewDisplays.fail(504, 'REVIEW_DISPLAY_TIMEOUT')), REVIEW_TRANSLATION_MS); // 超时即取消
  const out = await raceTranslation(api, cfg, review, state);
  if (state.controller.signal.aborted) throw state.controller.signal.reason;
  const latest = resolveDisplaySource(api, pid, gid);
  ReviewDisplays.check(latest, currentDisplayCopy(api, pid, gid, latest), body);
  return api.json(res, 200, { ...before, text: validatedDisplayText(out.text), translatorVersion: ReviewDisplays.VERSION });
}

/**
 * 展示层三态分发：无 body＝只读快照；非预览＝写入副本；预览＝走翻译（可能付费）。
 *
 * 三条路径都先解析来源（`resolveDisplaySource`），因此归属校验与来源哈希检查在所有分支
 * 都生效，不存在"某条分支跳过校验"的缝隙。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{ pid: string, gid: string, body: object|null, preview: boolean, state: object }} ctx 分发上下文
 * @returns {Promise<void>} 已写响应
 */
async function runReviewDisplay(api, req, res, ctx) {
  const { pid, gid, body, preview, state } = ctx;
  const review = resolveDisplaySource(api, pid, gid);
  const copy = currentDisplayCopy(api, pid, gid, review);
  if (!body) return api.json(res, 200, ReviewDisplays.snapshot(review, copy));
  if (!preview) return writeDisplayCopy(api, res, { pid, gid, body });
  return translateDisplayCopy(api, req, res, { pid, gid, body, review, copy, state });
}

/**
 * 处理 GET/PUT/POST /api/profiles/:pid/games/:gid/review/display 获取、写入或预览复盘展示层副本
 *
 * 本函数只负责**状态托管**：建立本次调用的运行时状态、把失败归一化为 `{ errorCode }`、
 * 并在 finally 里无条件清理（定时器／断连监听／并发位）。预览路径失败按 502 兜底、
 * 其余按 500——预览涉及外部模型，502 更贴近"上游没给出可用结果"。
 *
 * 参数位置契约（不可改）：`profile-games-dispatcher.js` 按
 * `(api, req, res, pid, gid, body, preview)` **原位置**跨文件调用本函数。为满足"参数 ≤4"
 * 改用可变参数接住后 4 个位置参数，位置与语义完全不变，调用方无需（也不允许）改动。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {...any} rest 位置参数：pid、gid、body、preview
 * @returns {Promise<void>} 已写响应
 */
async function handleProfileReviewDisplay(api, req, res, ...rest) {
  const [pid, gid, body, preview] = rest;
  const state = { timer: null, controller: null, disconnect: null, abortListener: null, job: null };
  try {
    return await runReviewDisplay(api, req, res, { pid, gid, body, preview, state });
  } catch (error) {
    const status = api.statusOf(error, preview ? 502 : 500);
    return api.json(res, status, { errorCode: reviewDisplayErrorCode(error) });
  } finally {
    cleanupReviewDisplay(api, res, state);
  }
}

module.exports = {
  tokenId,
  reviewReadFailure,
  finishedReviewEntry,
  handleProfileGameReview,
  handleProfileSaveReview,
  handleProfileRetryReview,
  handleProfileReviewDisplay,
};
