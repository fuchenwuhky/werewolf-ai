/**
 * @file game-review-save-routes.js - 对局复盘结果重新落盘与状态同步
 * @description 处理 POST /api/games/:id/review/save 重试落盘端点。
 */
'use strict';

/**
 * 处理 POST /api/games/:id/review/save 重试落盘复盘点评
 *
 * HTTP 契约（不可改动）：
 *   · token 不属于该对局 → 403 `{ error: 'token 无效' }`；
 *   · 对局未结束／点评未 done／作业仍处 pending 且未落盘 → 409 `{ errorCode: 'REVIEW_NOT_READY' }`；
 *   · 落盘成功 → 200 `{ ok: true, persistence }`；失败 → 503 `{ ok: false, persistence, errorCode: 'REVIEW_SAVE_FAILED' }`；
 *   · 串行队列本身不可用等异常 → `api.statusOf(e, 503)` 且带 `errorCode`（缺省 'REVIEW_JOB_UNAVAILABLE'）。
 *
 * 约定：整个落盘过程在 `reviewJobs` 的**按对局串行队列**里执行，避免与后台作业同时写同一对局；
 * 判定与写入都在队列回调内部完成，因此排队期间对局状态变化会被重新判定，而不是用入队时的快照。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 */
async function handleRetryReviewSave(api, res, entry, body) {
  if (api.viewerOf(entry, body?.token) == null) return api.json(res, 403, { error: 'token 无效' });
  try {
    // 串行队列回调：在队列内重新判定就绪状态并执行落盘，保证同一对局的写操作不交叉
    return await api.reviewJobs.serialize(entry.game.id, async () => {
      if (
        !entry.game.finished ||
        entry.review?.status !== 'done' ||
        (entry.reviewJob && entry.reviewPersistence === 'pending' && !entry.reviewJobSaved)
      ) {
        return api.json(res, 409, { errorCode: 'REVIEW_NOT_READY' });
      }
      const saved = await api._persistReview(entry, { writeJob: !entry.reviewJobSaved });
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

module.exports = {
  handleRetryReviewSave,
};
