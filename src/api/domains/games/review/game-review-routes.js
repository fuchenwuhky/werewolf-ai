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
 * 校验局终点评前置状态机与上下文
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @returns {object|null} 校验通过后的 { seat, job }，若失败已写入响应并返回 null
 */
function validateReviewPreconditions(api, res, entry, body) {
  const { game } = entry;
  if (!entry.mock && !api.keyBindingValid()) {
    api.json(res, 400, { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' });
    return null;
  }
  if (!game.finished) {
    api.json(res, 409, { error: '对局还没结束，打完了再来点评' });
    return null;
  }
  const requested = body.seat === undefined || body.seat === null ? null : Number(body.seat);
  if (requested !== null) {
    if (!Number.isInteger(requested) || !game.player(requested)) {
      api.json(res, 400, { error: `座位 ${body.seat} 不存在` });
      return null;
    }
  }
  const seat = requested !== null ? requested : humanSeatOf(game) || null;
  if (!seat) {
    api.json(res, 400, { error: '本局没有人类玩家座位；请显式指定要点评的座位号' });
    return null;
  }
  const job = !entry.mock ? readReviewJob(api, entry.ownerProfileId, game) : null;
  return { seat, job };
}

/**
 * 检查已有点评作业或实时运行状态是否可复用缓存
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @param {number} seat 点评座位号
 * @param {object|null} job 已有点评作业
 * @returns {boolean} 是否已处理完毕直接返回
 */
function checkReviewJobCache(api, res, entry, body, seat, job) {
  if (job) {
    if (body.requestId !== undefined && !REVIEW_UUID.test(body.requestId)) throw reviewFailure(400, 'REVIEW_REQUEST_INVALID');
    const prior = job.priorRequests?.find((r) => r.requestId === body.requestId?.toLowerCase());
    if (prior) {
      if (prior.seat !== seat) throw reviewFailure(409, 'REVIEW_REQUEST_CONFLICT');
      api.json(res, 200, { ok: true, status: 'superseded', cached: true });
      return true;
    }
    if (body.requestId?.toLowerCase() === job.requestId) {
      if (seat !== job.seat) throw reviewFailure(409, 'REVIEW_REQUEST_CONFLICT');
      api.json(res, 200, {
        ok: true,
        status: job.status === 'running' && job.runtimeId !== api.reviewRuntimeId ? 'interrupted' : job.status,
        cached: true,
      });
      return true;
    }
    if (job.status === 'running' && job.runtimeId !== api.reviewRuntimeId) {
      if (body.confirmRetry !== true || !body.regenerate || !REVIEW_UUID.test(body.requestId || '')) {
        throw reviewFailure(409, 'REVIEW_INTERRUPTED_CONFIRM_REQUIRED');
      }
    } else if (job.status === 'done' && !body.regenerate) {
      api.json(res, 200, { ok: true, status: 'done', cached: true });
      return true;
    }
  }

  if (entry.review && entry.review.status === 'running' && (!job || job.runtimeId === api.reviewRuntimeId)) {
    api.json(res, 200, { ok: true, status: 'running' });
    return true;
  }
  if (entry.review && entry.review.status === 'done' && !body.regenerate) {
    api.json(res, 200, { ok: true, status: 'done', cached: true });
    return true;
  }
  if (entry.review?.status === 'done' && ['pending', 'failed'].includes(entry.reviewPersistence)) {
    api.json(res, 409, { errorCode: 'REVIEW_SAVE_REQUIRED' });
    return true;
  }
  return false;
}


/**
 * 校验并持久化准备发起的新点评作业包
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @param {number} seat 座位号
 * @param {object|null} job 已有作业
 * @returns {Promise<object>} 新作业记录
 */
async function prepareReviewJobRecord(api, entry, body, seat, job) {
  const { game } = entry;
  if (!REVIEW_UUID.test(entry.ownerProfileId || '')) throw reviewFailure(409, 'REVIEW_OWNER_REQUIRED');
  if (body.requestId !== undefined && !REVIEW_UUID.test(body.requestId)) throw reviewFailure(400, 'REVIEW_REQUEST_INVALID');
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
  await api.reviewJobs.write(record);
  entry.reviewJob = record;
  entry.reviewJobSaved = false;
  return record;
}

/**
 * 启动异步教练模型生成并挂接中断与落盘回调
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} facts 点评事实数据
 * @param {number} seat 座位号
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
    .then(() => api._persistReview(entry));
}

/**
 * 处理 POST /api/games/:id/review 发起局终点评任务
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, requestId, seat, regenerate）
 */
async function executeStartReview(api, res, entry, body) {
  const pre = validateReviewPreconditions(api, res, entry, body);
  if (!pre) return;
  const { seat, job } = pre;

  if (checkReviewJobCache(api, res, entry, body, seat, job)) return;

  const facts = reviewFacts(entry.game, seat);
  if (!facts) return api.json(res, 400, { error: `座位 ${seat} 不存在` });

  if (entry.mock) return executeMockReview(api, res, entry, facts, seat);

  const record = await prepareReviewJobRecord(api, entry, body, seat, job);
  launchReviewGeneration(api, entry, facts, seat);
  return api.json(res, 202, { ok: true, status: 'running', requestId: record.requestId });
}

/**
 * 处理 POST /api/games/:id/review 发起局终点评任务（带作业队列排队）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, requestId, seat, regenerate）
 */
async function handleStartReview(api, res, entry, body) {
  if (api.viewerOf(entry, body?.token) == null) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  try {
    return await api.reviewJobs.serialize(entry.game.id, () => executeStartReview(api, res, entry, body));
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
