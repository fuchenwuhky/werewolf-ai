/**
 * llm-attempt.js — 单次 LLM HTTP 请求执行器
 *
 * 负责执行单次物理请求尝试：组装 Payload、管理 Accounting 审计、
 * 调用 Fetch、消费 SSE/JSON 响应、检测协议拒绝并自适应降级、
 * 以及处理输出超长/思考耗尽时的动态预算翻倍。
 */
'use strict';

const { LlmFatalError } = require('../../../platform/errors/errors');
const { requestScope, abortReason, deadlineError } = require('../../../platform/request/scope');
const { classifyFailure } = require('./llm-error');
const {
  completionBody,
  applyEffort,
  lowerEffort,
  rejectedFeature,
  handleProtocolDowngrade,
  normalizeUsage,
  estimateUsage,
  finalizeReasoning,
} = require('./llm-payload');
const { consumeSse } = require('./llm-stream');

/**
 * 执行一次单轮请求尝试
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @returns {Promise<object>} 完成后的结果包
 */
async function performAttempt(ctx, state) {
  const {
    endpoint, apiKey, cfg, messages, body, baseMaxTokens, escalationCap,
    useModel, capability, capabilities, structForced, structEnabled, responseFormat,
    wantStream, timeoutMs, deadlineAt, meta, label, logger, accounting,
    requestBudget, scope, onDelta,
  } = ctx;

  const attemptDeadline = Math.min(Date.now() + timeoutMs, Number(deadlineAt) || Infinity);
  const attemptScope = requestScope({ signal: scope.signal, deadlineAt: attemptDeadline });
  const t0 = Date.now();
  const sentStreamMode = capability.stream;
  const sentStructuredMode = structForced ? 'json_schema' : capability.structured;
  let useStream = wantStream && sentStreamMode !== 'off';
  let requestId = null, httpStatus = null, rawUsage = null, rf = null;
  let observedContent = '', observedReasoning = '', resultUsage = null;
  let succeeded = false, failureCode = 'LLM_REQUEST_FAILED', settled = false;

  const settle = () => {
    if (requestId === null || settled) return;
    const partial = observedContent || observedReasoning ? estimateUsage(messages, observedContent, observedReasoning, rf) : null;
    accounting?.settle(requestId, {
      status: succeeded ? 'success' : attemptScope.signal.aborted || scope.signal.aborted ? 'cancelled' : 'failed',
      usage: resultUsage || normalizeUsage(rawUsage, partial, true),
      httpStatus,
      errorCode: succeeded ? null : failureCode,
    });
    settled = true;
  };

  try {
    const payload = { ...body, max_tokens: state.tokenBudget };
    applyEffort(payload, useModel, state.curEffort, capability);
    if (useStream) {
      payload.stream = true;
      if (sentStreamMode === 'usage') payload.stream_options = { include_usage: true };
    }
    if (structEnabled && sentStructuredMode !== 'off') {
      rf = sentStructuredMode === 'json_object' ? { type: 'json_object' } : responseFormat;
      payload.response_format = rf;
    }

    const res = await attemptScope.run(() => {
      requestId = accounting?.begin({
        seat: meta.seat,
        retry: state.physicalAttempts > 0 || !!meta.retry,
        protocolFallback: state.fallbackNext,
      }) ?? null;
      attemptScope.check();
      if (requestId !== null) accounting.sent(requestId);
      if (requestBudget) requestBudget.remaining--;
      state.physicalAttempts++;
      state.fallbackNext = false;
      return fetch(endpoint, { // lint-allow: 由 llm.js 调度器入队控制的唯一底层 HTTP 通道
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(cfg.keepAlive === false ? { Connection: 'close' } : {}),
        },
        body: JSON.stringify(payload),
        signal: attemptScope.signal,
      });
    });

    httpStatus = res.status;
    if (!res.ok) {
      const text = await attemptScope.run(res.text());
      try { rawUsage = completionBody(JSON.parse(text))?.usage || null; } catch (_) {}
      const rejection = (res.status === 400 || res.status === 422)
        ? rejectedFeature(text, useStream, rf, !!(payload.reasoning_effort || payload.thinking))
        : null;

      handleProtocolDowngrade(rejection, {
        capability, capabilities, sentStreamMode, sentStructuredMode,
        useStream, rf, structForced, state, logger, label, meta, status: res.status,
      });

      const cls = classifyFailure(res.status, text, res.headers);
      if (cls.fatal) {
        if (logger) logger.error('llm', `${label} 致命错误（${cls.kind}/${cls.code}）：${cls.message}`, { task: meta.task, seat: meta.seat });
        const fatal = new LlmFatalError(cls);
        fatal.status = res.status;
        throw fatal;
      }
      const err = new Error(`LLM HTTP ${res.status}: ${(cls.message || text).slice(0, 500)}`);
      err.retryable = cls.retryable;
      err.status = res.status;
      err.retryAfterMs = cls.retryAfterMs;
      err.rateLimited = !!cls.rateLimited;
      throw err;
    }

    let jsonData;
    if (useStream) {
      const ctype = String(res.headers.get('content-type') || '').toLowerCase();
      if (ctype.includes('application/json')) {
        const data = completionBody(await attemptScope.run(res.json()));
        rawUsage = data?.usage || null;
        const cls = classifyFailure(res.status, JSON.stringify(data || {}), res.headers);
        if (data && (data.error || data.code)) {
          if (cls.fatal) {
            if (logger) logger.error('llm', `${label} 致命错误（HTTP ${res.status} + 业务码 ${cls.kind}/${cls.code}）：${cls.message}`, { task: meta.task, seat: meta.seat });
            const fatal = new LlmFatalError(cls);
            fatal.status = res.status;
            throw fatal;
          }
          const berr = new Error(`LLM 响应体错误（HTTP ${res.status} ${cls.code}）：${cls.message.slice(0, 300)}`);
          berr.retryable = cls.retryable;
          berr.retryAfterMs = cls.retryAfterMs;
          berr.rateLimited = !!cls.rateLimited;
          throw berr;
        }
        capabilities.downgrade(capability, 'stream', 'plain');
        useStream = false;
        jsonData = data;
        if (logger) logger.warn('llm', `${label} 流式请求收到 JSON 而非 SSE → 直接读取已有回复，后续使用非流式`);
      }
    }

    if (useStream && (!res.body || typeof res.body.getReader !== 'function')) {
      capabilities.downgrade(capability, 'stream', 'plain');
      state.attempts--;
      if (logger) logger.warn('llm', `${label} 响应无可读流（可能被网关改造）→ 此模型退回非流式`);
      const derr = new Error('响应不支持流式读取，退回非流式重试');
      derr.code = 'LLM_PROTOCOL_FALLBACK'; state.fallbackNext = true; derr.retryable = true; derr.noBackoff = true;
      throw derr;
    }

    let content = '', reasoning = '', usage = null, finishReason = null, ttftMs = null;

    if (useStream) {
      const s = await consumeSse(res, delta => {
        observedContent += delta.content;
        observedReasoning += delta.reasoning;
        if (onDelta) onDelta(delta);
      }, t0, attemptScope.signal, value => { rawUsage = value; });
      if (s.error) {
        const cls = classifyFailure(res.status, JSON.stringify({ error: s.error }), res.headers);
        if (cls.fatal) throw new LlmFatalError(cls);
        const err = new Error(`LLM 流式错误（${cls.code}）：${cls.message.slice(0, 300)}`);
        err.retryable = cls.retryable;
        err.retryAfterMs = cls.retryAfterMs;
        err.rateLimited = !!cls.rateLimited;
        throw err;
      }
      content = s.content;
      reasoning = s.reasoning;
      usage = s.usage;
      finishReason = s.finishReason;
      ttftMs = s.ttftMs;
    } else {
      const data = jsonData !== undefined ? jsonData : completionBody(await attemptScope.run(res.json()));
      rawUsage = data?.usage || null;
      if (data && data.error) {
        const cls = classifyFailure(res.status, JSON.stringify(data), res.headers);
        if (cls.fatal) {
          if (logger) logger.error('llm', `${label} 致命错误（HTTP 200 + ${cls.kind}/${cls.code}）：${cls.message}`, { task: meta.task, seat: meta.seat });
          throw new LlmFatalError(cls);
        }
        const err = new Error(`LLM 响应体错误（HTTP ${res.status} ${cls.code}）：${cls.message.slice(0, 300)}`);
        err.retryable = cls.retryable;
        err.retryAfterMs = cls.retryAfterMs;
        err.rateLimited = !!cls.rateLimited;
        throw err;
      }
      const choice = data.choices && data.choices[0];
      content = (choice && choice.message && choice.message.content) || '';
      const rawReasoning = choice && choice.message && (choice.message.reasoning_content || choice.message.reasoning);
      reasoning = typeof rawReasoning === 'string' ? rawReasoning : '';
      finishReason = choice && choice.finish_reason;
      usage = data.usage;
    }
    observedContent = typeof content === 'string' ? content : '';
    observedReasoning = reasoning;
    rawUsage = usage || rawUsage;

    if (typeof content !== 'string' || !content.trim()) {
      if (finishReason === 'length' && !state.downgraded && baseMaxTokens < escalationCap) {
        state.downgraded = true;
        const fromEffort = state.curEffort;
        state.curEffort = lowerEffort(useModel, state.curEffort);
        state.tokenBudget = Math.min(Math.max(Math.round(baseMaxTokens * 1.5), 1000), escalationCap);
        if (logger) logger.warn('llm', `${label} 回复被截断（思考耗尽）→ 降档重试（effort ${fromEffort || '默认'}→${state.curEffort}，预算 ${baseMaxTokens}→${state.tokenBudget}）`, { task: meta.task, seat: meta.seat });
        const err = new Error('max_tokens 被思考耗尽，降档重试');
        err.retryable = true; err.noBackoff = true; err.downgraded = true;
        throw err;
      }
      if (finishReason === 'length' && state.tokenBudget < escalationCap) {
        const from = state.tokenBudget;
        state.tokenBudget = Math.min(Math.max(state.tokenBudget, 1000) * 2, escalationCap);
        if (logger) logger.warn('llm', `${label} 回复被截断（降档后仍不足，预算 ${from}）→ 提升至 ${state.tokenBudget} 重试`, { task: meta.task, seat: meta.seat });
        const err = new Error(`max_tokens 不足（思考耗尽），预算 ${from} → ${state.tokenBudget}`);
        err.retryable = true; err.noBackoff = true;
        throw err;
      }
      if (finishReason === 'length') {
        const err = new Error(`已达最大输出预算 ${state.tokenBudget} 仍被思考耗尽（模型无法收敛到答案），请调大 max_tokens 或更换模型`);
        err.code = 'LLM_OUTPUT_LIMIT'; err.retryable = false;
        throw err;
      }
      const err = new Error(`LLM 响应异常：HTTP ${res.status} 但没有可用的回复内容，请检查 base_url/model/apiKey 是否正确（finish_reason=${finishReason}）`);
      err.retryable = false;
      throw err;
    }

    if (!usage && !state.usageEstimatedWarned && logger) {
      state.usageEstimatedWarned = true;
      logger.warn('llm', `${label} 流式响应未返回 token 用量 → 本局改用估算值（统计仅供参考）`);
    }
    usage = normalizeUsage(usage, estimateUsage(messages, content, reasoning, rf));
    resultUsage = usage;

    const latencyMs = Date.now() - t0;
    const out = {
      content,
      finishReason,
      reasoning: finalizeReasoning(reasoning),
      usage,
      latencyMs,
      ttftMs,
      attempts: state.attempts,
      physicalAttempts: state.physicalAttempts,
      structuredLevel: rf?.type || 'off',
      streamed: useStream,
      downgraded: state.downgraded,
      effortRequested: ctx.eff != null ? String(ctx.eff) : null,
      effortConfirmed: Boolean(capability.effort !== 'off' && ((usage.reasoningTokens > 0) || (typeof reasoning === 'string' && reasoning.trim().length > 0))),
      effortCapability: capability.effort,
      reasoningTokens: usage.reasoningTokens || 0,
    };
    if (logger) {
      logger.debug('llm', `${label} ok ${out.usage.promptTokens}pt(缓存${out.usage.cachedTokens})/${out.usage.completionTokens}ct ${latencyMs}ms${ttftMs != null ? ` 首字${ttftMs}ms` : ''} 尝试${state.attempts}${useStream ? ' 流式' : ''}`, {
        model: useModel, task: meta.task, seat: meta.seat,
      });
    }
    succeeded = true;
    return out;
  } catch (err) {
    const code = scope.signal.reason?.code || attemptScope.signal.reason?.code || err.code;
    failureCode = /^LLM_[A-Z_0-9]{1,40}$/.test(code || '') ? code : 'LLM_REQUEST_FAILED';
    settle();
    if (scope.signal.aborted) throw abortReason(scope.signal);
    if (Number.isFinite(deadlineAt) && (Date.now() >= deadlineAt || (attemptScope.signal.aborted && attemptDeadline === deadlineAt))) throw deadlineError();
    if (attemptScope.signal.aborted) err = abortReason(attemptScope.signal);
    throw err;
  } finally {
    settle();
    attemptScope.close();
  }
}

module.exports = {
  performAttempt,
};
