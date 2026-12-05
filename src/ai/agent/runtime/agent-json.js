/**
 * agent-json.js — 智能体大模型输出 JSON 文本提取与容错解析工具
 *
 * 负责从模型文本输出中提取首个合法 JSON 结构，
 * 兼容 Markdown 代码块标记（```json）、前后缀思考文本及转义字符。
 */
'use strict';

/** 去掉 Markdown 代码块围栏并 trim */
function stripFences(text) {
  return text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

/** 尝试 JSON.parse；失败返回 null（不抛错） */
function parseOrNull(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

/**
 * 推进一个字符的括号/字符串扫描状态
 * @param {{depth:number,inStr:boolean,esc:boolean}} state 扫描状态（原地更新）
 * @param {string} c 当前字符
 * @returns {boolean} 是否刚好闭合最外层对象
 */
function advanceJsonScan(state, c) {
  if (state.esc) { state.esc = false; return false; }
  if (c === '\\') { if (state.inStr) state.esc = true; return false; }
  if (state.inStr) { if (c === '"') state.inStr = false; return false; }
  if (c === '"') { state.inStr = true; return false; }
  if (c === '{') { state.depth++; return false; }
  if (c !== '}') return false;
  state.depth--;
  return state.depth === 0;
}

/**
 * 从第一个 { 开始做括号配对扫描（跳过字符串与转义），找到闭合对象就解析
 * @param {string} text 已去围栏的文本
 * @param {number} start 第一个 { 的位置
 * @returns {object|null}
 */
function findBalancedJson(text, start) {
  const state = { depth: 0, inStr: false, esc: false };
  for (let i = start; i < text.length; i++) {
    if (advanceJsonScan(state, text[i])) return parseOrNull(text.slice(start, i + 1));
  }
  return null;
}

/**
 * 从模型混合文本中提取 JSON 对象
 * @param {string|null|undefined} text - 模型原始回复文本
 * @returns {object|null} 解析出的 JSON 对象或 null
 */
function extractJson(text) {
  if (!text || typeof text !== 'string') return null;
  const t = stripFences(text);
  try { return JSON.parse(t); } catch (_) { /* 尝试花括号匹配截取 */ }
  const start = t.indexOf('{');
  if (start === -1) return null;
  return findBalancedJson(t, start);
}

module.exports = {
  extractJson,
};
