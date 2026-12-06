/**
 * flow-ask.js — 通用玩家决策询问网关与发言宣称广播
 *
 * 统一承接人类挂起等待与 AI 校验重试+自愈降级，
 * 广播发言并自动扫描提取事实宣称，提供辅助工具函数。
 */
'use strict';

const { ForceEnded, GamePaused } = require('../../platform/errors/errors');
const decisionHistory = require('../game/decision-history');
const { requestScope } = require('../../platform/request/scope');
const { claimScan, mergeClaims } = require('../resolution/claims');
const { validatePayload, DECISION_TOTAL_MS, PUBLIC_AI_TASKS } = require('./flow-validate');

/**
 * 统一的公开发言出口：发射 speech 事件并扫描合并宣称入账
 * @param {object} game - 对局实例
 * @param {number} seat - 发言者座位号
 * @param {object} v - 校验通过的发言载荷
 * @param {string} context - 发言上下文（day / sheriff / pk / lastwords 等）
 */
function emitSpeech(game, seat, v, context) {
  const text = (v && v.text) || '';
  const data = { text, context };
  if (v && v.degraded) data.degraded = true;
  game.emit('speech', { actor: seat, data });
  const claims = mergeClaims(claimScan(text, game.players.length), v && v.claims, game.players.length);
  for (const c of claims) {
    game.emit('claim', { actor: seat, data: { ...c, day: game.day, verifiedBy: null } });
  }
}

/** 发射 llm_error 遥测事件 */
function emitLLMError(game, seat, data) {
  game.emit('llm_error', { actor: seat, visibleTo: 'god', data });
}

/** 构造本次尝试的请求对象（重试时带上一轮反馈） */
function buildAttemptRequest({ req, note, feedback, history, wasCheap, attemptDeadline, attempt, requestBudget }) {
  const base = note ? { ...req, _retryNote: note, _retryFeedback: feedback } : req;
  return {
    ...base,
    _cheapRetry: wasCheap,
    _decisionSignal: attempt.signal,
    _decisionDeadline: attemptDeadline,
    _requestBudget: requestBudget,
    ...(history ? { _journalPoint: history.point } : {}),
  };
}

/** 执行一次网络提问；返回成功 raw 或错误对象 */
async function executeAttempt(game, seat, request, attempt) {
  /** 实际发起一次模型请求 */
  function askGame() { return game.ask(seat, request); }
  try {
    return { ok: true, raw: await attempt.run(askGame) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 终止类错误直接抛出，其余错误留给重试/降级 */
function throwIfFatal(game, error) {
  if (game.forceEnded) throw new ForceEnded();
  if (game.finished || game.paused || error.fatal || error.code === 'GAME_PAUSED') throw error;
}

/** 处理网络失败：返回错误文案并发射遥测；致命错误直接抛出 */
function handleTransportFailure({ game, seat, req, error, attempt }) {
  throwIfFatal(game, error);
  const message = error.message || '模型请求失败';
  emitLLMError(game, seat, {
    task: req.task, attempt, error: message, transport: true,
    timeout: !!error.timedOut, degraded: false,
  });
  return message;
}

/** 校验一次输出；成功返回 value，失败返回下一轮重试提示 */
function validateAttempt({ game, seat, req, raw, attempt, wasCheap }) {
  const v = validatePayload({ task: req.task, payload: raw, req, game, seat });
  if (v.ok) return { ok: true, value: v.value };
  const feedback = v.code === 'AI_OUTPUT_EVIDENCE_INVALID' && !/\p{Script=Han}/u.test(v.error) ? v.error : '';
  game.logger.warn('ai', `${seat}号 ${req.task} 输出不合法：${JSON.stringify(raw).slice(0, 200)} — ${v.error}`);
  emitLLMError(game, seat, { task: req.task, attempt, error: v.error, degraded: false, cheap: wasCheap });
  return {
    ok: false,
    error: v.error,
    note: `你上一次的输出不合法（${v.error}），请严格按照要求的 JSON 格式重新输出。`,
    feedback,
  };
}

/**
 * 执行一次完整尝试（网络请求 + 校验）
 * @param {object} input { game, seat, req, history, note, feedback, signal, i, wasCheap, attemptDeadline, requestBudget }
 * @returns {Promise<object>} 成功 {ok,value}，失败 {retry,error,note,feedback}
 */
async function runAttempt({ game, seat, req, history, note, feedback, signal, i, wasCheap, attemptDeadline, requestBudget }) {
  const attempt = requestScope({ signal, deadlineAt: attemptDeadline });
  const request = buildAttemptRequest({ req, note, feedback, history, wasCheap, attemptDeadline, attempt, requestBudget });
  let network;
  try {
    network = await executeAttempt(game, seat, request, attempt);
  } finally {
    attempt.close();
  }
  if (!network.ok) {
    return {
      retry: true,
      error: handleTransportFailure({ game, seat, req, error: network.error, attempt: i + 1 }),
      note: '上一请求未能完成。这次只返回一份简短、完整、合法的 JSON，不输出分析过程。',
      feedback: '',
    };
  }
  const v = validateAttempt({ game, seat, req, raw: network.raw, attempt: i + 1, wasCheap });
  if (v.ok) return v;
  return { retry: true, error: v.error, note: v.note, feedback: v.feedback };
}

/** 英文环境下的兜底发言文案覆盖 */
function applyFallbackText(game, value) {
  if (value?.text && game.contentLocale === 'en-US') {
    value.text = 'I cannot provide a verified statement this turn. Please rely on the recorded evidence.';
  }
  return value;
}

/** 广播降级状态给对应可见范围 */
function emitDegradedStatus(game, seat, req) {
  game.emit('ai_status', {
    actor: seat,
    visibleTo: PUBLIC_AI_TASKS.has(req.task) ? 'all' : [seat],
    data: {
      status: 'degraded',
      message: game.contentLocale === 'en-US'
        ? 'The model failed validation or timed out. This turn uses an explicit rule fallback.'
        : '模型响应异常或等待超时，本次已使用规则兜底行动。',
    },
  });
}

/** 广播降级遥测 */
function emitDegradedTelemetry(game, seat, req, { lastError, attempts, networkAttempts, value }) {
  emitLLMError(game, seat, {
    task: req.task,
    attempts,
    networkAttempts,
    error: lastError,
    degraded: true,
    degradedTo: value == null ? 'null' : JSON.stringify(value).slice(0, 120),
  });
}

/** 生成规则兜底结果并广播降级状态 */
function degradeResult({ game, seat, req, fallback, lastError, attempts, networkAttempts }) {
  if (game.forceEnded) throw new ForceEnded();
  if (game.finished) throw new Error('对局已终止');
  game.logger.warn('ai', `${seat}号 ${req.task} 模型响应异常或超时，使用规则兜底行动：${lastError}`);
  const value = applyFallbackText(game, fallback ? fallback() : null);
  emitDegradedStatus(game, seat, req);
  emitDegradedTelemetry(game, seat, req, { lastError, attempts, networkAttempts, value });
  return game.contentLocale === 'en-US' && value ? { ...value, degraded: true } : value;
}

/** 解析本局单次决策总预算 */
function resolveBudgetMs(game, req) {
  const configured = Number(game.decisionTotalMs);
  if (configured > 0) return configured;
  return PUBLIC_AI_TASKS.has(req.task) ? DECISION_TOTAL_MS : 30000;
}

/** 预算耗尽时的兜底错误文案 */
function resolveLastError(lastError) {
  return lastError || '决策时间或请求次数预算已用尽';
}

/** 重试使用完整预算，首次预留降级余量 */
function chooseAttemptDeadline(wasCheap, deadlineAt, reserveMs) {
  return wasCheap ? deadlineAt : deadlineAt - reserveMs;
}

/** 有决策历史时记入历史 */
function acceptIfHistory(history, value) {
  return history ? history.accept(value) : value;
}

/**
 * 执行重试循环
 * @param {object} input { game, seat, req, history, scope, requestBudget, maxRetries, deadlineAt, reserveMs }
 * @returns {Promise<object>} 成功 {ok:true,value}，失败 {ok:false,lastError,attempts}
 */
async function runValidationLoop({ game, seat, req, history, scope, requestBudget, maxRetries, deadlineAt, reserveMs }) {
  let note = '';
  let feedback = '';
  let lastError = '';
  let attempts = 0;
  for (let i = 0; i <= Math.min(maxRetries, 1); i++) {
    if (scope.signal.aborted || requestBudget.remaining <= 0) {
      return { ok: false, lastError: resolveLastError(lastError), attempts };
    }
    const wasCheap = i > 0;
    const attemptDeadline = chooseAttemptDeadline(wasCheap, deadlineAt, reserveMs);
    attempts++;
    const outcome = await runAttempt({
      game, seat, req, history, note, feedback, signal: scope.signal,
      i, wasCheap, attemptDeadline, requestBudget,
    });
    if (outcome.ok) return { ok: true, value: outcome.value, attempts };
    lastError = outcome.error;
    note = outcome.note;
    feedback = outcome.feedback;
  }
  return { ok: false, lastError, attempts };
}

/**
 * 询问玩家行动并校验其合法性（人类挂起等待，AI 校验重试并执行降级）
 * @param {object} game - 对局实例
 * @param {number} seat - 目标座位号
 * @param {object} req - 任务请求描述
 * @param {object} [options={}] - 配置选项
 * @param {Function} [options.fallback] - 降级兜底生成函数
 * @param {number} [options.maxRetries=2] - 最大重试次数
 * @returns {Promise<object>} 校验通过的行动值
 */
async function askValidated(game, seat, req, { fallback, maxRetries = 2 } = {}) {
  const p = game.player(seat);
  if (p.isHuman) return game.ask(seat, req);
  if (game.forceEnded) throw new ForceEnded();
  if (game.paused) throw new GamePaused(game.paused);

  const history = decisionHistory.begin(game, seat, req);
  const replayed = history?.replay();
  if (replayed) return replayed.value;

  const budgetMs = resolveBudgetMs(game, req);
  const deadlineAt = Date.now() + budgetMs;
  const reserveMs = Math.min(10000, budgetMs / 4);
  const scope = requestScope({ signal: game.abortSignal, deadlineAt });
  const requestBudget = { remaining: 3 };
  let loopResult;
  try {
    loopResult = await runValidationLoop({
      game, seat, req, history, scope, requestBudget, maxRetries, deadlineAt, reserveMs,
    });
  } finally {
    scope.close();
  }
  if (loopResult.ok) return acceptIfHistory(history, loopResult.value);
  const result = degradeResult({
    game, seat, req, fallback, lastError: loopResult.lastError,
    attempts: loopResult.attempts, networkAttempts: 3 - requestBudget.remaining,
  });
  return acceptIfHistory(history, result);
}

/** 辅助包装 fallback 函数 */
const fb = (fn) => ({ fallback: fn });

/** 异步等待毫秒数 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从数组中随机选取一项 */
function randomOf(arr, rnd = Math.random) {
  return arr[Math.floor(rnd() * arr.length)];
}

module.exports = {
  emitSpeech,
  askValidated,
  fb,
  sleep,
  randomOf,
};
