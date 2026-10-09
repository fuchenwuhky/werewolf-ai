/**
 * agent-json.js — 智能体大模型输出 JSON 文本提取与容错解析工具
 *
 * 负责从模型文本输出中提取首个合法 JSON 结构，
 * 兼容 Markdown 代码块标记（```json）、前后缀思考文本及转义字符。
 */
'use strict';

/**
 * 从模型混合文本中提取 JSON 对象
 * @param {string|null|undefined} text - 模型原始回复文本
 * @returns {object|null} 解析出的 JSON 对象或 null
 */
function extractJson(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  try { return JSON.parse(t); } catch (_) { /* 尝试花括号匹配截取 */ }

  const start = t.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;

  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { if (inStr) esc = true; continue; }
    if (inStr) {
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(t.slice(start, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}

module.exports = {
  extractJson,
};
