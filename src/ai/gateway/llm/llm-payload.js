/**
 * llm-payload.js — LLM 请求体组装、特性校验与 Token 用量归一化
 *
 * 负责组装端点与 Payload（含思考强度降档、厂商兼容）、
 * 提取特性拒绝信号、执行协议自适应降级、估算未回流 Token 用量与归一化账单信息。
 */
'use strict';

const { parseBusinessError } = require('./llm-error');
const requestWindow = require('../../scheduling/budgets/request-budget');
const { estimateTokens } = require('../../accounting/tokens');

// 思考模型的 reasoning 计入输出上限：截断时预算连续放大，直到此硬上限
const HARD_OUTPUT_CAP = 32768;

/**
 * 组装规范化的 chat/completions HTTP 端点 URL
 * @param {string} baseUrl - 基础 URL
 * @returns {string} 完整的端点 URL
 */
function buildEndpoint(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(u)) u = 'https://' + u;
  if (u.endsWith('/chat/completions')) return u;
  return u + '/chat/completions';
}

/**
 * 网关兼容：Cline 等网关将非流式 completion 放入成功响应的 data 中
 * @param {object} body - 响应体对象
 * @returns {object} 解析出的 completion 主体
 */
function completionBody(body) {
  if (body && body.success === true && !body.error && !Array.isArray(body.choices)
    && body.data && Array.isArray(body.data.choices)) return body.data;
  return body;
}

/** 判断模型名称是否包含 deepseek */
const isDeepSeek = model => /deepseek/i.test(String(model));

/**
 * 思考模型降档计算：DeepSeek minimal 与 low 同档，需转为 low 或 none
 * @param {string} model - 模型名
 * @param {string} effort - 当前思考强度
 * @returns {string} 降档后的思考强度
 */
function lowerEffort(model, effort) {
  if (!isDeepSeek(model)) return 'minimal';
  return ['high', 'medium', 'xhigh', 'max', 'ultra'].includes(effort) ? 'low' : 'none';
}

/**
 * 将思考参数与 max_tokens 字段写入请求体（按端点兼容性适配）
 * @param {object} payload - 请求体对象
 * @param {string} model - 模型名
 * @param {string} effort - 思考强度
 * @param {object} capability - 服务商端点能力配置
 */
function applyEffort(payload, model, effort, capability) {
  if (capability?.effort === 'off') {
    delete payload.reasoning_effort;
    delete payload.thinking;
  } else {
    if (effort) payload.reasoning_effort = effort;
    else delete payload.reasoning_effort;
    if (isDeepSeek(model)) {
      if (effort === 'minimal') payload.reasoning_effort = 'low';
      if (effort === 'none') payload.thinking = { type: 'disabled' };
    }
  }
  if (capability?.maxTokensField === 'max_completion_tokens' && payload.max_tokens != null) {
    payload.max_completion_tokens = payload.max_tokens;
    delete payload.max_tokens;
  }
}

/** 从错误参数名判断被拒特性 */
function featureFromParam(parameter, business, text, { rf, useStream, hasEffort }) {
  if (rf && /^(?:response_format|json_schema|json_object)(?:\.|$)/.test(parameter)) return 'structured';
  if (useStream && /^stream(?:_options)?(?:\.|$)/.test(parameter)) return 'stream';
  if (hasEffort && /^(?:reasoning_effort|thinking)(?:\.|$)/.test(parameter)) return 'effort';
  if (/^max_tokens(?:\.|$)/.test(parameter) && /max_completion_tokens/.test(String(business.message || text).toLowerCase())) return 'max_completion_tokens';
  return null;
}

/** 按 [是否启用, 正则, 特性名] 顺序匹配第一个命中项 */
function matchMessageFeature(message, patterns) {
  for (const [enabled, re, feature] of patterns) {
    if (enabled && re.test(message)) return feature;
  }
  return null;
}

/** 从错误文案判断被拒特性 */
function featureFromMessage(message, business, { rf, useStream, hasEffort }) {
  const patterns = [
    [!!rf, /response_format|json_schema|json_object/, 'structured'],
    [!!useStream, /stream_options|\bstream\b|streaming/, 'stream'],
    [!!hasEffort, /reasoning_effort|unrecognized parameter: reasoning_effort|extra inputs are not permitted: reasoning_effort|unsupported parameter: reasoning_effort|\bthinking\b/, 'effort'],
    [true, /max_tokens is not supported.*max_completion_tokens|unsupported parameter: max_tokens|use max_completion_tokens/, 'max_completion_tokens'],
  ];
  const matched = matchMessageFeature(message, patterns);
  if (matched) return matched;
  return business.code === '1214' && !business.message && !useStream && rf ? 'structured' : null;
}

/**
 * 检查错误响应中是否包含特定高级特性的拒绝信号（拒绝则触发协议自适应降级）
 * @param {string} text - 响应文本
 * @param {boolean} useStream - 本次请求是否尝试了流式
 * @param {object|null} rf - 结构化 response_format
 * @param {boolean} [hasEffort=false] - 是否携带了思考参数
 * @returns {string|null} 被拒特性标识 ('structured' | 'stream' | 'effort' | 'max_completion_tokens' | null)
 */
function rejectedFeature(text, useStream, rf, hasEffort = false) {
  const business = parseBusinessError(text);
  let parameter = '';
  try {
    parameter = String(JSON.parse(text)?.error?.param || '').toLowerCase();
  } catch (_) { /* Plain-text gateways. */ }
  const flags = { rf, useStream, hasEffort };
  if (parameter) return featureFromParam(parameter, business, text, flags);
  return featureFromMessage(String(business.message || text).toLowerCase(), business, flags);
}

/** 抛出协议降级重试错误（统一扣减尝试次数并置 fallbackNext） */
function throwProtocolDowngrade({ state, logger, label, status, meta, logText, errorText }) {
  state.attempts--;
  state.fallbackNext = true;
  if (logger) logger.warn('llm', logText, { task: meta.task, seat: meta.seat });
  const derr = new Error(errorText);
  derr.code = 'LLM_PROTOCOL_FALLBACK';
  derr.retryable = true;
  derr.noBackoff = true;
  throw derr;
}

/** 流式被拒 → 降为无 stream_options 或非流式 */
function downgradeStream(rejection, opts) {
  const { capability, capabilities, sentStreamMode, useStream, state, logger, label, meta, status } = opts;
  if (rejection !== 'stream' || !useStream || state.streamDown >= 2) return;
  state.streamDown++;
  const next = capabilities.downgrade(capability, 'stream', sentStreamMode);
  throwProtocolDowngrade({
    state, logger, label, status, meta,
    logText: `${label} 流式请求被拒（HTTP ${status}）→ 降级为${next === 'off' ? '非流式' : '不带 stream_options 的流式'}并重试`,
    errorText: `流式不可用，降级重试（HTTP ${status}）`,
  });
}

/** 结构化输出被拒 → 降为 json_object 或纯提示词 */
function downgradeStructured(rejection, opts) {
  const { capability, capabilities, sentStructuredMode, rf, structForced, state, logger, label, meta, status } = opts;
  if (rejection !== 'structured' || !rf || structForced || state.structDown >= 2) return;
  state.structDown++;
  const next = capabilities.downgrade(capability, 'structured', sentStructuredMode);
  throwProtocolDowngrade({
    state, logger, label, status, meta,
    logText: `${label} 结构化输出被拒（HTTP ${status}）→ 此模型降级为 ${next === 'off' ? '纯提示词模式' : 'json_object'}并重试`,
    errorText: `结构化输出级别不可用，降级重试（HTTP ${status}）`,
  });
}

/** 思考参数被拒 → 关闭思考参数 */
function downgradeEffort(rejection, opts) {
  const { capability, capabilities, state, logger, label, meta, status } = opts;
  if (rejection !== 'effort' || capability.effort === 'off' || state.effortDown >= 2) return;
  state.effortDown++;
  const next = capabilities.downgrade(capability, 'effort', 'supported');
  throwProtocolDowngrade({
    state, logger, label, status, meta,
    logText: `${label} 思考参数被拒（HTTP ${status}）→ 降级为关闭思考参数（${next}）并重试`,
    errorText: `思考参数不可用，降级重试（HTTP ${status}）`,
  });
}

/** max_tokens 被拒 → 切换为 max_completion_tokens */
function downgradeMaxTokens(rejection, opts) {
  const { capability, state, logger, label, meta, status } = opts;
  if (rejection !== 'max_completion_tokens' || capability.maxTokensField === 'max_completion_tokens' || state.maxTokensDown >= 2) return;
  state.maxTokensDown++;
  capability.maxTokensField = 'max_completion_tokens';
  throwProtocolDowngrade({
    state, logger, label, status, meta,
    logText: `${label} max_tokens 参数被拒（HTTP ${status}）→ 切换为 max_completion_tokens 并重试`,
    errorText: `max_tokens 不可用，切换为 max_completion_tokens 并重试（HTTP ${status}）`,
  });
}

/**
 * 处理高级特性被拒后的自适应降级与重试异常抛出
 * @param {string|null} rejection - 被拒特性标识
 * @param {object} opts - 降级参数上下文
 */
function handleProtocolDowngrade(rejection, opts) {
  downgradeStream(rejection, opts);
  downgradeStructured(rejection, opts);
  downgradeEffort(rejection, opts);
  downgradeMaxTokens(rejection, opts);
}

/** 单个 token 字段归一化：合法数字用服务商值，否则用兜底值与来源 */
function normalizeTokenField(value, fallbackValue, fallbackSource) {
  const reported = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  return {
    value: reported ? value : fallbackValue || 0,
    source: reported ? 'provider' : fallbackSource || 'unknown',
  };
}

/** 思考 token 数；非法或缺失返回 null */
function normalizeReasoningTokens(usage) {
  const r = usage.completion_tokens_details?.reasoning_tokens;
  return typeof r === 'number' && Number.isSafeInteger(r) && r >= 0 ? r : null;
}

/**
 * 归一化服务端回流的 Token 用量数据
 * @param {object|null} u - 原始 usage
 * @param {object|null} [fallback=null] - 估算兜底用量
 * @param {boolean} [incomplete=false] - 是否因异常截断未完整计费
 * @returns {object} 标准化用量对象
 */
function normalizeUsage(u, fallback = null, incomplete = false) {
  const usage = u || {};
  const raw = {
    promptTokens: usage.prompt_tokens,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens,
    completionTokens: usage.completion_tokens,
  };
  const out = { sources: {}, estimated: false, incomplete };
  for (const field of Object.keys(raw)) {
    const normalized = normalizeTokenField(raw[field], fallback?.[field], fallback?.sources[field]);
    out[field] = normalized.value;
    out.sources[field] = normalized.source;
    if (normalized.source === 'estimated') out.estimated = true;
  }
  const reasoningTokens = normalizeReasoningTokens(usage);
  if (reasoningTokens !== null) out.reasoningTokens = reasoningTokens;
  return out;
}

/**
 * 本地估算未提供精确 usage 时的 Token 用量
 * @param {Array<object>} messages - 请求消息列表
 * @param {string} content - 正文输出
 * @param {string} reasoning - 思考输出
 * @param {object|null} responseFormat - 结构化格式定义
 * @returns {object} 估算用量对象
 */
function estimateUsage(messages, content, reasoning, responseFormat) {
  return {
    promptTokens: requestWindow.messageTokens(messages) + requestWindow.schemaTokens(responseFormat),
    cachedTokens: 0,
    completionTokens: estimateTokens(content) + estimateTokens(reasoning),
    sources: { promptTokens: 'estimated', cachedTokens: 'unknown', completionTokens: 'estimated' },
    estimated: true,
  };
}

/**
 * 收敛思考内容（去除冗余空白并限制最大长度）
 * @param {string|null} raw - 原始思考文本
 * @returns {string|null} 收敛后的思考文本
 */
function finalizeReasoning(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 6000) : null;
}

module.exports = {
  HARD_OUTPUT_CAP,
  buildEndpoint,
  completionBody,
  isDeepSeek,
  lowerEffort,
  applyEffort,
  rejectedFeature,
  handleProtocolDowngrade,
  normalizeUsage,
  estimateUsage,
  finalizeReasoning,
};
