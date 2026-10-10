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
 * 把点评作业记录写入作业仓（失败只降级标记，不抛错）
 *
 * 约定：记录是"作业仓里的上一份记录 + 本次点评状态 + 版本号加一"，写成功才把它挂回
 * `entry.reviewJob` 并置 `reviewJobSaved = true`；任何写失败都被吞掉并置
 * `reviewJobSaved = false`，由调用方据此推导后续 persistence 状态，因此本函数不返回结果。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} review 已进入终态的点评数据
 * @returns {Promise<void>} 无返回值（结果体现在 entry 的字段上）
 */
async function writeReviewJobRecord(api, entry, review) {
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

/**
 * 由落盘结果推导对局的持久化状态标签
 *
 * 约定：存档写成功为 'saved'；写失败但作业仓留有可回放的记录为 'recovery'；
 * 两者都没有为 'failed'（前端据此提示"点评可能丢失"）。
 *
 * @param {object} entry 对局实体 Entry
 * @param {boolean} saved 存档是否已成功落盘
 * @returns {'saved'|'recovery'|'failed'} 持久化状态标签
 */
function persistenceStateOf(entry, saved) {
  if (saved) return 'saved';
  return entry.reviewJobSaved ? 'recovery' : 'failed';
}

/**
 * 落盘失败时的状态回退标记
 *
 * 约定：只有在 `entry.review` 仍是本次落盘的那个对象时才标记——点评已被替换说明
 * 有更新的一次落盘在途，此时改状态会把新点评误标成失败。标记内容为
 * recovery/failed 状态与 `saveFailed = true`（供存档层提示）。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} review 本次落盘的点评对象（用于身份比对）
 * @returns {void}
 */
function markReviewSaveFailure(entry, review) {
  if (entry.review !== review) return;
  entry.reviewPersistence = persistenceStateOf(entry, false);
  entry.saveFailed = true;
}

/**
 * 强制把对局存档同步到磁盘，并回报是否真的落盘成功
 *
 * 约定：同一对局正在存档时先等它结束；等待期间点评被替换（`entry.review` 不再是传入对象）
 * 就放弃本次落盘并返回 false，避免把过期副本写进存档。成功判定要求 `api.saveGame` 返回
 * true **且**存档记下的 `savedReviewRevision` 等于本次版本号；未达标时置 `saveFailed`
 * 并按作业仓状态推导 recovery/failed。本函数**不抛错**，异常一律转为 false + 失败标记。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} review 本次落盘的点评对象（用于身份比对）
 * @param {number} revision 本次点评的版本号
 * @returns {Promise<boolean>} 是否成功落盘
 */
async function saveReviewToDisk(api, entry, review, revision) {
  try {
    if (entry.saving && entry.savePromise) await entry.savePromise;
    if (entry.review !== review) return false;
    const ok = await api.saveGame(entry, { force: true });
    if (entry.review !== review) return false;
    const saved = ok === true && entry.savedReviewRevision === revision;
    entry.reviewPersistence = persistenceStateOf(entry, saved);
    if (!saved) entry.saveFailed = true;
    return saved;
  } catch (_) {
    markReviewSaveFailure(entry, review);
    return false;
  }
}

/**
 * 异步持久化复盘点评至磁盘与作业仓
 *
 * 约定：进入即把 persistence 标为 'pending'（表示有一次落盘在途）；`writeJob` 为真且
 * 作业记录已进入终态（done/error）时先补写作业仓，**作业仓写失败不影响**随后对存档的
 * 强制同步。存档同步失败不抛错，返回 false 并留下 recovery/failed 状态与 saveFailed 标记，
 * 由调用方（路由）转成 503 + REVIEW_SAVE_FAILED。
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
    await writeReviewJobRecord(api, entry, review);
  }
  return saveReviewToDisk(api, entry, review, revision);
}

module.exports = {
  setReview,
  persistReview,
};
