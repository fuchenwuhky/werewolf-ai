/** Estimated whole-request window, including schema, output and explicit safety margin. */
'use strict';
const { estimateTokens } = require('../../accounting/tokens');

function messageTokens(messages) {
  return 16 + messages.reduce((sum, message) => sum + 8 + estimateTokens(
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content || ''),
  ), 0);
}
function schemaTokens(format) { return format ? estimateTokens(JSON.stringify(format)) : 0; }
function safetyTokens(limit) { return Math.max(128, Math.ceil(limit * 0.08)); }
function contextBudgetError() {
  return Object.assign(new Error('The configured context window cannot hold the required input and reserved output'),
    { code: 'LLM_CONTEXT_BUDGET', retryable: false, local: true });
}
function allocate({ limit, systemMessage, responseFormat, minimumInput, maxTokens, hardCap, minimumOutput = 128 }) {
  const system = messageTokens([systemMessage, { role: 'user', content: '' }]);
  const schema = schemaTokens(responseFormat), safety = safetyTokens(limit);
  const available = Math.floor(limit - system - schema - safety - minimumInput);
  const floor = Math.max(1, Math.min(minimumOutput, maxTokens));
  const output = Math.max(floor, Math.min(hardCap, Math.floor(limit * 0.35), available));
  return { limit, system, schema, safety, output, userBudget: Math.max(0, limit - system - schema - safety - output),
    maxTokens: Math.min(maxTokens, output), hardCap: output, impossible: available < floor };
}
function measure({ limit, messages, responseFormat, output }) {
  const input = messageTokens(messages) + schemaTokens(responseFormat), safety = safetyTokens(limit);
  return { limit, input, output, safety, total: input + output + safety, withinBudget: input + output + safety <= limit };
}
module.exports = { messageTokens, schemaTokens, safetyTokens, allocate, measure, contextBudgetError };
