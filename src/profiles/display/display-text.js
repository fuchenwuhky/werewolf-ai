/**
 * @file 英文展示副本（display copy）的文本规则与来源证明。
 *
 * 语义要点（改动前请先读这里）：
 *   · **原文只读**：英文副本独立于原文存在，并携带 sourceBio＋sourceHash 作为"我译的是哪一版原文"的证据；
 *   · **来源必须可核对**：导入／导出时先验证明（摘要对得上、修订号合法、有用户确认标记）才允许写入，
 *     避免把别处改过的副本当成合法副本带进来；
 *   · **修订号单调递增**：每次用户确认编辑 +1，用于乐观并发与"是否被改过"的判断；
 *   · 所有失败一律抛 code 400 的业务错误（输入问题，不是服务端故障）。
 */
'use strict';
const crypto = require('crypto');

const NAME_MAX = 20;
const BIO_MAX = 100;

/**
 * 抛出"输入不合法"业务错误（统一 code 400）。
 *
 * @param {string} message 面向调用方的说明
 * @returns {never} 总是抛出
 */
const bad = message => { throw Object.assign(new Error(message), { code: 400 }); };

/**
 * 计算原文摘要（sha256 十六进制）。
 *
 * 用途是"这条副本对应哪一版原文"的证据，不是安全用途；原文变化时摘要必然变化。
 *
 * @param {string} text 原文
 * @returns {string} 十六进制摘要
 */
const hashSource = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 校验并归一化一段"英文文本"（去首尾空白 + 长度与字符集检查）。
 *
 * 拒绝中文与控制/双向文本控制字符：副本的用途是给英文读者看，
 * 混入中文说明它不是英文副本；而双向控制字符会让展示文本与实际内容不一致（可被用来伪装）。
 *
 * @param {*} value 待校验值
 * @param {number} max 最大字符数（按码点计，不是 UTF-16 单元）
 * @param {string} field 字段名（用于错误文案）
 * @returns {string} 去空白后的文本
 */
function englishText(value, max, field) {
  if (typeof value !== 'string') bad(`${field} must be a string`);
  const text = value.trim();
  // 按码点计数：表情等代理对按 1 个字符算，避免"看起来没超却被拒"
  if ([...text].length > max) bad(`${field} is too long (maximum ${max} characters)`);
  if (/\p{Script=Han}|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    bad(`${field} must not contain Chinese text or control characters`);
  }
  return text;
}

/**
 * 校验并归一化英文昵称。
 *
 * @param {string} [value] 英文昵称（缺省为空串）
 * @returns {string} 去空白后的昵称
 */
function englishName(value = '') { return englishText(value, NAME_MAX, 'englishName'); }

/**
 * 校验展示副本的"来源证明"：原文、原文摘要、修订号与用户确认标记。
 *
 * 抽成独立函数：让 normalizeEnglishBio 保持"先看形态、再看内容、最后验证明"的线性结构。
 *
 * @param {object} value 待校验的展示副本
 * @returns {void}
 */
function checkBioProvenance(value) {
  if (typeof value.sourceBio !== 'string' || [...value.sourceBio].length > BIO_MAX) bad('Invalid englishBio.sourceBio');
  // 摘要对不上：这条副本不是针对这份原文产生的（可能被改过或来自别处），拒绝
  if (value.sourceHash !== hashSource(value.sourceBio)) bad('englishBio source hash does not match');
  if (!Number.isSafeInteger(value.revision) || value.revision < 1 || value.editedByUser !== true) bad('Invalid englishBio provenance');
}

/**
 * 用户手工确认过的展示副本，独立于原文存在。
 *
 * 空文本表示"清空副本"，返回 null（而不是一条空记录）；修订号在上一版基础上 +1，
 * 溢出（不再是安全整数）即拒绝，避免并发判断失真。
 *
 * @param {*} value 用户填写的英文正文
 * @param {string} sourceBio 当时的原文
 * @param {{revision?: number}|null} [previous] 上一版副本
 * @returns {{text: string, sourceBio: string, sourceHash: string, revision: number, editedByUser: boolean}|null} 新副本或 null
 */
function makeEnglishBio(value, sourceBio, previous) {
  const text = englishText(value, BIO_MAX, 'englishBio');
  if (!text) return null;
  const revision = (Number.isSafeInteger(previous?.revision) ? previous.revision : 0) + 1;
  if (!Number.isSafeInteger(revision)) bad('englishBio revision exhausted');
  return { text, sourceBio, sourceHash: hashSource(sourceBio),
    revision, editedByUser: true };
}

/**
 * 归一化"导入进来的"展示副本：先验形态与内容，再验来源证明。
 *
 * 与 makeEnglishBio 的区别：这条路径的输入来自外部（导入包），因此**必须**校验来源证明；
 * 而用户在本机确认编辑时，来源证明是当场生成的。
 *
 * @param {*} value 导入包里的展示副本
 * @returns {{text: string, sourceBio: string, sourceHash: string, revision: number, editedByUser: boolean}|null} 归一化副本或 null
 */
function normalizeEnglishBio(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) bad('englishBio must be a display-copy record');
  const text = englishText(value.text, BIO_MAX, 'englishBio.text');
  if (!text) bad('englishBio.text must not be empty');
  checkBioProvenance(value);
  return { text, sourceBio: value.sourceBio, sourceHash: value.sourceHash, revision: value.revision, editedByUser: true };
}

module.exports = { englishName, makeEnglishBio, normalizeEnglishBio, hashSource };
