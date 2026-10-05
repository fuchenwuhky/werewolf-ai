'use strict';
// Portable completed text only. No task identity, retry permission, credentials or engine state crosses devices.
const { reviewCopy } = require('./jobs');
function completedReview(review, game, code = 400) {
  if (review == null) return null;
  const fail = () => { throw Object.assign(new Error('REVIEW_TRANSFER_INVALID'), { code, errorCode: 'REVIEW_TRANSFER_INVALID' }); };
  if (review.status !== 'done' || typeof review.text !== 'string' || !review.text.trim()
    || !Array.isArray(game?.players) || !game.players.some(p => p.seat === review.seat)
    || review.contentLocale !== (game.contentLocale || 'zh-CN')) fail();
  if (review.displayTexts != null && (typeof review.displayTexts !== 'object' || Array.isArray(review.displayTexts))) fail();
  for (const locale of ['zh-CN', 'en-US']) {
    const text = review.displayTexts?.[locale];
    if (text !== undefined && (typeof text !== 'string' || text.length > 32000)) fail();
  }
  try { return reviewCopy(review); } catch (_) { return fail(); }
}
module.exports = { completedReview };
