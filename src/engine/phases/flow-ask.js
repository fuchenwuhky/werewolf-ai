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
  if (p.isHuman) {
    return game.ask(seat, req);
  }
  if (game.forceEnded) throw new ForceEnded();
  if (game.paused) throw new GamePaused(game.paused);

  const history = decisionHistory.begin(game, seat, req);
  const replayed = history?.replay();
  if (replayed) return replayed.value;

  let note = '';
  let feedback = '';
  let lastError = '';
  const budgetMs = Number(game.decisionTotalMs) > 0
    ? Number(game.decisionTotalMs)
    : (PUBLIC_AI_TASKS.has(req.task) ? DECISION_TOTAL_MS : 30000);
  const deadlineAt = Date.now() + budgetMs;
  const reserveMs = Math.min(10000, budgetMs / 4);
  const scope = requestScope({ signal: game.abortSignal, deadlineAt });
  const requestBudget = { remaining: 3 };
  let validationAttempts = 0;
  let wasCheap = false;

  try {
    for (let i = 0; i <= Math.min(maxRetries, 1); i++) {
      if (scope.signal.aborted || requestBudget.remaining <= 0) {
        lastError = lastError || '决策时间或请求次数预算已用尽';
        break;
      }
      wasCheap = i > 0;
      const base = note ? { ...req, _retryNote: note, _retryFeedback: feedback } : req;
      const attemptDeadline = wasCheap ? deadlineAt : deadlineAt - reserveMs;
      const attempt = requestScope({ signal: scope.signal, deadlineAt: attemptDeadline });
      const request = {
        ...base,
        _cheapRetry: wasCheap,
        _decisionSignal: attempt.signal,
        _decisionDeadline: attemptDeadline,
        _requestBudget: requestBudget,
        ...(history ? { _journalPoint: history.point } : {}),
      };
      let raw;
      validationAttempts++;
      try {
        raw = await attempt.run(() => game.ask(seat, request));
      } catch (error) {
        if (game.forceEnded) throw new ForceEnded();
        if (game.finished || game.paused || error.fatal || error.code === 'GAME_PAUSED') throw error;
        lastError = error.message || '模型请求失败';
        game.emit('llm_error', {
          actor: seat,
          visibleTo: 'god',
          data: { task: req.task, attempt: i + 1, error: lastError, transport: true, timeout: !!error.timedOut, degraded: false },
        });
        note = '上一请求未能完成。这次只返回一份简短、完整、合法的 JSON，不输出分析过程。';
        feedback = '';
        continue;
      } finally {
        attempt.close();
      }

      const v = validatePayload(req.task, raw, req, game, seat);
      if (v.ok) return history ? history.accept(v.value) : v.value;

      lastError = v.error;
      feedback = v.code === 'AI_OUTPUT_EVIDENCE_INVALID' && !/\p{Script=Han}/u.test(v.error) ? v.error : '';
      note = `你上一次的输出不合法（${v.error}），请严格按照要求的 JSON 格式重新输出。`;
      game.logger.warn('ai', `${seat}号 ${req.task} 输出不合法：${JSON.stringify(raw).slice(0, 200)} — ${v.error}`);
      game.emit('llm_error', {
        actor: seat,
        visibleTo: 'god',
        data: { task: req.task, attempt: i + 1, error: v.error, degraded: false, cheap: wasCheap },
      });
    }
  } finally {
    scope.close();
  }

  if (game.forceEnded) throw new ForceEnded();
  if (game.finished) throw new Error('对局已终止');

  game.logger.warn('ai', `${seat}号 ${req.task} 模型响应异常或超时，使用规则兜底行动：${lastError}`);
  const value = fallback ? fallback() : null;
  if (value?.text && game.contentLocale === 'en-US') {
    value.text = 'I cannot provide a verified statement this turn. Please rely on the recorded evidence.';
  }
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
  game.emit('llm_error', {
    actor: seat,
    visibleTo: 'god',
    data: {
      task: req.task,
      attempts: validationAttempts,
      networkAttempts: 3 - requestBudget.remaining,
      error: lastError,
      degraded: true,
      degradedTo: value == null ? 'null' : JSON.stringify(value).slice(0, 120),
    },
  });
  const result = game.contentLocale === 'en-US' && value ? { ...value, degraded: true } : value;
  return history ? history.accept(result) : result;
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
