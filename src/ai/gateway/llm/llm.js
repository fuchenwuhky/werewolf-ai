/**
 * llm.js — OpenAI 兼容聊天客户端（零依赖，内置 fetch）
 *
 * 核心特性：
 * - 单并发调优：所有请求经 scheduler 串行泳道发出（1 Key = 1 并发）
 * - 流式通信：stream:true + SSE 增量解析，实时打字机动画
 * - 错误分类与退避：瞬时限流退避重试 / 配额与套餐致命错误交由上层暂停对局
 * - 自动重试与降档：软超时降档、思考耗尽预算放大、协议不支持自适应回退
 * - 遥测数据：prompt/cached/completion tokens、延迟、TTFT、重试次数
 */
'use strict';

const { scheduler: defaultScheduler, PRIORITY } = require('../../scheduling/scheduler');
const { parseApiKeys, perKeyChannels } = require('../../../platform/config/config');
const { requestScope, abortReason, deadlineError, wait } = require('../../../platform/request/scope');
const { ProviderCapabilities } = require('../transport/provider-capabilities');
const requestWindow = require('../../scheduling/budgets/request-budget');
const {
  backoffMs,
  parseRetryAfter,
  isStaleSocketError,
  connErrorStats,
  resetConnErrorStats,
  recordConnError,
  classifyFailure,
  parseBusinessError,
} = require('./llm-error');
const {
  buildEndpoint,
  lowerEffort,
  HARD_OUTPUT_CAP,
} = require('./llm-payload');
const { performAttempt } = require('./llm-attempt');

const capabilities = new ProviderCapabilities();

/** 重置流式自适应级别（测试用） */
function resetStreamMode() { capabilities.reset('stream'); }
/** 获取当前端点+模型的流式支持级别 */
function currentStreamMode(cfg = {}, model = cfg.model) {
  return capabilities.current('stream', cfg, buildEndpoint(cfg.baseUrl), model);
}

/** 重置结构化输出自适应级别（测试用） */
function resetStructuredMode() { capabilities.reset('structured'); }
/** 获取当前端点+模型的结构化输出级别 */
function currentStructuredMode(cfg = {}, model = cfg.model) {
  return capabilities.current('structured', cfg, buildEndpoint(cfg.baseUrl), model);
}

/** 重置思考参数自适应级别（测试用） */
function resetEffortMode() { capabilities.reset('effort'); }
/** 获取当前端点+模型的思考参数级别 */
function currentEffortMode(cfg = {}, model = cfg.model) {
  return capabilities.current('effort', cfg, buildEndpoint(cfg.baseUrl), model);
}

/**
 * 执行 OpenAI 兼容 Chat Completion 接口请求
 * @param {object} cfg - 全局或玩家模型配置
 * @param {Array<object>} messages - 聊天上下文消息
 * @param {object} [opts={}] - 调用可选参数
 * @returns {Promise<object>} 完成后的决策包
 */
async function chatCompletion(cfg, messages, {
  logger, meta = {}, effort, maxTokens, model, timeoutMs: callTimeoutMs,
  signal, deadlineAt, requestBudget, contextBudget, retries, priority,
  scheduler: sched, onDelta, onStart, onStatus, stream, hardCap,
  responseFormat, accounting,
} = {}) {
  const endpoint = buildEndpoint(cfg.baseUrl);
  const useModel = model || cfg.model;
  const capability = capabilities.acquire(cfg, endpoint, useModel);
  const maxRetries = retries != null ? retries : (cfg.retries != null ? cfg.retries : 3);
  const timeoutMs = Number(callTimeoutMs) > 0 ? Number(callTimeoutMs) : (cfg.timeoutMs || 120000);
  const baseMaxTokens = maxTokens || cfg.maxTokens || 16000;
  let escalationCap = Number(hardCap) > 0 ? Math.max(Number(hardCap), baseMaxTokens) : HARD_OUTPUT_CAP;

  if (signal && signal.aborted) {
    const err = new Error('对局已终止，请求未发出');
    err.aborted = true;
    throw err;
  }

  const body = {
    model: useModel,
    messages,
    temperature: cfg.temperature != null ? cfg.temperature : 0.8,
    max_tokens: baseMaxTokens,
  };
  const eff = effort != null ? effort : cfg.reasoningEffort;
  const status = (info) => {
    if (requestBudget && requestBudget.remaining <= 0) return;
    if (typeof onStatus === 'function') {
      try {
        onStatus({ ...info, attempt: requestBudget ? 4 - requestBudget.remaining : info.attempt });
      } catch (_) {}
    }
  };

  const wantStream = (stream != null ? !!stream : cfg.stream !== false) && typeof onDelta === 'function';
  const structPolicy = cfg.structuredOutput || 'auto';
  const structForced = structPolicy === 'json_schema';
  const structEnabled = structPolicy !== 'off' && !!responseFormat;

  const windows = [cfg.contextBudget, contextBudget].map(Number).filter(value => Number.isFinite(value) && value > 0);
  const window = windows.length ? Math.min(...windows) : Infinity;
  if (Number.isFinite(window)) {
    const input = requestWindow.messageTokens(messages) + requestWindow.schemaTokens(structEnabled ? responseFormat : null);
    const room = Math.floor(window - input - requestWindow.safetyTokens(window));
    if (baseMaxTokens > room) throw requestWindow.contextBudgetError();
    escalationCap = Math.min(escalationCap, room);
  }

  const lane = sched || defaultScheduler;
  const label = meta.label || 'chat';
  const apiKeys = parseApiKeys(cfg);
  if (lane === defaultScheduler) {
    const keys = Math.max(1, apiKeys.length);
    lane.setPool({
      keys,
      perKey: perKeyChannels(cfg, keys),
      maxPerKey: cfg.maxChannelsPerKey,
      adaptive: cfg.adaptiveConcurrency !== false,
    });
  }
  const scope = requestScope({ signal, deadlineAt });

  const job = async (slot = 0) => {
    scope.check();
    const apiKey = apiKeys.length ? apiKeys[Math.min(slot, apiKeys.length - 1)] : cfg.apiKey;
    if (typeof onStart === 'function') {
      try { onStart(slot); } catch (_) {}
    }
    if (signal && signal.aborted) {
      const err = new Error('对局已终止，请求取消');
      err.aborted = true;
      throw err;
    }

    const state = {
      attempts: 0,
      tokenBudget: baseMaxTokens,
      curEffort: eff,
      downgraded: false,
      streamDown: 0,
      structDown: 0,
      effortDown: 0,
      maxTokensDown: 0,
      physicalAttempts: 0,
      fallbackNext: false,
      usageEstimatedWarned: false,
    };
    let lastErr = null;

    const ctx = {
      endpoint, apiKey, cfg, messages, body, baseMaxTokens, escalationCap,
      useModel, capability, capabilities, structForced, structEnabled, responseFormat,
      wantStream, timeoutMs, deadlineAt, meta, label, logger, accounting,
      requestBudget, scope, onDelta, eff,
    };

    while (state.attempts <= maxRetries) {
      scope.check();
      if (requestBudget && requestBudget.remaining <= 0) {
        const err = new Error('本次 AI 决策已达到请求次数上限');
        err.code = 'LLM_ATTEMPTS';
        err.retryable = false;
        throw err;
      }
      state.attempts++;
      try {
        const out = await performAttempt(ctx, state);
        lane.noteSuccess(slot);
        return out;
      } catch (err) {
        if (scope.signal.aborted) throw abortReason(scope.signal);
        if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) throw deadlineError();
        lastErr = err;
        const externalAbort = !!(signal && signal.aborted);
        const timedOut = !externalAbort && (err.timedOut || err.name === 'AbortError');
        if (timedOut) err.timedOut = true;

        if (!externalAbort && err.rateLimited) lane.noteRateLimited(slot);

        if (timedOut && !state.downgraded && state.attempts <= maxRetries) {
          state.downgraded = true;
          const fromEffort = state.curEffort;
          state.curEffort = lowerEffort(useModel, state.curEffort);
          state.tokenBudget = Math.min(Math.max(Math.round(baseMaxTokens * 0.6), 800), escalationCap);
          if (logger) {
            logger.warn('llm', `${label} 请求超时（${Math.round(timeoutMs / 1000)}s）→ 降档重试（effort ${fromEffort || '默认'}→${state.curEffort}，预算→${state.tokenBudget}）`, {
              task: meta.task, seat: meta.seat,
            });
          }
          status({ status: 'retrying', attempt: state.attempts + 1 });
          continue;
        }

        const retryable = !externalAbort && (err.retryable || timedOut || err.name === 'TypeError');
        const msg = externalAbort ? '对局已终止，请求被中止'
          : err.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)}s，思考/生成未完成被中止）` : err.message;
        if (logger) logger.warn('llm', `${label} 第${state.attempts}次失败：${msg}`, { task: meta.task, seat: meta.seat, retryable });
        if (externalAbort) {
          lastErr = new Error('对局已终止，请求被中止');
          lastErr.aborted = true;
          break;
        }
        if (!retryable || state.attempts > maxRetries) break;
        status({ status: 'retrying', attempt: state.attempts + 1 });

        const stale = isStaleSocketError(err);
        if (stale) {
          const { shouldWarn, errno } = recordConnError(err);
          if (logger && shouldWarn) {
            logger.warn('llm', `${label} 复用连接已失效（${errno}）→ 立即重试。若频繁出现，可在设置中关闭 keep-alive（Connection: close 模式）`, { task: meta.task, seat: meta.seat });
          }
        }

        if (!err.noBackoff) {
          const waitMs = backoffMs({ attempt: state.attempts, retryAfterMs: err.retryAfterMs, noBackoff: stale || !!err.noBackoff });
          if (waitMs > 0) await wait(waitMs, scope.signal);
        }
      }
    }
    throw lastErr || new Error('LLM 调用失败');
  };

  try {
    return await scope.run(lane.enqueue(job, {
      priority: priority != null ? priority : PRIORITY.decision,
      label,
      signal: scope.signal,
    }));
  } finally {
    scope.close();
  }
}

/**
 * 测试设置页配置的连通性
 * @param {object} cfg - 模型配置
 * @param {object} logger - 日志输出器
 * @param {object} [opts={}] - 可选控制参数
 * @returns {Promise<{ok: boolean, latencyMs: number, reply?: string, usage?: object, error?: string, errorCode?: string}>}
 */
async function testConnection(cfg, logger, { signal, deadlineAt, scheduler, accounting = null } = {}) {
  const t0 = Date.now();
  try {
    const out = await chatCompletion({ ...cfg, temperature: 0, retries: 0 },
      [{ role: 'user', content: 'Reply exactly: Connected.' }], {
        logger,
        meta: { label: '连接测试' },
        stream: false,
        signal,
        deadlineAt,
        scheduler,
        effort: 'low',
        maxTokens: 1024,
        hardCap: 1024,
        requestBudget: { remaining: 1 },
        accounting,
      });
    const reply = (out.content || '').trim();
    if (!reply) {
      return { ok: false, latencyMs: Date.now() - t0, error: '接口返回了空内容：base_url/model/apiKey 很可能配置不对' };
    }
    return { ok: true, latencyMs: Date.now() - t0, reply: reply.slice(0, 50), usage: out.usage };
  } catch (err) {
    if (signal?.aborted || err.code === 'LLM_DEADLINE') throw err;
    if (err.code === 'LLM_OUTPUT_LIMIT') {
      return {
        ok: false, latencyMs: Date.now() - t0, errorCode: 'MODEL_TEST_OUTPUT_LIMIT',
        error: 'The provider responded, but the bounded diagnostic produced no usable reply.',
      };
    }
    if (err.code === 'LLM_CONTEXT_BUDGET') {
      return {
        ok: false, latencyMs: Date.now() - t0, errorCode: 'MODEL_CONTEXT_BUDGET',
        error: 'The local context budget is too small. No provider request was sent.',
      };
    }
    return { ok: false, latencyMs: Date.now() - t0, error: String(err.message || err).slice(0, 500) };
  }
}

module.exports = {
  chatCompletion,
  testConnection,
  buildEndpoint,
  classifyFailure,
  parseBusinessError,
  currentStreamMode,
  resetStreamMode,
  currentStructuredMode,
  resetStructuredMode,
  currentEffortMode,
  resetEffortMode,
  backoffMs,
  parseRetryAfter,
  isStaleSocketError,
  connErrorStats,
  resetConnErrorStats,
};
