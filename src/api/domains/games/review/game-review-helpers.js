/**
 * @file game-review-helpers.js - 复盘作业核验、展示层装饰与数据投影辅助工具
 * @description 提取局终点评的作业校验、展示层别名副本包装及综合投影逻辑。
 */
'use strict';

const { projectReview } = require('../../../../reviews/display');
const { sourceHash: reviewSourceHash, fail: reviewFailure } = require('../../../../reviews/jobs');
const ReviewDisplays = require('../../../../reviews/display-copy');
const { ruleReview, ruleDisplayTexts } = require('../../../../ai/agent/persona/coach');

/**
 * 读取并核验对局关联的点评作业
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} game 对局实例
 * @param {object[]} [events=game.events] 事件列表
 * @returns {object|null} 校验通过的点评作业
 */
function readReviewJob(api, pid, game, events = game.events) {
  const job = api.reviewJobs.read(game.id);
  if (!job) return null;
  if (job.ownerProfileId !== pid || job.sourceHash !== reviewSourceHash(game, events)) {
    throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  }
  return job;
}

/**
 * 包装并附加展示层翻译或别名副本
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object|null} review 点评数据
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @returns {object|null} 增强后的点评数据
 */
function withReviewDisplay(api, review, pid, gid) {
  if (review?.status !== 'done' || !pid) return review;
  try {
    return ReviewDisplays.apply(review, api.reviewDisplays.get(pid, gid));
  } catch (_) {
    return { ...review, displayCopy: null, displayCopyStatus: 'unavailable', displayCopyError: 'REVIEW_DISPLAY_STORAGE_FAILED' };
  }
}

/**
 * 统一解析并投影当前对局的最佳可用点评结果
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} source 数据源
 * @param {string} pid 档案 UUID
 * @param {object|null} [live=null] 内存实时 Entry
 * @param {boolean} [withDisplay=true] 是否附加展示层副本
 * @returns {object} 点评投影结果
 */
function resolvedReview(api, source, pid, live = null, withDisplay = true) {
  const project = (review, scope = source) => {
    const out = projectReview(review, scope);
    return withDisplay ? withReviewDisplay(api, out, pid, source.game.id) : out;
  };
  const job =
    live?.reviewJob?.runtimeId === api.reviewRuntimeId
      ? live.reviewJob
      : readReviewJob(api, pid, source.game, source.events);
  if (job && (job.ownerProfileId !== pid || job.sourceHash !== reviewSourceHash(source.game, source.events))) {
    throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
  }
  if (job?.status === 'running' && job.runtimeId !== api.reviewRuntimeId) {
    return {
      status: 'interrupted',
      seat: job.seat,
      at: job.at,
      contentLocale: job.contentLocale,
      requestId: job.requestId,
      mayHaveCharged: true,
      previousReview: source.savedReview?.status === 'done' ? project(source.savedReview) : null,
    };
  }
  if (job && job.status !== 'running' && !(live?.review?.status === 'running' && live.reviewJob?.requestId !== job.requestId)) {
    const inArchive = source.savedReview?.status === job.status && source.savedReview.text === job.review.text;
    return project(job.review, { ...source, persistence: inArchive && source.persistence !== 'failed' ? source.persistence : 'recovery' });
  }
  if (!live && source.savedReview?.status === 'running') {
    return {
      status: 'interrupted',
      seat: source.savedReview.seat || null,
      at: source.savedReview.at || null,
      contentLocale: source.game.contentLocale || 'zh-CN',
      mayHaveCharged: !source.mock,
    };
  }
  return project(source.savedReview);
}

/**
 * 处理 Mock 局快速规则点评
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} facts 点评事实数据
 * @param {number} seat 座位号
 */
async function executeMockReview(api, res, entry, facts, seat) {
  const { game } = entry;
  api._setReview(entry, {
    status: 'done',
    mode: 'rule',
    text: ruleReview(facts, game),
    seat,
    at: Date.now(),
    ms: 0,
    contentLocale: game.contentLocale,
    displayTexts: ruleDisplayTexts(facts, game),
    fallbackReasonCode: 'mock',
    fallbackReason:
      game.contentLocale === 'en-US'
        ? 'This is a Mock practice match. No model was called; the review is rule-based.'
        : '本局是 Mock 试玩（不调用 API），因此只给规则点评',
  });
  if (!(await api._persistReview(entry))) {
    return api.json(res, 503, { ok: false, status: 'done', errorCode: 'REVIEW_SAVE_FAILED', persistence: 'failed' });
  }
  return api.json(res, 200, { ok: true, status: 'done', mode: 'rule' });
}

module.exports = {
  readReviewJob,
  withReviewDisplay,
  resolvedReview,
  executeMockReview,
};

