/**
 * @file review-persistence.js - 局终复盘点评的持久化与状态同步
 * @description 封装 reviewJob 状态落盘、对局存档强制同步及故障标记逻辑。
 */
'use strict';

const { reviewCopy } = require('../../../../reviews/jobs');

/**
 * 设置并推进对局的点评状态版本
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} review 点评数据
 */
function setReview(entry, review) {
  entry.review = review;
  entry.reviewRevision = (entry.reviewRevision || 0) + 1;
  entry.reviewPersistence = review.status === 'done' ? 'pending' : null;
}

/**
 * 异步持久化复盘点评至磁盘与作业仓
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} [options={}] 持久化选项
 * @returns {Promise<boolean>} 是否成功持久化
 */
async function persistReview(api, entry, { writeJob = true } = {}) {
  const review = entry.review;
  const revision = entry.reviewRevision || 0;
  entry.reviewPersistence = 'pending';
  if (writeJob && entry.reviewJob && ['done', 'error'].includes(review?.status)) {
    try {
      const record = {
        ...entry.reviewJob,
        status: review.status,
        revision: entry.reviewJob.revision + 1,
        review: reviewCopy(review),
      };
      await api.reviewJobs.write(record);
      entry.reviewJob = record;
      entry.reviewJobSaved = true;
    } catch (_) {
      entry.reviewJobSaved = false;
    }
  }
  try {
    if (entry.saving && entry.savePromise) await entry.savePromise;
    if (entry.review !== review) return false;
    const ok = await api.saveGame(entry, { force: true });
    if (entry.review !== review) return false;
    const saved = ok === true && entry.savedReviewRevision === revision;
    entry.reviewPersistence = saved ? 'saved' : entry.reviewJobSaved ? 'recovery' : 'failed';
    if (!saved) entry.saveFailed = true;
    return saved;
  } catch (_) {
    if (entry.review === review) {
      entry.reviewPersistence = entry.reviewJobSaved ? 'recovery' : 'failed';
      entry.saveFailed = true;
    }
    return false;
  }
}

module.exports = {
  setReview,
  persistReview,
};
