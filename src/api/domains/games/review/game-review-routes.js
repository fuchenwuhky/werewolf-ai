/**
 * @file game-review-routes.js - 局终 AI 教练复盘点评、失败重试与经验沉淀
 * @description 处理 POST /api/games/:id/review, GET /api/games/:id/review 与 POST /api/games/:id/review/save。
 */
'use strict';

const path = require('path');
const crypto = require('crypto');
const { reviewFacts, humanSeatOf } = require('../../../../engine/resolution/review');
const {
  sourceHash: reviewSourceHash,
  UUID: REVIEW_UUID,
  fail: reviewFailure,
} = require('../../../../reviews/jobs');
const { generateCoachReview } = require('../../../../ai/agent/persona/coach');
const {
  readReviewJob,
  withReviewDisplay,
  resolvedReview,
  executeMockReview,
} = require('./game-review-helpers');

/**
 * 处理 GET /api/games/:id/review 获取局终点评
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数
 */
function handleGetReview(api, res, entry, query) {
  const viewer = api.viewerOf(entry, query.get('token'));
  if (viewer == null) return api.json(res, 403, { error: 'token 无效' });
  try {
    return api.json(res, 200, {
      review: resolvedReview(
        api,
        { game: entry.game, savedReview: entry.review, mock: entry.mock, persistence: entry.reviewPersistence },
        entry.ownerProfileId,
        entry
      ),
    });
  } catch (e) {
    return api._reviewReadFailure(res, e, entry.ownerProfileId, { game: entry.game, events: entry.game.events });
  }
}

/**
 * 校验发起点评的上下文前提：密钥绑定有效、对局已结束
 *
 * 失败语义与顺序约定：两项检查**自上而下短路**，任何一项不满足都立即写出响应并返回 false，
 * 调用方必须停止后续流程。顺序刻意把密钥绑定放在对局状态之前 —— 接口地址或密钥变更后未重新验证时
 * 先回 400 且带 `auth: 'rekey'`，前端据此引导用户回设置页重存 API Key，而不是先看到"对局还没结束"。
 * Mock 局不调用模型，因此跳过密钥绑定校验。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @returns {boolean} true = 前提齐备可继续；false = 已写出错误响应，调用方必须直接返回
 */
function reviewContextReady(api, res, entry) {
  const { game } = entry;
  if (!entry.mock && !api.keyBindingValid()) {
    api.json(res, 400, { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' });
    return false;
  }
  if (!game.finished) {
    api.json(res, 409, { error: '对局还没结束，打完了再来点评' });
    return false;
  }
  return true;
}

/**
 * 解析并校验本次点评的目标座位
 *
 * 约定：显式传 seat 时必须是本局真实存在的整数座位，否则 400 并回显原始入参；
 * 不传 seat 时回落到本局人类玩家座位（`humanSeatOf`）；AI 互打的局没有人类座位，
 * 此时回 400 要求显式指定座位，而不是默认挑一个用户没选的座位去点评。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 seat）
 * @returns {{ok: boolean, seat?: number}} 校验结果；ok 为 false 时响应已写出，seat 无意义
 */
function resolveReviewSeat(api, res, entry, body) {
  const { game } = entry;
  const requested = body.seat === undefined || body.seat === null ? null : Number(body.seat);
  if (requested !== null && (!Number.isInteger(requested) || !game.player(requested))) {
    api.json(res, 400, { error: `座位 ${body.seat} 不存在` });
    return { ok: false };
  }
  const seat = requested !== null ? requested : humanSeatOf(game) || null;
  if (!seat) {
    api.json(res, 400, { error: '本局没有人类玩家座位；请显式指定要点评的座位号' });
    return { ok: false };
  }
  return { ok: true, seat };
}

/**
 * 校验局终点评前置状态机与上下文
 *
 * 纯校验函数：失败时只写响应、返回 null，**不抛异常**，调用方以 null 作为"已处理完毕"的信号。
 * 已有作业只在非 Mock 局读取 —— Mock 局不落作业记录，点评由规则生成，读作业反而会把
 * 别的档案/别的原文摘要的记录误判成本局作业（`readReviewJob` 对来源不匹配会抛 409）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @returns {{seat: number, job: object|null}|null} 校验通过后的座位与已有作业；失败返回 null
 * @throws {Error} 已有作业与当前存档原文摘要不匹配时由 `readReviewJob` 抛 409 REVIEW_SOURCE_CHANGED
 */
function validateReviewPreconditions(api, res, entry, body) {
  if (!reviewContextReady(api, res, entry)) return null;
  const picked = resolveReviewSeat(api, res, entry, body);
  if (!picked.ok) return null;
  const job = !entry.mock ? readReviewJob(api, entry.ownerProfileId, entry.game) : null;
  return { seat: picked.seat, job };
}

/**
 * 幂等重放：请求带的 requestId 曾在本作业的历史请求表里登记过
 *
 * 约定：同一个 requestId 被重复提交时**不重复生成点评、也不重复计费**，直接回放
 * 200 `superseded` + `cached: true`；但若那条历史记录用的是另一个座位，
 * 说明客户端在同一 requestId 下换了点评目标，属于契约冲突，409 失败关闭而不是照旧回放。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{body: object, seat: number, job: object|null}} ctx 复用判定上下文
 * @returns {boolean} true = 已写出响应，调用方必须直接返回；false = 未命中，继续判定
 * @throws {Error} 同一 requestId 换了座位时抛 409 REVIEW_REQUEST_CONFLICT
 */
function reusePriorReviewRequest(api, res, ctx) {
  const { body, seat, job } = ctx;
  // 回调：在作业的历史请求表里按 requestId 反查同一请求是否已被处理过
  const prior = job.priorRequests?.find((r) => r.requestId === body.requestId?.toLowerCase());
  if (!prior) return false;
  if (prior.seat !== seat) throw reviewFailure(409, 'REVIEW_REQUEST_CONFLICT');
  api.json(res, 200, { ok: true, status: 'superseded', cached: true });
  return true;
}

/**
 * 幂等重放：本次请求的 requestId 就是当前作业自己的 requestId
 *
 * 约定：按作业当前状态原样回放，`cached: true` 告诉客户端这是缓存结果、没有新的计费；
 * 作业仍在 running 但 runtimeId 不属于本次进程运行时，状态改写为 `interrupted`，
 * 让前端知道"上一次运行中断了、可能已经产生费用"。座位不一致同样是契约冲突，409 失败关闭。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{body: object, seat: number, job: object|null}} ctx 复用判定上下文
 * @returns {boolean} true = 已写出响应，调用方必须直接返回；false = 未命中，继续判定
 * @throws {Error} 同一 requestId 换了座位时抛 409 REVIEW_REQUEST_CONFLICT
 */
function reuseCurrentReviewRequest(api, res, ctx) {
  const { body, seat, job } = ctx;
  if (body.requestId?.toLowerCase() !== job.requestId) return false;
  if (seat !== job.seat) throw reviewFailure(409, 'REVIEW_REQUEST_CONFLICT');
  api.json(res, 200, {
    ok: true,
    status: job.status === 'running' && job.runtimeId !== api.reviewRuntimeId ? 'interrupted' : job.status,
    cached: true,
  });
  return true;
}

/**
 * 处理"上一次进程运行遗留的进行中作业"与"已完成作业"的重放
 *
 * 约定：
 *   · 作业仍在 running 且 runtimeId 不属于本次进程运行：那次调用**可能已经产生费用**，
 *     必须由客户端显式确认重跑（confirmRetry 为 true、regenerate 为真、requestId 是合法 UUID）
 *     才放行，否则 409 REVIEW_INTERRUPTED_CONFIRM_REQUIRED —— 宁可让用户多点一次确认，
 *     也不静默重复付费；
 *   · 作业已 done 且客户端没要求 regenerate：回放 200 `done` + cached，不重新生成；
 *   · 其余状态（例如 running 且就是本次运行）返回 false，交给实时状态判定继续处理。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {{body: object, seat: number, job: object|null}} ctx 复用判定上下文
 * @returns {boolean} true = 已写出响应（done 回放）；false = 未写出，继续判定
 * @throws {Error} 中断作业未被显式确认重跑时抛 409 REVIEW_INTERRUPTED_CONFIRM_REQUIRED
 */
function reuseInterruptedReviewJob(api, res, ctx) {
  const { body, job } = ctx;
  if (job.status === 'running' && job.runtimeId !== api.reviewRuntimeId) {
    if (body.confirmRetry !== true || !body.regenerate || !REVIEW_UUID.test(body.requestId || '')) {
      throw reviewFailure(409, 'REVIEW_INTERRUPTED_CONFIRM_REQUIRED');
    }
    return false;
  }
  if (job.status === 'done' && !body.regenerate) {
    api.json(res, 200, { ok: true, status: 'done', cached: true });
    return true;
  }
  return false;
}

/**
 * 内存里的点评是否正在生成、且这次生成属于本次进程运行
 *
 * 约定：内存有 running 状态、且（没有作业记录、或作业的 runtimeId 就是本次运行）才算"本次正在生成"；
 * 若作业属于上一次进程运行，这里返回 false，交给中断分支处理，避免把中断态当成进行中而让客户端一直轮询。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object|null} job 已有点评作业
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {boolean} 是否为本进程正在生成的点评
 */
function isLiveReviewRunning(entry, job, api) {
  return !!(entry.review && entry.review.status === 'running' && (!job || job.runtimeId === api.reviewRuntimeId));
}

/**
 * 点评已生成但尚未落盘时要求客户端先保存
 *
 * 约定：状态为 done、而持久化来源仍是 pending / failed 时回 409 REVIEW_SAVE_REQUIRED ——
 * 此时点评只活在内存里，刷新即丢，必须让客户端先走保存或重试保存，不能当成"已完成"回放。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @returns {boolean} true = 已写出 409 响应，调用方必须直接返回
 */
function reviewSaveRequired(api, res, entry) {
  if (entry.review?.status === 'done' && ['pending', 'failed'].includes(entry.reviewPersistence)) {
    api.json(res, 409, { errorCode: 'REVIEW_SAVE_REQUIRED' });
    return true;
  }
  return false;
}

/**
 * 复用内存实时 Entry 上已有的点评状态
 *
 * 约定：
 *   · 内存里正在生成且属于本次运行 → 回 200 `running`，语义是"正在生成中，请继续轮询"，
 *     绝不重复发起第二次生成；
 *   · 内存里 done 且客户端没要求 regenerate → 回 200 `done` + cached；
 *   · done 但尚未落盘 → 409 REVIEW_SAVE_REQUIRED（见 `reviewSaveRequired`）。
 * 三项判定自上而下短路，第一个命中者决定响应。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {{body: object, seat: number, job: object|null}} ctx 复用判定上下文
 * @returns {boolean} true = 已写出响应，调用方必须直接返回；false = 全部未命中
 */
function reuseLiveReviewState(api, res, entry, ctx) {
  const { body, job } = ctx;
  if (isLiveReviewRunning(entry, job, api)) {
    api.json(res, 200, { ok: true, status: 'running' });
    return true;
  }
  if (entry.review && entry.review.status === 'done' && !body.regenerate) {
    api.json(res, 200, { ok: true, status: 'done', cached: true });
    return true;
  }
  return reviewSaveRequired(api, res, entry);
}

/**
 * 检查已有点评作业或实时运行状态是否可复用缓存
 *
 * 幂等与顺序约定：判定链自上而下短路，**第一个命中者决定响应**，顺序不可调换 ——
 *   requestId 形状（400）→ 历史请求重放（200 superseded）→ 同 requestId 回放 →
 *   中断/已完成作业 → 内存实时状态；全部未命中才返回 false，由调用方继续新建作业。
 * 除写响应外无副作用（只读作业记录与 Entry），因此可以安全地在同一局的串行队列里重复调用。
 *
 * 位置契约：为了把形参降到 4 个以内，后三项（body / seat / job）合并成一个只读上下文对象。
 * 调用点只有本文件内的 `executeStartReview` 一处，字段与原来的三个位置实参逐一对应，
 * 位置与语义均不变（本函数未导出，不存在跨文件调用点）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {{body: object, seat: number, job: object|null}} ctx 复用判定上下文
 * @returns {boolean} true = 已写出响应，调用方必须直接返回；false = 需要新建作业
 * @throws {Error} requestId 非法抛 400，与已有作业冲突或需确认时抛 409
 */
function checkReviewJobCache(api, res, entry, ctx) {
  const { body, job } = ctx;
  if (job) {
    if (body.requestId !== undefined && !REVIEW_UUID.test(body.requestId)) throw reviewFailure(400, 'REVIEW_REQUEST_INVALID');
    if (reusePriorReviewRequest(api, res, ctx)) return true;
    if (reuseCurrentReviewRequest(api, res, ctx)) return true;
    if (reuseInterruptedReviewJob(api, res, ctx)) return true;
  }
  return reuseLiveReviewState(api, res, entry, ctx);
}


/**
 * 校验发起新点评作业的档案归属与 requestId 形状
 *
 * 约定：作业必须落在**合法档案 UUID** 上，否则 409 REVIEW_OWNER_REQUIRED ——
 * 没有归属的对局不允许产生可计费的点评作业，避免出现无人认领的作业文件；
 * requestId 显式传入时必须是合法 UUID（400），不传则由服务端生成，
 * 客户端因此总能拿到一个可用来做幂等重放的稳定键。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @returns {void}
 * @throws {Error} 归属缺失抛 409 REVIEW_OWNER_REQUIRED；requestId 非法抛 400 REVIEW_REQUEST_INVALID
 */
function assertReviewJobRequest(entry, body) {
  if (!REVIEW_UUID.test(entry.ownerProfileId || '')) throw reviewFailure(409, 'REVIEW_OWNER_REQUIRED');
  if (body.requestId !== undefined && !REVIEW_UUID.test(body.requestId)) throw reviewFailure(400, 'REVIEW_REQUEST_INVALID');
}

/**
 * 强制落盘当前对局，并核对磁盘副本就是点评所依据的原文
 *
 * 并发约定：若该局正有一次保存在飞（`entry.saving` + `entry.savePromise`），先等它收尾再发起强制保存，
 * 避免两次写同一份存档互相覆盖；保存失败，或磁盘副本的归属、原文摘要与内存不一致，
 * 一律 503 REVIEW_SOURCE_SAVE_FAILED —— 宁可让用户重试，也不基于"可能已经变了的存档"生成点评，
 * 因为点评事实一旦与存档脱钩就再也无法复算。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @returns {Promise<void>}
 * @throws {Error} 落盘失败或磁盘副本不匹配时抛 503 REVIEW_SOURCE_SAVE_FAILED
 */
async function persistReviewSourceSnapshot(api, entry) {
  const { game } = entry;
  if (entry.saving && entry.savePromise) await entry.savePromise;
  if (!(await api.saveGame(entry, { force: true }))) throw reviewFailure(503, 'REVIEW_SOURCE_SAVE_FAILED');

  const disk = api._readSaveDocStrict(path.join(api.saveDir, game.id + '.json'));
  if (
    !disk.ok ||
    disk.doc.ownerProfileId !== entry.ownerProfileId ||
    reviewSourceHash(disk.doc.game) !== reviewSourceHash(game)
  ) {
    throw reviewFailure(503, 'REVIEW_SOURCE_SAVE_FAILED');
  }
}

/**
 * 组装新的点评作业记录
 *
 * 约定：`revision` 在已有作业基础上单调 +1，客户端据此判断自己拿到的是不是最新一次；
 * `priorRequests` 把旧作业的 requestId / seat 追加进历史表以支持幂等重放，
 * 长度上限 1024，超过即 413 REVIEW_REQUEST_LIMIT —— 这是防"反复换 requestId 把作业记录撑爆"的硬闸。
 * 记录只组装、不写盘；`status` 固定以 running 起步，由生成回调改写终态。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {{body: object, seat: number, job: object|null}} ctx 作业上下文
 * @returns {object} 新作业记录（尚未写入存储）
 * @throws {Error} 历史请求超过上限时抛 413 REVIEW_REQUEST_LIMIT
 */
function buildReviewJobRecord(api, entry, ctx) {
  const { game } = entry;
  const { body, seat, job } = ctx;
  const record = {
    schemaVersion: 1,
    gameId: game.id,
    ownerProfileId: entry.ownerProfileId,
    requestId: body.requestId?.toLowerCase() || crypto.randomUUID(),
    runtimeId: api.reviewRuntimeId,
    sourceHash: reviewSourceHash(game),
    contentLocale: game.contentLocale || 'zh-CN',
    seat,
    at: Date.now(),
    revision: (job?.revision || 0) + 1,
    status: 'running',
    priorRequests: job ? [...(job.priorRequests || []), { requestId: job.requestId, seat: job.seat }] : [],
  };
  if (record.priorRequests.length > 1024) throw reviewFailure(413, 'REVIEW_REQUEST_LIMIT');
  return record;
}

/**
 * 校验并持久化准备发起的新点评作业包
 *
 * 顺序约定（不可调换）：先校验归属与 requestId → 再强制落盘并核对原文 → 再组装记录 → 最后写作业存储。
 * 任何一步失败都在写入之前抛出，因此不会留下"半个作业"；写入成功后才把记录挂到 Entry 上，
 * 并把 `reviewJobSaved` 置为 false，交给生成回调统一补持久化（失败语义由该回调负责）。
 *
 * 位置契约：为了把形参降到 4 个以内，后三项（body / seat / job）合并成一个只读上下文对象。
 * 调用点只有本文件内的 `executeStartReview` 一处，字段与原来的三个位置实参逐一对应，
 * 位置与语义均不变（本函数未导出，不存在跨文件调用点）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {{body: object, seat: number, job: object|null}} ctx 作业上下文
 * @returns {Promise<object>} 已写入存储的新作业记录
 * @throws {Error} 归属缺失 409、requestId 非法 400、落盘失败 503、请求超限 413
 */
async function prepareReviewJobRecord(api, entry, ctx) {
  assertReviewJobRequest(entry, ctx.body);
  await persistReviewSourceSnapshot(api, entry);
  const record = buildReviewJobRecord(api, entry, ctx);
  await api.reviewJobs.write(record);
  entry.reviewJob = record;
  entry.reviewJobSaved = false;
  return record;
}

/**
 * 启动异步教练模型生成并挂接中断与落盘回调
 *
 * 并发与顺序约定：
 *   · 先中止同一局上一次仍在飞的生成（`entry.reviewAbort.abort()`），保证任一时刻只有一次生成在写
 *     `entry.review`，AbortController 同时作为"这一次运行"的身份标记；
 *   · 成功与失败回调都先核对 `entry.reviewAbort === ac`，被更新的生成取代时**直接丢弃结果**，
 *     避免旧运行的迟到结果覆盖新状态；
 *   · 失败回调把错误信息落到 `fallbackReason` 并保留空文本（状态置 error），
 *     但无论成功或失败，链尾都会再挂一次 `_persistReview`，把终态写盘 —— 落盘失败只影响持久化标记，
 *     不会改变已经发出的 202。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} facts 点评事实数据
 * @param {number} seat 座位号
 * @returns {void}
 */
function launchReviewGeneration(api, entry, facts, seat) {
  const { game } = entry;
  if (entry.reviewAbort) {
    try {
      entry.reviewAbort.abort();
    } catch (_) {}
  }
  const ac = new AbortController();
  entry.reviewAbort = ac;
  api._setReview(entry, { status: 'running', seat, at: Date.now() });
  api.logger.info('api', `局后点评开始：${game.id} 座位 ${seat}`);

  generateCoachReview({
    game,
    facts,
    llmCfg: api.aiConfig(),
    logger: api.logger,
    signal: ac.signal,
    requestLedgerStore: api.requestLedger,
  })
    // 成功回调：仅当自己仍是最新一次生成时写入 done；规则退化（mode === 'rule'）只记警告
    .then((r) => {
      if (entry.reviewAbort !== ac) return;
      api._setReview(entry, {
        status: 'done',
        mode: r.mode,
        text: r.text,
        contentLocale: r.contentLocale,
        displayTexts: r.displayTexts || null,
        fallbackReasonCode: r.fallbackReasonCode || null,
        fallbackReason: r.fallbackReason || null,
        seat,
        at: Date.now(),
        ms: r.ms,
      });
      if (r.mode === 'rule') api.logger.warn('api', `局后点评退化为规则点评：${r.fallbackReason}`);
      else api.logger.info('api', `局后点评完成：${game.id} ${r.ms}ms`);
    })
    // 失败回调：同样是"最新一次生成才写"，把错误文本留在 fallbackReason 并把状态置 error
    .catch((e) => {
      if (entry.reviewAbort !== ac) return;
      api._setReview(entry, {
        status: 'error',
        seat,
        at: Date.now(),
        contentLocale: game.contentLocale || 'zh-CN',
        fallbackReason: e && e.message ? e.message : String(e),
        text: '',
      });
    })
    // 收尾回调：成功或失败都补一次落盘，保证终态不因刷新而丢失（失败只反映在持久化标记上）
    .then(() => api._persistReview(entry));
}

/**
 * 处理 POST /api/games/:id/review 发起局终点评任务
 *
 * 失败语义：前置校验、缓存复用与 Mock 快速点评都是"已写出响应即返回"，
 * 只有非 Mock 局走到真正建作业这一步；因此本函数的返回值为 undefined 时**不代表失败**，
 * 只代表响应已经由某个分支写出。
 * 座位不存在时（`reviewFacts` 返回空）回 400，与前置校验的 400 文案保持一致。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, requestId, seat, regenerate）
 * @returns {Promise<any>} HTTP 响应
 * @throws {Error} 由 `prepareReviewJobRecord` 抛出的 400/409/413/503 失败
 */
async function executeStartReview(api, res, entry, body) {
  const pre = validateReviewPreconditions(api, res, entry, body);
  if (!pre) return;
  const ctx = { body, seat: pre.seat, job: pre.job };

  if (checkReviewJobCache(api, res, entry, ctx)) return;

  const facts = reviewFacts(entry.game, pre.seat);
  if (!facts) return api.json(res, 400, { error: `座位 ${pre.seat} 不存在` });

  if (entry.mock) return executeMockReview(api, res, entry, facts, pre.seat);

  const record = await prepareReviewJobRecord(api, entry, ctx);
  launchReviewGeneration(api, entry, facts, pre.seat);
  return api.json(res, 202, { ok: true, status: 'running', requestId: record.requestId });
}

/**
 * 处理 POST /api/games/:id/review 发起局终点评任务（带作业队列排队）
 *
 * 权限与来源约定：先按本局玩家/上帝令牌判定观察者身份，令牌无效一律 403，不做任何作业读写；
 * 通过后把整次发起排进**该局自己的串行队列** —— 同一局并发的点评请求按到达顺序逐个执行，
 * 因此"读作业 → 判缓存 → 写新作业"不会互相穿插，天然避免重复建作业与重复计费。
 * 队列内抛出的失败在这里统一转成响应：状态码取 `code`（缺失时 503），
 * `errorCode` 缺失时归为 REVIEW_JOB_UNAVAILABLE，保持机器码稳定供前端分支。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, requestId, seat, regenerate）
 * @returns {Promise<any>} HTTP 响应
 */
async function handleStartReview(api, res, entry, body) {
  if (api.viewerOf(entry, body?.token) == null) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  try {
    // 回调：把这一次发起排进本局的串行队列，保证同一局的作业读写不并发穿插
    const runStart = () => executeStartReview(api, res, entry, body);
    return await api.reviewJobs.serialize(entry.game.id, runStart);
  } catch (e) {
    return api.json(res, api.statusOf(e, 503), { errorCode: e.errorCode || 'REVIEW_JOB_UNAVAILABLE' });
  }
}

module.exports = {
  readReviewJob,
  withReviewDisplay,
  resolvedReview,
  handleGetReview,
  handleStartReview,
  executeStartReview,
};
