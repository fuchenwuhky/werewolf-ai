/**
 * @file game-review-save-routes.js - 对局复盘结果重新落盘与状态同步
 * @description 处理 POST /api/games/:id/review/save 重试落盘端点。
 */
'use strict';

/**
 * 处理 POST /api/games/:id/review/save 重试落盘复盘点评
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 */
async function handleRetryReviewSave(api, res, entry, body) {
  if (api.viewerOf(entry, body?.token) == null) return api.json(res, 403, { error: 'token 无效' });
  try {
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
