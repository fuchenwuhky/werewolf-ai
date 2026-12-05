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
  /** Promise 执行器：超时/成功/失败只结算一次 */
  function executor(resolve) {
    let settled = false;
    /** 超时结算为失败结果 */
    function onTimeout() {
      if (settled) return;
      settled = true;
      resolve({ ok: false, error: new Error(`Shadow execution timed out after ${timeoutMs}ms`) });
    }
    /** 成功结算为 value */
    function onFulfilled(res) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: true, value: res });
    }
    /** 失败结算为 error */
    function onRejected(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err });
    }
    const timer = setTimeout(onTimeout, timeoutMs);
    Promise.resolve().then(fn).then(onFulfilled, onRejected);
  }
  return new Promise(executor);
}

/**
 * 归一化影子执行结果
 * @param {{ok:boolean,value?:object,error?:Error}} runResult 执行结果
 * @param {Array<number>} candidates 合法候选
 * @param {boolean} allowNone 是否允许放弃
 * @returns {{ok:boolean,shadowTarget:number|null,shadowTokens:number,isLegal:boolean,errorMsg:string|null}}
 */
function normalizeShadowOutcome(runResult, candidates, allowNone) {
  if (!runResult.ok || !runResult.value) {
    return {
      ok: runResult.ok,
      shadowTarget: null,
      shadowTokens: 0,
      isLegal: false,
      errorMsg: runResult.error ? runResult.error.message : 'Unknown execution failure',
    };
  }
  const shadowTarget = runResult.value.target !== undefined ? runResult.value.target : null;
  const shadowTokens = runResult.value.tokens || 0;
  return {
    ok: true,
    shadowTarget,
    shadowTokens,
    isLegal: validateCandidateLegal(shadowTarget, candidates, allowNone),
    errorMsg: null,
  };
}

/**
 * 构造影子比对记录
 * @param {object} session 影子会话
 * @param {object} input 记录输入
 * @returns {object}
 */
function buildShadowRecord(session, { task, candidates, allowNone, contentLocale, liveDecision, outcome, elapsedMs }) {
  const liveTarget = liveDecision ? liveDecision.target : null;
  const liveTokens = liveDecision ? (liveDecision.tokens || 0) : 0;
  const liveLatency = liveDecision ? (liveDecision.latencyMs || 0) : 0;
  return {
    seq: session.records.length + 1,
    task,
    candidates: candidates.slice(),
    allowNone,
    contentLocale,
    liveTarget,
    shadowTarget: outcome.shadowTarget,
    isLegal: outcome.isLegal,
    matchesLive: outcome.ok && outcome.shadowTarget === liveTarget,
    error: outcome.errorMsg,
    liveLatencyMs: liveLatency,
    shadowLatencyMs: elapsedMs,
    liveTokens,
    shadowTokens: outcome.shadowTokens,
    timestamp: Date.now(),
  };
}

/**
 * 执行单次影子决策比对
 * 影子调用的结果只作为遥测数据录入会话，绝不替换真实的 liveDecision。
 *
 * @param {object} session - 影子会话
 * @param {object} liveDecision - 主对局已产生并被引擎认可的真实决策
 * @param {Function} shadowFn - 影子执行函数，返回 Promise<{ target: number, tokens?: number }>
 * @param {object} context - 决策任务上下文
 * @returns {Promise<object>} 比对记录项
 */
async function evaluateShadowDecision(session, liveDecision, shadowFn, context) {
  if (!session || !session.enabled || typeof shadowFn !== 'function') return null;

  const { task, candidates = [], allowNone = false, contentLocale = 'zh-CN' } = context || {};
  const startTime = Date.now();
  const runResult = await _safeRunWithTimeout(shadowFn, session.timeoutMs);
  const outcome = normalizeShadowOutcome(runResult, candidates, allowNone);
  const record = buildShadowRecord(session, {
    task, candidates, allowNone, contentLocale, liveDecision, outcome,
    elapsedMs: Date.now() - startTime,
  });
  session.records.push(record);
  return record;
}

/** 空会话的指标（合法率/一致率按 1.0 处理） */
function emptyShadowMetrics() {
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

/** 把一条记录累加到 totals */
function addShadowRecord(totals, r) {
  if (r.isLegal) totals.legalCount++;
  if (r.matchesLive) totals.matchCount++;
  if (r.error) totals.errCount++;
  totals.totalLiveLat += r.liveLatencyMs || 0;
  totals.totalShadowLat += r.shadowLatencyMs || 0;
  totals.sumLiveTokens += r.liveTokens || 0;
  totals.sumShadowTokens += r.shadowTokens || 0;
}

/** 从累计值生成对外指标 */
function metricsFromTotals(t, total) {
  return {
    totalDecisions: total,
    legalDecisions: t.legalCount,
    legalityRate: Math.round((t.legalCount / total) * 1000) / 1000,
    choiceParityRate: Math.round((t.matchCount / total) * 1000) / 1000,
    errorCount: t.errCount,
    avgLiveLatencyMs: Math.round(t.totalLiveLat / total),
    avgShadowLatencyMs: Math.round(t.totalShadowLat / total),
    totalLiveTokens: t.sumLiveTokens,
    totalShadowTokens: t.sumShadowTokens,
  };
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
  if (total === 0) return emptyShadowMetrics();
  const totals = { legalCount: 0, matchCount: 0, errCount: 0, totalLiveLat: 0, totalShadowLat: 0, sumLiveTokens: 0, sumShadowTokens: 0 };
  for (const r of records) addShadowRecord(totals, r);
  return metricsFromTotals(totals, total);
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
