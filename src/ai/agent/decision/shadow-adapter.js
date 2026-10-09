/**
 * shadow-adapter.js — 影子实验适配器 (EXP01 / Jev Shadow Evaluation)
 *
 * 职责：
 * 在真实对局推进时，根据可选配置以“影子模式”（Shadow Mode）异步并行评估实验模型或算法输出。
 * 遵循严格隔离铁律：
 * 1. 影子执行结果绝不直接突变或影响线上游戏引擎状态；
 * 2. 影子服务失败、超时或崩溃时，安全熔断并记录遥测，主对局流程不受任何阻塞；
 * 3. 在相同授权快照下，系统化比对合法率、决策一致性、时序延迟、Token 用量与中英双语表现；
 * 4. 引擎始终作为行动合法性与胜负裁决的唯一权威。
 *
 * 遵循单一职责设计：
 * - createShadowSession: 初始化影子会话追踪器
 * - evaluateShadowDecision: 执行单次影子比对并记录指标
 * - computeShadowMetrics: 聚合会话内的比对统计（合法率、一致率、耗时差）
 * - formatShadowReport: 导出可审计的实验对比报表
 */
'use strict';

const { validateCandidateLegal } = require('./candidate-selector');

/**
 * 创建影子实验评估会话
 *
 * @param {object} [opts={}]
 * @param {string} [opts.sessionId] - 会话标识
 * @param {string} [opts.modelTag='shadow_evaluator'] - 影子模型标签
 * @param {number} [opts.timeoutMs=5000] - 影子调用单次超时时间 (毫秒)
 * @param {boolean} [opts.enabled=true] - 是否启用
 * @returns {object} 影子会话对象
 */
function createShadowSession(opts = {}) {
  return {
    sessionId: opts.sessionId || `shadow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    modelTag: opts.modelTag || 'shadow_evaluator',
    timeoutMs: Math.max(10, opts.timeoutMs !== undefined ? opts.timeoutMs : 5000),
    enabled: opts.enabled !== undefined ? !!opts.enabled : true,
    records: [],
    createdAt: Date.now(),
  };
}

/**
 * 带有超时控制的安全执行包装器 (不使用 Promise.race，严格遵守调度器并发约束)
 *
 * @param {Function} fn - 目标异步函数
 * @param {number} timeoutMs - 超时毫秒
 * @returns {Promise<any>}
 */
async function _safeRunWithTimeout(fn, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: new Error(`Shadow execution timed out after ${timeoutMs}ms`) });
    }, timeoutMs);

    Promise.resolve()
      .then(() => fn())
      .then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: true, value: res });
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: err });
        },
      );
  });
}

/**
 * 执行单次影子决策比对
 * 影子调用的结果只作为遥测数据录入会话，绝不替换真实的 liveDecision。
 *
 * @param {object} session - 影子会话
 * @param {object} liveDecision - 主对局已产生并被引擎认可的真实决策
 * @param {number} liveDecision.target - 主对局选定目标
 * @param {number} [liveDecision.latencyMs=0] - 主对局决策耗时
 * @param {number} [liveDecision.tokens=0] - 主对局 Token 用量
 * @param {Function} shadowFn - 影子执行函数，返回 Promise<{ target: number, tokens?: number }>
 * @param {object} context - 决策任务上下文
 * @param {string} context.task - 动作任务名
 * @param {Array<number>} context.candidates - 合法候选列表
 * @param {boolean} [context.allowNone=false] - 是否允许放弃操作
 * @param {string} [context.contentLocale='zh-CN'] - 语言
 * @returns {Promise<object>} 比对记录项
 */
async function evaluateShadowDecision(session, liveDecision, shadowFn, context) {
  if (!session || !session.enabled || typeof shadowFn !== 'function') {
    return null;
  }

  const { task, candidates = [], allowNone = false, contentLocale = 'zh-CN' } = context || {};
  const startTime = Date.now();

  const runResult = await _safeRunWithTimeout(shadowFn, session.timeoutMs);
  const elapsedMs = Date.now() - startTime;

  let shadowTarget = null;
  let shadowTokens = 0;
  let errorMsg = null;
  let isLegal = false;

  if (runResult.ok && runResult.value) {
    shadowTarget = runResult.value.target !== undefined ? runResult.value.target : null;
    shadowTokens = runResult.value.tokens || 0;
    isLegal = validateCandidateLegal(shadowTarget, candidates, allowNone);
  } else {
    errorMsg = runResult.error ? runResult.error.message : 'Unknown execution failure';
  }

  const liveTarget = liveDecision ? liveDecision.target : null;
  const liveTokens = liveDecision ? (liveDecision.tokens || 0) : 0;
  const liveLatency = liveDecision ? (liveDecision.latencyMs || 0) : 0;
  const matchesLive = runResult.ok && shadowTarget === liveTarget;

  const record = {
    seq: session.records.length + 1,
    task,
    candidates: candidates.slice(),
    allowNone,
    contentLocale,
    liveTarget,
    shadowTarget,
    isLegal,
    matchesLive,
    error: errorMsg,
    liveLatencyMs: liveLatency,
    shadowLatencyMs: elapsedMs,
    liveTokens,
    shadowTokens,
    timestamp: Date.now(),
  };

  session.records.push(record);
  return record;
}

/**
 * 聚合计算影子会话的比对统计指标
 *
 * @param {object} session - 影子会话
 * @returns {object} 聚合指标
 */
function computeShadowMetrics(session) {
  const records = (session && session.records) || [];
  const total = records.length;
  if (total === 0) {
    return {
      totalDecisions: 0,
      legalDecisions: 0,
      legalityRate: 1.0,
      choiceParityRate: 1.0,
      errorCount: 0,
      avgLiveLatencyMs: 0,
      avgShadowLatencyMs: 0,
      totalLiveTokens: 0,
      totalShadowTokens: 0,
    };
  }

  let legalCount = 0;
  let matchCount = 0;
  let errCount = 0;
  let totalLiveLat = 0;
  let totalShadowLat = 0;
  let sumLiveTokens = 0;
  let sumShadowTokens = 0;

  for (const r of records) {
    if (r.isLegal) legalCount++;
    if (r.matchesLive) matchCount++;
    if (r.error) errCount++;
    totalLiveLat += r.liveLatencyMs || 0;
    totalShadowLat += r.shadowLatencyMs || 0;
    sumLiveTokens += r.liveTokens || 0;
    sumShadowTokens += r.shadowTokens || 0;
  }

  return {
    totalDecisions: total,
    legalDecisions: legalCount,
    legalityRate: Math.round((legalCount / total) * 1000) / 1000,
    choiceParityRate: Math.round((matchCount / total) * 1000) / 1000,
    errorCount: errCount,
    avgLiveLatencyMs: Math.round(totalLiveLat / total),
    avgShadowLatencyMs: Math.round(totalShadowLat / total),
    totalLiveTokens: sumLiveTokens,
    totalShadowTokens: sumShadowTokens,
  };
}

/**
 * 格式化影子实验报表
 *
 * @param {object} session - 影子会话
 * @returns {object} 报表对象
 */
function formatShadowReport(session) {
  const metrics = computeShadowMetrics(session);
  return {
    sessionId: session.sessionId,
    modelTag: session.modelTag,
    metrics,
    recordsSummary: (session.records || []).slice(-10),
  };
}

module.exports = {
  createShadowSession,
  evaluateShadowDecision,
  computeShadowMetrics,
  formatShadowReport,
};
