/**
 * @file profile-review-routes.js - 档案名下特定对局复盘点评查询、保存、重试与多语言展示
 * @description 处理 GET /api/profiles/:pid/games/:gid/review, POST /review/save, POST /review/retry,
 * 及 GET/PUT/POST /review/display 端点。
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
 * 生成 16 字节随机 Hex 令牌
 *
 * @returns {string} 令牌字符串
 */
function tokenId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 在复盘读取失败时，尝试从磁盘强校验归档中补全先前点评数据
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {Error} error 异常对象
 * @param {string} pid 档案 UUID
 * @param {object} source 数据源
 */
function reviewReadFailure(api, res, error, pid, source) {
  const code = error.errorCode;
  let reviewIssue;
  if (['REVIEW_JOB_CORRUPT', 'REVIEW_JOB_UNAVAILABLE', 'REVIEW_SOURCE_CHANGED'].includes(code)) {
    let archivedReview = null;
    try {
      const disk = api._readSaveDocStrict(path.join(api.saveDir, source.game.id + '.json'));
      const doc = disk.ok ? disk.doc : null;
      const lists = [doc?.game?.events, doc?.anchor?.events];
      const events = lists.find((x) => Array.isArray(x) && x.length) || lists.find(Array.isArray);
      if (
        doc?.ownerProfileId === pid &&
        doc.game.finished === true &&
        Array.isArray(events) &&
        reviewSourceHash(doc.game, events) === reviewSourceHash(source.game, source.events) &&
        doc.review?.status === 'done'
      ) {
        const projected = projectReview(doc.review, { game: doc.game, events, mock: doc.mock, persistence: 'saved' });
        if (projected?.text && ['ai', 'rule'].includes(projected.mode) && doc.game.players.some((p) => p.seat === projected.seat)) {
          archivedReview = projected;
        }
      }
    } catch (_) {}
    reviewIssue = { code, archivedReview };
  }
  return api.json(res, api.statusOf(error, 503), {
    error: code || error.message,
    errorCode: code,
    ...(reviewIssue ? { reviewIssue } : {}),
  });
}

/**
 * 根据已归档的对局与点评快照，还原或获取对局运行时 Entry
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {object} source 数据源
 * @param {object} review 点评数据
 * @returns {object} 运行时 Entry
 */
function finishedReviewEntry(api, pid, gameId, source, review) {
  let entry = api.games.get(gameId);
  if (entry) return entry;
  const game = reviewSnapshot(source.game, source.events);
  if (!game) throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  const disk = api._readSaveDocStrict(path.join(api.saveDir, gameId + '.json'));
  if (!disk.ok || disk.doc.ownerProfileId !== pid) throw reviewFailure(503, 'REVIEW_SOURCE_SAVE_FAILED');

  game.started = true;
  game.toJSON = () => ({ ...source.game, started: true, events: source.events, llmStats: game.llmStats });
  game._anchor = disk.doc.anchor || null;
  const token = tokenId();
  entry = {
    game,
    mock: !!source.mock,
    ownerProfileId: pid,
    ownerNicknameSnapshot: disk.doc.ownerNicknameSnapshot,
    ownerEnglishNameSnapshot: disk.doc.ownerEnglishNameSnapshot,
    ownerHumanSeat: disk.doc.ownerHumanSeat,
    creationRequest: disk.doc.creationRequest,
    tokens: {
      player: typeof disk.doc.tokens?.player === 'string' && disk.doc.tokens.player ? disk.doc.tokens.player : token,
      god: typeof disk.doc.tokens?.god === 'string' && disk.doc.tokens.god ? disk.doc.tokens.god : token,
    },
    review,
    createdAt: Date.now(),
    lastAccess: Date.now(),
  };
  api.games.set(gameId, entry);
  return entry;
}

/**
 * 处理 GET /api/profiles/:pid/games/:gid/review 获取对局复盘点评
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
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
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 */
async function handleProfileSaveReview(api, res, pid, gameId) {
  try {
    return await api.reviewJobs.serialize(gameId, async () => {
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
 * 处理 POST /api/profiles/:pid/games/:gid/review/retry 显式重试中断的复盘作业
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {object} body 请求体（含 confirmRetry, requestId, expectedRequestId）
 */
async function handleProfileRetryReview(api, res, pid, gameId, body) {
  try {
    if (body.confirmRetry !== true || !REVIEW_UUID.test(body.requestId || '')) {
      throw reviewFailure(400, 'REVIEW_INTERRUPTED_CONFIRM_REQUIRED');
    }
    return await api.reviewJobs.serialize(gameId, async () => {
      const source = api._ownedPublicHistory(pid, gameId);
      const job = readReviewJob(api, pid, source.game, source.events);
      const repeat =
        job &&
        (job.requestId === body.requestId.toLowerCase() ||
          job.priorRequests?.some((r) => r.requestId === body.requestId.toLowerCase()));
      const interrupted = resolvedReview(api, source, pid, api.games.get(gameId));
      if (!repeat && (interrupted?.status !== 'interrupted' || (interrupted.requestId || null) !== (body.expectedRequestId || null))) {
        throw reviewFailure(409, 'REVIEW_RETRY_STALE');
      }
      const entry = finishedReviewEntry(api, pid, gameId, source, interrupted?.status === 'interrupted' ? interrupted : source.savedReview);
      const { executeStartReview } = require('../games/review/game-review-routes');
      return executeStartReview(api, res, entry, {
        token: entry.tokens.god,
        seat: job?.seat || interrupted?.seat || humanSeatOf(entry.game),
        regenerate: true,
        confirmRetry: true,
        requestId: body.requestId,
      });
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 503), { errorCode: e.errorCode || 'REVIEW_JOB_UNAVAILABLE' });
  }
}

/**
 * 处理 GET/PUT/POST /api/profiles/:pid/games/:gid/review/display 获取、写入或预览复盘展示层副本
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {object|null} body 请求体数据
 * @param {boolean} preview 是否为纯预览
 */
async function handleProfileReviewDisplay(api, req, res, pid, gid, body, preview) {
  let timer;
  let controller;
  let disconnect;
  let abortListener;
  let job;

  const resolve = () => {
    const source = api._ownedPublicHistory(pid, gid);
    const review = resolvedReview(api, source, pid, api.games.get(gid), false);
    ReviewDisplays.sourceHash(review);
    return review;
  };
  const record = (review) => api.reviewDisplays.get(pid, gid) || review.displayCopy || null;

  try {
    const review = resolve();
    const copy = record(review);
    if (!body) return api.json(res, 200, ReviewDisplays.snapshot(review, copy));
    if (!preview) {
      const out = await api.profiles._serialize(() => api.reviewDisplays.put(pid, gid, resolve, body));
      const entry = api.games.get(gid);
      if (entry?.ownerProfileId === pid) entry._reviewDisplayRevision = (entry._reviewDisplayRevision || 0) + 1;
      return api.json(res, 200, out);
    }
    if (body.confirmPaid !== true) throw ReviewDisplays.fail(400, 'REVIEW_DISPLAY_CONSENT_REQUIRED');
    const before = ReviewDisplays.check(review, copy, body);
    const cfg = api.aiConfig();
    if (!parseApiKeys(cfg).length || !cfg.model) throw ReviewDisplays.fail(400, 'REVIEW_DISPLAY_MODEL_REQUIRED');
    if (!api.keyBindingValid()) throw ReviewDisplays.fail(400, 'MODEL_BINDING_INVALID');
    job = pid + ':' + gid;
    if (api._reviewTranslationJobs.has(job)) throw ReviewDisplays.fail(409, 'REVIEW_DISPLAY_BUSY');
    if (!api._rateAllow(req, 'review-translation', 3, 60000, { includeLoopback: true })) {
      throw ReviewDisplays.fail(429, 'REVIEW_DISPLAY_RATE_LIMITED');
    }
    api._reviewTranslationJobs.add(job);
    controller = new AbortController();
    disconnect = () => {
      if (!res.writableEnded) controller.abort(ReviewDisplays.fail(409, 'REVIEW_DISPLAY_CANCELLED'));
    };
    res.on('close', disconnect);
    timer = setTimeout(() => controller.abort(ReviewDisplays.fail(504, 'REVIEW_DISPLAY_TIMEOUT')), REVIEW_TRANSLATION_MS);
    const aborted = new Promise((_, reject) => {
      abortListener = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    const out = await Promise.race([api._reviewTranslator(cfg, review.text, { signal: controller.signal }), aborted]);
    if (controller.signal.aborted) throw controller.signal.reason;
    const latest = resolve();
    ReviewDisplays.check(latest, record(latest), body);
    try {
      ReviewDisplays.validText(out.text);
      if (/```/u.test(out.text)) throw Error('Fence');
    } catch (_) {
      throw ReviewDisplays.fail(502, 'REVIEW_DISPLAY_OUTPUT_INVALID');
    }
    return api.json(res, 200, { ...before, text: out.text, translatorVersion: ReviewDisplays.VERSION });
  } catch (error) {
    const status = api.statusOf(error, preview ? 502 : 500);
    const errorCode = error.errorCode || (error.code === 'LLM_DEADLINE' ? 'REVIEW_DISPLAY_TIMEOUT' : 'REVIEW_DISPLAY_FAILED');
    return api.json(res, status, { errorCode });
  } finally {
    clearTimeout(timer);
    if (disconnect) res.off('close', disconnect);
    if (abortListener) controller?.signal.removeEventListener('abort', abortListener);
    if (controller) api._reviewTranslationJobs.delete(job);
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
