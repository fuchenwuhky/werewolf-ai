/** Pure output-language validation, part of the engine's frozen game contract. No model dependency. */
'use strict';
const TEXT_TASKS = new Set(['speech', 'pk_speech', 'sheriff_speech', 'lastwords', 'wolf_chat', 'wolf_propose', 'wolf_say']);
function wordCount(text) { return (String(text || '').match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) || []).length; }
function englishError(text, maxWords = 120) {
  if (typeof text !== 'string' || !text.trim()) return 'Return a non-empty English statement.';
  if (/\p{Script=Han}/u.test(text) || !/[A-Za-z]/.test(text)) return 'Use English only; refer to players by seat number, not non-English names.';
  if (text.length > 2400 || wordCount(text) > maxWords) return `Use no more than ${maxWords} English words; do not truncate a sentence.`;
  return null;
}
function outputError(locale, task, payload) {
  if (locale !== 'en-US' || !TEXT_TASKS.has(task)) return null;
  return englishError(payload?.text, task.startsWith('wolf_') ? 80 : 120);
}
module.exports = { TEXT_TASKS, wordCount, englishError, outputError };
