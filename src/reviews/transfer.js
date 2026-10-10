/**
 * @file 复盘在跨设备传输时的"可携带文本"提取。
 *
 * 语义要点（改动前请先读这里）：
 *   · **只带走成品文本**：任务身份、重试许可、凭据与引擎状态一律不跨设备；
 *   · **失败关闭**：任何不自洽的复盘（状态不是 done、正文为空、座位不在本局、语言对不上、
 *     展示副本形态非法或超长）一律按**同一个错误码**拒绝，不"尽力导出半个"；
 *   · 校验通过后交给 `reviewCopy` 做投影（由那里决定真正带走哪些字段）。
 */
'use strict';
// Portable completed text only. No task identity, retry permission, credentials or engine state crosses devices.
const { reviewCopy } = require('./jobs');

/**
 * 复盘本身是否自洽：已完成、有正文、座位属于本局、语言与对局一致。
 *
 * @param {object} review 复盘记录
 * @param {object} game 对局
 * @returns {boolean} 是否自洽
 */
function reviewSelfConsistent(review, game) {
  if (review.status !== 'done' || typeof review.text !== 'string' || !review.text.trim()) return false;
  if (!Array.isArray(game?.players)) return false;
  // 座位必须真实存在于本局：防止把别局的复盘挂到这一局
  if (!game.players.some((p) => p.seat === review.seat)) return false;
  return review.contentLocale === (game.contentLocale || 'zh-CN');
}

/**
 * 展示副本是否形态合法：要么没有，要么是"非数组的对象"，且每个语言的文本都是长度受限的字符串。
 *
 * @param {object} review 复盘记录
 * @returns {boolean} 是否合法
 */
function displayTextsOk(review) {
  if (review.displayTexts == null) return true;
  if (typeof review.displayTexts !== 'object' || Array.isArray(review.displayTexts)) return false;
  for (const locale of ['zh-CN', 'en-US']) {
    const text = review.displayTexts[locale];
    // 未提供该语言＝可以；提供了就必须是长度受限的字符串
    if (text !== undefined && (typeof text !== 'string' || text.length > 32000)) return false;
  }
  return true;
}

/**
 * 提取可跨设备携带的复盘文本。
 *
 * `review` 为 null 时返回 null —— "没有复盘"是合法状态，不是错误；
 * 其余任何不自洽都抛带 `code` 与 `errorCode` 的错误（默认 400）。
 *
 * @param {object|null} review 复盘记录
 * @param {object} game 对局
 * @param {number} [code] 失败时使用的 HTTP 状态码
 * @returns {object|null} 可携带的复盘文本，或 null
 * @throws {Error} 复盘不自洽时
 */
function completedReview(review, game, code = 400) {
  if (review == null) return null;
  // 统一失败出口：所有校验失败都用同一个错误码，避免调用方靠错误文案区分内部原因
  const fail = () => { throw Object.assign(new Error('REVIEW_TRANSFER_INVALID'), { code, errorCode: 'REVIEW_TRANSFER_INVALID' }); };
  if (!reviewSelfConsistent(review, game)) fail();
  if (!displayTextsOk(review)) fail();
  try { return reviewCopy(review); } catch (_) { return fail(); }
}
module.exports = { completedReview };
