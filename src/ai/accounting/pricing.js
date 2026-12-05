/**
 * pricing.js — LLM Pricing and Cost Estimation Reference.
 *
 * Strict contract from plan COST01:
 * - Must display model, currency, price source and effective date.
 * - Gateway bundles or unknown pricing MUST display as unknown ('未知'),
 *   and NEVER apply direct vendor list prices inappropriately.
 */
'use strict';

const OFFICIAL_DIRECT_HOSTS = Object.freeze({
  openai: new Set(['api.openai.com']),
  deepseek: new Set(['api.deepseek.com', 'open.deepseek.com']),
});

const OFFICIAL_MODEL_PRICING = Object.freeze({
  'gpt-4o-mini': Object.freeze({
    provider: 'openai',
    currency: 'USD',
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.075,
    outputPerMillion: 0.60,
    source: 'official_list',
    effectiveDate: '2024-07-18',
  }),
  'gpt-4o': Object.freeze({
    provider: 'openai',
    currency: 'USD',
    inputPerMillion: 2.50,
    cachedInputPerMillion: 1.25,
    outputPerMillion: 10.00,
    source: 'official_list',
    effectiveDate: '2024-08-06',
  }),
  'o1-mini': Object.freeze({
    provider: 'openai',
    currency: 'USD',
    inputPerMillion: 1.10,
    cachedInputPerMillion: 0.55,
    outputPerMillion: 4.40,
    source: 'official_list',
    effectiveDate: '2024-09-12',
  }),
  'o1': Object.freeze({
    provider: 'openai',
    currency: 'USD',
    inputPerMillion: 15.00,
    cachedInputPerMillion: 7.50,
    outputPerMillion: 60.00,
    source: 'official_list',
    effectiveDate: '2024-12-17',
  }),
  'deepseek-chat': Object.freeze({
    provider: 'deepseek',
    currency: 'CNY',
    inputPerMillion: 2.00,
    cachedInputPerMillion: 0.50,
    outputPerMillion: 8.00,
    source: 'official_list',
    effectiveDate: '2024-12-26',
  }),
  'deepseek-reasoner': Object.freeze({
    provider: 'deepseek',
    currency: 'CNY',
    inputPerMillion: 4.00,
    cachedInputPerMillion: 1.00,
    outputPerMillion: 16.00,
    source: 'official_list',
    effectiveDate: '2025-01-20',
  }),
});

/**
 * 解析端点 baseUrl 的主机名。
 * 缺少协议时按 https 补全；非法或空输入返回空串，不抛错。
 * @param {string} baseUrl 用户配置的接口地址
 * @returns {string} 小写主机名，或空串
 */
function parseEndpointHost(baseUrl) {
  if (!baseUrl || typeof baseUrl !== 'string') return '';
  try {
    let u = baseUrl.trim();
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    const parsed = new URL(u);
    return parsed.hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

/**
 * 判断端点是否是该供应商的官方直连地址。
 * 只有主机名精确命中白名单才返回 true；第三方网关、代理和自定义端点一律 false。
 * @param {string} baseUrl 接口地址
 * @param {string} provider 供应商（openai／deepseek）
 * @returns {boolean}
 */
function isOfficialDirectEndpoint(baseUrl, provider) {
  const host = parseEndpointHost(baseUrl);
  if (!host) return false;
  const allowed = OFFICIAL_DIRECT_HOSTS[provider];
  return allowed ? allowed.has(host) : false;
}

/**
 * 把金额格式化成用户可读的货币文本。
 * 非有限数字返回“未知”；0 返回两位小数；极小金额显示小于 0.0001；其余保留四位。
 * @param {number} amount 金额
 * @param {string} currency 币种（USD／CNY）
 * @returns {string}
 */
function formatCost(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '未知';
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : '';
  if (amount === 0) return `${symbol}0.00`;
  if (amount < 0.0001) return `< ${symbol}0.0001`;
  return `${symbol}${amount.toFixed(4)}`;
}

/**
 * 计算一次调用的费用；只有“模型在官方价目表 + 端点是该供应商官方直连”才给已知价。
 * 未列出的模型、第三方网关或自定义端点返回 unknown，绝不套用官方直连价。
 * reported 与 estimated 的 token 都会先归一到非负；cachedTokens 不超过 promptTokens。
 * @param {object} input 输入
 * @param {string} input.model 模型名
 * @param {string} input.baseUrl 接口地址
 * @param {object} [input.reported] 实际用量
 * @param {object} [input.estimated] 估算用量
 * @param {number} [input.unknownUsageRequests] 用量未知的请求数
 * @returns {object} 含 known／status／reason／displayCost 等字段的结果
 */
function calculateCost({
  model,
  baseUrl,
  reported = {},
  estimated = {},
  unknownUsageRequests = 0,
} = {}) {
  const normalizedModel = String(model || '').trim().toLowerCase();
  const pricing = OFFICIAL_MODEL_PRICING[normalizedModel];

  // 1. Unlisted model
  if (!pricing) {
    return {
      known: false,
      status: 'unknown',
      reason: 'unlisted_model',
      reasonZh: '未列入直连官方基准价目的模型，价格未知',
      reasonEn: 'Model not listed in official reference pricing table',
      currency: null,
      displayCost: '未知',
      displayCostEn: 'Unknown',
      reportedCost: null,
      estimatedCost: null,
      model: model || 'unknown',
      source: 'unknown',
      effectiveDate: null,
      hasUnknownUsage: unknownUsageRequests > 0,
      unknownUsageRequests,
    };
  }

  // 2. Gateway / Proxy / Custom Endpoint (Must NOT apply official direct list prices)
  if (!isOfficialDirectEndpoint(baseUrl, pricing.provider)) {
    return {
      known: false,
      status: 'unknown',
      reason: 'gateway_or_custom_endpoint',
      reasonZh: '非官方直连端点或第三方网关套餐，不能套用官方直连价格',
      reasonEn: 'Gateway, proxy, or custom endpoint; official direct list prices not applicable',
      currency: null,
      displayCost: '未知',
      displayCostEn: 'Unknown',
      reportedCost: null,
      estimatedCost: null,
      model: model || 'unknown',
      source: 'unknown',
      effectiveDate: null,
      hasUnknownUsage: unknownUsageRequests > 0,
      unknownUsageRequests,
    };
  }

  // 3. Official direct endpoint + known model
  const promptTokens = Math.max(0, Number(reported.promptTokens) || 0);
  const cachedTokens = Math.max(0, Math.min(promptTokens, Number(reported.cachedTokens) || 0));
  const regularPrompt = promptTokens - cachedTokens;
  const completionTokens = Math.max(0, Number(reported.completionTokens) || 0);

  const reportedCost = (regularPrompt * (pricing.inputPerMillion / 1e6))
    + (cachedTokens * (pricing.cachedInputPerMillion / 1e6))
    + (completionTokens * (pricing.outputPerMillion / 1e6));

  const estPrompt = Math.max(0, Number(estimated.promptTokens) || 0);
  const estCached = Math.max(0, Math.min(estPrompt, Number(estimated.cachedTokens) || 0));
  const estCompletion = Math.max(0, Number(estimated.completionTokens) || 0);

  const estimatedCost = ((estPrompt - estCached) * (pricing.inputPerMillion / 1e6))
    + (estCached * (pricing.cachedInputPerMillion / 1e6))
    + (estCompletion * (pricing.outputPerMillion / 1e6));

  return {
    known: true,
    status: 'known',
    reason: 'official_direct',
    reasonZh: '官方直连计费',
    reasonEn: 'Official direct list pricing',
    currency: pricing.currency,
    reportedCost,
    estimatedCost,
    displayCost: formatCost(reportedCost, pricing.currency),
    displayCostEn: formatCost(reportedCost, pricing.currency),
    model: normalizedModel,
    source: pricing.source,
    effectiveDate: pricing.effectiveDate,
    hasUnknownUsage: unknownUsageRequests > 0,
    unknownUsageRequests,
  };
}

module.exports = {
  OFFICIAL_MODEL_PRICING,
  OFFICIAL_DIRECT_HOSTS,
  isOfficialDirectEndpoint,
  parseEndpointHost,
  formatCost,
  calculateCost,
};
