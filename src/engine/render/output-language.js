/**
 * @file 纯输出语言校验，属引擎的**冻结契约**的一部分；不依赖任何模型。
 *
 * 语义要点（改动前请先读这里）：
 *   · 只对**英文对局**且属于"文本类任务"的载荷做校验，其余一律放行（返回 null）；
 *   · 三条判据的**顺序与文案即契约**：错误文案会被原样回给模型作为重写指令；
 *   · 狼人内部发言的**词数上限更严**（80 而非 120），因为那是私下交流、需要更短。
 */
'use strict';

/** 需要做输出语言校验的文本类任务（其余任务不校验） */
const TEXT_TASKS = new Set(['speech', 'pk_speech', 'sheriff_speech', 'lastwords', 'wolf_chat', 'wolf_propose', 'wolf_say']);

/**
 * 统计英文单词数（连字符与撇号算作词内字符，不拆词）。
 *
 * @param {*} text 待统计文本（非字符串按空串处理）
 * @returns {number} 单词数
 */
function wordCount(text) { return (String(text || '').match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) || []).length; }

/**
 * 校验一段"应为英文"的发言；返回错误说明或 null（通过）。
 *
 * 三条判据按序短路：
 *   ① 必须是非空字符串；
 *   ② 不得含汉字，且必须含至少一个拉丁字母（防"用非英文名字称呼玩家"）；
 *   ③ 长度上限：2400 字符或 `maxWords` 个英文单词（**两个上限都要看**）。
 * 返回的文案会被原样回给模型作为重写指令，属契约的一部分。
 *
 * @param {*} text 模型输出文本
 * @param {number} [maxWords=120] 英文单词上限
 * @returns {string|null} 错误说明；null 表示通过
 */
function englishError(text, maxWords = 120) {
  if (typeof text !== 'string' || !text.trim()) return 'Return a non-empty English statement.';
  if (/\p{Script=Han}/u.test(text) || !/[A-Za-z]/.test(text)) return 'Use English only; refer to players by seat number, not non-English names.';
  if (text.length > 2400 || wordCount(text) > maxWords) return `Use no more than ${maxWords} English words; do not truncate a sentence.`;
  return null;
}

/**
 * 按对局语言与任务类型决定是否校验，并给出该任务的词数上限。
 *
 * 只对英文对局的文本类任务生效；狼人内部发言（`wolf_*`）上限 80，公开发言 120。
 *
 * @param {string} locale 内容语言
 * @param {string} task 任务名
 * @param {object} payload 模型输出载荷
 * @returns {string|null} 错误说明；null 表示通过或不适用
 */
function outputError(locale, task, payload) {
  if (locale !== 'en-US' || !TEXT_TASKS.has(task)) return null;
  return englishError(payload?.text, task.startsWith('wolf_') ? 80 : 120);
}

module.exports = { TEXT_TASKS, wordCount, englishError, outputError };
