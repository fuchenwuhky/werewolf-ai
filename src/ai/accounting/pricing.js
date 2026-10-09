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

function isOfficialDirectEndpoint(baseUrl, provider) {
  const host = parseEndpointHost(baseUrl);
  if (!host) return false;
  const allowed = OFFICIAL_DIRECT_HOSTS[provider];
  return allowed ? allowed.has(host) : false;
}

function formatCost(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '未知';
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : '';
  if (amount === 0) return `${symbol}0.00`;
  if (amount < 0.0001) return `< ${symbol}0.0001`;
  return `${symbol}${amount.toFixed(4)}`;
}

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
