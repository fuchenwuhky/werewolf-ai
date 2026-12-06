/**
 * device-ledger-state.js — 设备级请求使用账本状态结构定义、有效性校验与用量归集
 *
 * 负责定义账本的数据 Schema、初始状态构造、恢复完整性校验、
 * 以及跨模型/任务类别的 Token 统计累加算法。
 */
'use strict';

const RECENT_LIMIT = 200;
const PENDING_LIMIT = 256;

const CATEGORIES = Object.freeze({
  decision: Object.freeze({ inMatch: true, labelEn: 'In-match decisions', labelZh: '局中决策' }),
  reflection: Object.freeze({ inMatch: true, labelEn: 'Reflections', labelZh: '反思总结' }),
  lesson: Object.freeze({ inMatch: true, labelEn: 'Lessons', labelZh: '经验沉淀' }),
  coach: Object.freeze({ inMatch: true, labelEn: 'Match reviews', labelZh: '对局复盘' }),
  test: Object.freeze({ inMatch: false, labelEn: 'Connection tests', labelZh: '连接测试' }),
  probe: Object.freeze({ inMatch: false, labelEn: 'Concurrency probes', labelZh: '并发探测' }),
  translation: Object.freeze({ inMatch: false, labelEn: 'Translations', labelZh: '展示翻译' }),
  tts: Object.freeze({ inMatch: false, labelEn: 'Text-to-speech', labelZh: '语音合成' }),
});

const COUNTERS = [
  'revision', 'totalRequests', 'sentRequests', 'succeeded', 'failed',
  'cancelled', 'notSent', 'uncertain', 'unknownUsageRequests',
];

const TOKEN_FIELDS = ['promptTokens', 'cachedTokens', 'completionTokens'];

/** 检验是否为非负整数 */
const isCount = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 生成全零 Token 容器 */
const emptyTokens = () => ({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 });

/**
 * 构建账本错误异常
 * @param {string} code - 错误代码
 * @returns {Error}
 */
function failure(code = 'DEVICE_LEDGER_UNAVAILABLE') {
  return Object.assign(new Error(code === 'LLM_TASK_CALL_LIMIT'
    ? 'The task request allowance is exhausted. No additional model request was sent.'
    : 'The device request ledger is unavailable. No additional model request was sent.'),
  { code, kind: 'storage', local: true, fatal: code !== 'LLM_TASK_CALL_LIMIT', retryable: false });
}

/**
 * 初始化单个任务类别的空统计桶
 * @param {string} cat - 任务类别键
 * @returns {object}
 */
function emptyCategoryStats(cat) {
  return {
    requests: 0, sentRequests: 0, succeeded: 0, failed: 0, cancelled: 0,
    notSent: 0, uncertain: 0, unknownUsageRequests: 0,
    reported: emptyTokens(), estimated: emptyTokens(),
    inMatch: CATEGORIES[cat]?.inMatch ?? false,
  };
}

/**
 * 初始化单个模型的空统计桶
 * @returns {object}
 */
function emptyModelStats() {
  return {
    requests: 0, sentRequests: 0, succeeded: 0, failed: 0, cancelled: 0,
    notSent: 0, uncertain: 0, unknownUsageRequests: 0,
    reported: emptyTokens(), estimated: emptyTokens(),
  };
}

/**
 * 构造账本初始状态对象
 * @returns {object}
 */
function initial() {
  const state = {
    version: 1,
    revision: 0,
    totalRequests: 0,
    sentRequests: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    notSent: 0,
    uncertain: 0,
    unknownUsageRequests: 0,
    reported: emptyTokens(),
    estimated: emptyTokens(),
    byCategory: {},
    byModel: {},
    pending: [],
    recent: [],
    storageStatus: 'memory',
  };
  for (const cat of Object.keys(CATEGORIES)) {
    state.byCategory[cat] = emptyCategoryStats(cat);
  }
  return state;
}

/**
 * 验证 Token 结构有效性
 * @param {any} obj
 * @returns {boolean}
 */
function validTokens(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const k of TOKEN_FIELDS) {
    if (!isCount(obj[k])) return false;
  }
  return true;
}

/**
 * 校验计数器和 Token 桶的字段类型
 * @param {object} state 账本状态
 * @returns {boolean}
 */
function validCounts(state) {
  for (const k of COUNTERS) {
    if (!isCount(state[k])) return false;
  }
  return validTokens(state.reported) && validTokens(state.estimated);
}

/**
 * 校验 total／sent／结果计数的数值自洽
 * @param {object} state 账本状态
 * @returns {boolean}
 */
function validTotals(state) {
  const expectedTotal = state.succeeded + state.failed + state.cancelled + state.notSent + state.uncertain + state.pending.length;
  if (state.totalRequests !== expectedTotal) return false;
  if (state.sentRequests > state.totalRequests) return false;
  if (state.succeeded + state.failed + state.cancelled > state.sentRequests) return false;
  if (state.unknownUsageRequests > state.totalRequests) return false;
  return true;
}

/**
 * 校验整个账本状态的数值自洽性
 * @param {any} state
 * @returns {boolean}
 */
function valid(state) {
  if (!state || typeof state !== 'object' || state.version !== 1) return false;
  if (!validCounts(state)) return false;
  if (!['memory', 'ready', 'pending'].includes(state.storageStatus)) return false;
  if (!Array.isArray(state.pending) || state.pending.length > PENDING_LIMIT) return false;
  if (!Array.isArray(state.recent) || state.recent.length > RECENT_LIMIT) return false;
  return validTotals(state);
}

/**
 * 把一个 Token 字段累加进全局/分类/模型桶
 * @param {object} ctx - { state, catBucket, modBucket, usageValues }
 * @param {object} usage - 原始用量
 * @param {string} field - Token 字段名
 * @returns {string|null} 'reported'／'estimated'；字段无效或为 0 时返回 null
 */
function addTokenField(ctx, usage, field) {
  const val = Number(usage[field]);
  if (!isCount(val) || val <= 0) return null;
  ctx.usageValues[field] = val;
  const source = usage.sources?.[field] || (usage.estimated ? 'estimated' : 'provider');
  const bucket = source === 'provider' ? 'reported' : 'estimated';
  ctx.state[bucket][field] += val;
  ctx.catBucket[bucket][field] += val;
  ctx.modBucket[bucket][field] += val;
  return bucket;
}

/**
 * 根据字段来源和 incomplete 标记决定 usageSource
 * @param {object} usage - 原始用量
 * @param {boolean} hasReported - 是否有上报字段
 * @param {boolean} hasEstimated - 是否有估算字段
 * @returns {string} none／unknown／partial／estimated／provider
 */
function resolveUsageSource(usage, hasReported, hasEstimated) {
  if (usage.incomplete) return 'partial';
  if (hasEstimated && !hasReported) return 'estimated';
  if (hasReported && hasEstimated) return 'partial';
  return 'provider';
}

/**
 * 累加并在全局/分类/模型桶中记录 Token 用量
 * @param {object} state - 全局状态
 * @param {object} catBucket - 分类桶
 * @param {object} modBucket - 模型桶
 * @param {object|null} usage - 原始用量数据
 * @returns {{usageValues: object, usageSource: string}}
 */
function accumulateTokens(state, catBucket, modBucket, usage) {
  const usageValues = emptyTokens();
  if (!usage) {
    state.unknownUsageRequests++;
    catBucket.unknownUsageRequests++;
    modBucket.unknownUsageRequests++;
    return { usageValues, usageSource: 'unknown' };
  }

  let hasReported = false;
  let hasEstimated = false;
  const ctx = { state, catBucket, modBucket, usageValues };
  for (const field of TOKEN_FIELDS) {
    const bucket = addTokenField(ctx, usage, field);
    if (bucket === 'reported') hasReported = true;
    else if (bucket === 'estimated') hasEstimated = true;
  }

  if (usage.incomplete) {
    state.unknownUsageRequests++;
    catBucket.unknownUsageRequests++;
    modBucket.unknownUsageRequests++;
  }
  return { usageValues, usageSource: resolveUsageSource(usage, hasReported, hasEstimated) };
}

/**
 * 把未决 pending 行转成 unknown 结算记录
 * @param {object} row - pending 行
 * @returns {object} 结算记录
 */
function pendingToRecord(row) {
  const cat = row.category || 'decision';
  const mod = row.model || 'unknown';
  const endedAt = Math.max(Date.now(), row.at || Date.now());
  return {
    id: row.id,
    category: cat,
    inMatch: row.inMatch ?? (CATEGORIES[cat]?.inMatch ?? false),
    gameId: row.gameId || null,
    model: mod,
    at: row.at,
    endedAt,
    status: 'unknown',
    sent: null,
    usageSource: 'unknown',
    usage: emptyTokens(),
    httpStatus: null,
    errorCode: 'PROCESS_TERMINATED',
  };
}

/**
 * 把 unknown 记录计入全局与分类/模型桶
 * @param {object} state - 账本状态
 * @param {object} record - 结算记录
 * @returns {void}
 */
function applyUncertainRecord(state, record) {
  state.recent.push(record);
  state.uncertain++;
  state.unknownUsageRequests++;
  if (state.byCategory[record.category]) {
    state.byCategory[record.category].uncertain++;
    state.byCategory[record.category].unknownUsageRequests++;
  }
  if (state.byModel[record.model]) {
    state.byModel[record.model].uncertain++;
    state.byModel[record.model].unknownUsageRequests++;
  }
}

/**
 * 启动时恢复未决的挂起请求
 * @param {object} state - 账本状态
 * @returns {void}
 */
function recoverPendingRequests(state) {
  for (const row of state.pending) {
    applyUncertainRecord(state, pendingToRecord(row));
  }
  state.pending = [];
  state.recent = state.recent.slice(-RECENT_LIMIT);
  state.revision++;
}

/**
 * 格式化已结算的调用流水记录
 * @param {object} meta - 请求元数据
 * @param {object} outcome - 结算结果
 * @param {string} outcome.status - 最终状态
 * @param {boolean|null} outcome.sent - 是否发送
 * @param {string} outcome.usageSource - 用量来源
 * @param {object} outcome.usage - Token 详细用量
 * @param {number|null} outcome.httpStatus - HTTP 状态码
 * @param {string|null} outcome.errorCode - 错误码
 * @param {number} [outcome.endedAt] - 结束时间戳
 * @returns {object} 流水记录
 */
function createSettledRecord(meta, { status, sent, usageSource, usage, httpStatus, errorCode, endedAt = Date.now() } = {}) {
  return {
    id: meta.id,
    category: meta.category,
    inMatch: meta.inMatch,
    gameId: meta.gameId,
    model: meta.model,
    at: meta.at,
    endedAt: Math.max(endedAt, meta.at),
    status,
    sent,
    usageSource,
    usage,
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
    errorCode: typeof errorCode === 'string' && /^[A-Z_0-9]{1,48}$/.test(errorCode) ? errorCode : null,
  };
}

/**
 * 将流水记录安全推入 recent 队列并控制上限
 * @param {object} state - 账本状态
 * @param {object} record - 流水记录
 */
function recordSettlementHistory(state, record) {
  state.recent.push(record);
  if (state.recent.length > RECENT_LIMIT) {
    state.recent = state.recent.slice(-RECENT_LIMIT);
  }
}

module.exports = {
  CATEGORIES,
  COUNTERS,
  TOKEN_FIELDS,
  RECENT_LIMIT,
  PENDING_LIMIT,
  isCount,
  emptyTokens,
  failure,
  emptyCategoryStats,
  emptyModelStats,
  initial,
  validTokens,
  valid,
  accumulateTokens,
  recoverPendingRequests,
  createSettledRecord,
  recordSettlementHistory,
};
