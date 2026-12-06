/** Estimated whole-request window, including schema, output and explicit safety margin. */
'use strict';
const { estimateTokens } = require('../../accounting/tokens');

/**
 * 估算消息数组占用的输入 token（含每条 8 token 封装开销 + 固定 16 token 余量）。
 * @param {Array<object>} messages 消息数组
 * @returns {number}
 */
function messageTokens(messages) {
  let total = 16;
  for (const message of messages) {
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || '');
    total += 8 + estimateTokens(content);
  }
  return total;
}
/**
 * 估算 responseFormat schema 的 token；无 schema 返回 0。
 * @param {object|undefined} format responseFormat
 * @returns {number}
 */
function schemaTokens(format) { return format ? estimateTokens(JSON.stringify(format)) : 0; }
/**
 * 预留安全余量：至少 128 token，或窗口的 8%。
 * @param {number} limit 窗口上限
 * @returns {number}
 */
function safetyTokens(limit) { return Math.max(128, Math.ceil(limit * 0.08)); }
/**
 * 构造“配置窗口装不下必需输入与预留输出”的本地错误。
 * @returns {Error}
 */
function contextBudgetError() {
  return Object.assign(new Error('The configured context window cannot hold the required input and reserved output'),
    { code: 'LLM_CONTEXT_BUDGET', retryable: false, local: true });
}
/**
 * 在窗口上限内分配系统、schema、安全余量与输出预算。
 * @param {object} input 参数
 * @returns {object} 分配结果（含 impossible 标记）
 */
function allocate({ limit, systemMessage, responseFormat, minimumInput, maxTokens, hardCap, minimumOutput = 128 }) {
  const system = messageTokens([systemMessage, { role: 'user', content: '' }]);
  const schema = schemaTokens(responseFormat), safety = safetyTokens(limit);
  const available = Math.floor(limit - system - schema - safety - minimumInput);
  const floor = Math.max(1, Math.min(minimumOutput, maxTokens));
  const output = Math.max(floor, Math.min(hardCap, Math.floor(limit * 0.35), available));
  return { limit, system, schema, safety, output, userBudget: Math.max(0, limit - system - schema - safety - output),
    maxTokens: Math.min(maxTokens, output), hardCap: output, impossible: available < floor };
}
/**
 * 测量一组消息、schema 与输出是否在窗口内。
 * @param {object} input 参数
 * @returns {{limit:number,input:number,output:number,safety:number,total:number,withinBudget:boolean}}
 */
function measure({ limit, messages, responseFormat, output }) {
  const input = messageTokens(messages) + schemaTokens(responseFormat), safety = safetyTokens(limit);
  return { limit, input, output, safety, total: input + output + safety, withinBudget: input + output + safety <= limit };
}
module.exports = { messageTokens, schemaTokens, safetyTokens, allocate, measure, contextBudgetError };
