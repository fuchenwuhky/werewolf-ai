'use strict';
// Display copies belong to the owner-private annotation document, never the game or AI memory.
const crypto = require('crypto');
const TARGET = 'en-US';
const VIEWER_SCOPE = 'owner-private';
const MAX_TEXT = 2000;
const VERSION = 'note-display-v1';

/**
 * 构造带业务码的校验失败错误。
 * 约定：错误上同时挂 code（HTTP 语义码）与 errorCode（前端可判定的字符串码），
 * 调用方按 code 回状态码、按 errorCode 出提示；本函数只造错，不改任何状态、不落盘。
 * @param {number} code HTTP 语义码
 * @param {string} errorCode 业务错误码
 * @returns {Error} 带 code／errorCode 的错误对象
 */
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });

/**
 * 计算原文的 sha256 十六进制摘要，作为"这份译文对应哪一版原文"的证据。
 * 约定：入参为空值或非字符串时按空串计算（不抛错），摘要恒为 64 位小写十六进制；
 * 同一文本永远得到同一摘要，因此可用于幂等比对与并发冲突判定。
 * @param {string} text 原文
 * @returns {string} 64 位十六进制摘要
 */
const sourceHash = text => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

/**
 * 判断座位号是否为合法形态（1 至 999 的十进制整数文本）。
 * 约定：只判形态、不查该座位在对局里是否存在；非字符串入参先转字符串再判，纯函数、无副作用。
 * @param {string|number} seat 座位号
 * @returns {boolean} 形态合法为 true
 */
const validSeat = seat => /^[1-9][0-9]{0,2}$/.test(String(seat));

/**
 * 校验并返回展示译文文本。
 * 约定：非字符串、纯空白、超长（超过 MAX_TEXT）、含汉字或含控制字符一律拒绝，
 * 抛 NOTE_TRANSLATION_TEXT_INVALID（code 400）；通过时**原样返回入参**，不裁剪、不转义、不做语言判定。
 * 这是"译文只存英文副本、原文边界不被侵入"的第一道闸门。
 * @param {string} text 待校验的译文文本
 * @returns {string} 原样返回的合法文本
 */
function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT
    || /\p{Script=Han}/u.test(text) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) {
    throw fail(400, 'NOTE_TRANSLATION_TEXT_INVALID');
  }
  return text;
}

/**
 * 判断记录的"身份与修订"元字段是否存在非法项（目标语言、查看范围、来源摘要、源修订号、展示修订号）。
 * 约定：返回 true 表示应拒绝该记录；子表达式保持原有短路顺序，因此只读入参、不抛错；
 * 调用方保证 raw 已是非数组对象（本函数不重复判形状）。
 * @param {object} raw 原始记录
 * @returns {boolean} 存在非法项为 true
 */
function recordIdentityInvalid(raw) {
  return raw.targetLocale !== TARGET || raw.viewerScope !== VIEWER_SCOPE
    || !/^[a-f0-9]{64}$/.test(raw.sourceHash || '')
    || !Number.isSafeInteger(raw.sourceRevision) || raw.sourceRevision < 0
    || !Number.isSafeInteger(raw.revision) || raw.revision < 1;
}

/**
 * 判断记录的"译者与时间"元字段是否存在非法项（是否用户手改、翻译器版本、更新时间）。
 * 约定：返回 true 表示应拒绝该记录；updatedAt 必须能被 Date.parse 解析（否则视为伪造或截断），
 * translatorVersion 必须是 1 至 64 位小写字母／数字／连字符；只读入参、不抛错。
 * @param {object} raw 原始记录
 * @returns {boolean} 存在非法项为 true
 */
function recordProvenanceInvalid(raw) {
  return typeof raw.editedByUser !== 'boolean'
    || typeof raw.translatorVersion !== 'string' || !/^[a-z0-9-]{1,64}$/.test(raw.translatorVersion)
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt));
}

/**
 * 把外部传入的原始记录归一化成固定字段白名单的译文记录。
 * 约定：形状、身份、译者与时间任一项非法即抛 NOTE_TRANSLATION_RECORD_INVALID（code 400），
 * **不返回部分结果**；通过后回填常量 targetLocale／viewerScope，未登记字段（如 token）一律丢弃，
 * 不落盘也不回传；文本另过 validText 校验。幂等——对已归一化的记录再跑一次结果等价。
 * @param {object} raw 原始记录
 * @returns {object} 归一化后的译文记录
 */
function normalizeRecord(raw) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object'
    || recordIdentityInvalid(raw) || recordProvenanceInvalid(raw)) {
    throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
  }
  return { targetLocale: TARGET, viewerScope: VIEWER_SCOPE, sourceHash: raw.sourceHash,
    sourceRevision: raw.sourceRevision, revision: raw.revision, text: validText(raw.text),
    editedByUser: raw.editedByUser, translatorVersion: raw.translatorVersion, updatedAt: raw.updatedAt };
}

/**
 * 归一化"座位 → 译文记录"整表。
 * 约定：undefined 视为空表返回 {}（首次导入没有译文是正常情况）；非对象、数组或座位数超过 999
 * 一律抛 NOTE_TRANSLATION_RECORD_INVALID（code 400）；**逐条校验、遇到第一个坏记录或坏座位号即
 * 整体失败**，不写入任何部分结果；座位键必须是 1 至 999 的十进制文本。无副作用。
 * @param {object|undefined} raw 原始映射表
 * @returns {object} 归一化后的映射表（键为座位号字符串）
 */
function normalizeMap(raw) {
  if (raw === undefined) return {};
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || Object.keys(raw).length > 999) {
    throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
  }
  const out = {};
  for (const [seat, value] of Object.entries(raw)) {
    if (!validSeat(seat)) throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
    out[seat] = normalizeRecord(value);
  }
  return out;
}

/**
 * 生成某个座位的展示快照（原文、来源摘要、状态与译文）。
 * 约定：状态三态——没有译文为 missing；摘要一致且原文非空为 current；其余（含原文被清空但译文还在）
 * 为 stale；缺字段时以空串／null 兜底。只读文档、不改文档、不抛错，可安全用于只读展示接口与轮询。
 * @param {object} doc 标注文档
 * @param {string} seat 座位号
 * @returns {{sourceNote: string, sourceHash: string, sourceRevision: number, status: string, translation: object|null, targetLocale: string, viewerScope: string}} 展示快照
 */
function snapshot(doc, seat) {
  const sourceNote = doc.seats?.[seat]?.note || '';
  const translation = doc.noteTranslations?.[seat] || null;
  const hash = sourceHash(sourceNote);
  return { sourceNote, sourceHash: hash, sourceRevision: doc.revision,
    status: !translation ? 'missing' : translation.sourceHash === hash && sourceNote ? 'current' : 'stale',
    translation, targetLocale: TARGET, viewerScope: VIEWER_SCOPE };
}

/**
 * 生成整个文档的座位展示快照表。
 * 约定：座位集合取"已有笔记的座位"与"已有译文的座位"的**并集**——原文被清空但译文尚存的座位仍会出现
 * （状态 stale），不会静默消失；只读、无副作用，可重复调用且结果稳定。
 * @param {object} doc 标注文档
 * @returns {object} 座位号 → 展示快照
 */
function displayMap(doc) {
  const out = {};
  for (const seat of new Set([...Object.keys(doc.seats || {}), ...Object.keys(doc.noteTranslations || {})])) {
    out[seat] = snapshot(doc, seat);
  }
  return out;
}

/**
 * 判断快照请求的三个入参是否非法（座位号、来源摘要、客户端已知的译文修订号）。
 * 约定：返回 true 表示应拒绝；修订号必须是非负安全整数且小于 MAX_SAFE_INTEGER——
 * 上限排除是为了不让"已是最新"的哨兵值混进合法修订号；只读入参、不抛错。
 * @param {string} seat 座位号
 * @param {string} hash 客户端持有的来源摘要
 * @param {number} revision 客户端已知的译文修订号
 * @returns {boolean} 存在非法项为 true
 */
function requestShapeInvalid(seat, hash, revision) {
  return !validSeat(seat) || !/^[a-f0-9]{64}$/.test(hash || '') || !Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER;
}

/**
 * 乐观并发校验：确认客户端手上的来源摘要与译文修订号仍是当前最新，通过则返回最新快照。
 * 约定（失败语义，调用方据此回状态码）：
 *   · 入参形态非法 → NOTE_TRANSLATION_REQUEST_INVALID（400）；
 *   · 原文为空 → NOTE_TRANSLATION_SOURCE_EMPTY（400，没有原文就没有可译对象）；
 *   · 来源摘要不符 → NOTE_TRANSLATION_SOURCE_CHANGED（409，原文已变，译文不能再写）；
 *   · 译文修订号不符 → NOTE_TRANSLATION_CHANGED（409，别人先改过，本次写入作废）。
 * 只读不写、可安全重试；返回的是**校验当时**的快照，调用方须在同一临界区内完成落盘。
 * @param {object} doc 标注文档
 * @param {string} seat 座位号
 * @param {string} hash 客户端持有的来源摘要
 * @param {number} revision 客户端已知的译文修订号
 * @returns {object} 当前展示快照
 */
function checkSnapshot(doc, seat, hash, revision) {
  if (requestShapeInvalid(seat, hash, revision)) {
    throw fail(400, 'NOTE_TRANSLATION_REQUEST_INVALID');
  }
  const current = snapshot(doc, seat);
  if (!current.sourceNote) throw fail(400, 'NOTE_TRANSLATION_SOURCE_EMPTY');
  if (current.sourceHash !== hash) throw fail(409, 'NOTE_TRANSLATION_SOURCE_CHANGED');
  if ((current.translation?.revision || 0) !== revision) throw fail(409, 'NOTE_TRANSLATION_CHANGED');
  return current;
}

module.exports = { TARGET, VIEWER_SCOPE, MAX_TEXT, VERSION, fail, sourceHash, validSeat, validText,
  normalizeRecord, normalizeMap, snapshot, displayMap, checkSnapshot };
