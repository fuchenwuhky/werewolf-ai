/**
 * llm-attempt.js — 单次 LLM HTTP 请求执行器
 *
 * 负责执行单次物理请求尝试：组装 Payload、管理 Accounting 审计、
 * 调用 Fetch、消费 SSE/JSON 响应、检测协议拒绝并自适应降级、
 * 以及处理输出超长/思考耗尽时的动态预算翻倍。
 *
 * ## 改动前必读的边界（这些是费用与语义红线）
 * - 本文件是 `src/ai` 里**唯一**的物理 HTTP 出口（`scripts/lint.js` 的 LLM_TRANSPORT 清单声明）。
 *   重试次数、退避序列、并发上限、超时与 token 上限一律由上层 `llm.js`／scheduler／requestScope 决定，
 *   本文件只执行**一次**尝试，不得自行加次数、加等待或改预算。
 * - 可重试／致命（配额、鉴权）的判定完全交给 `llm-error.js` 的 `classifyFailure`：本文件只把它变成
 *   错误对象并附上 `retryable`／`retryAfterMs`／`rateLimited`，不新增也不减少任何判定。
 * - 失败关闭：读不到回复、协议对不上、用量缺失都按"失败／估算"处理，**绝不能**把"读不到"当成"没有"，
 *   否则会重复调用付费模型。
 * - 发给模型的内容（消息数组与参数对象）除本次尝试的预算／流式／结构化开关外一字不改。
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
 *
 * 约定：本函数只跑**一次**物理请求；要不要重试、退避多久、总共能跑几次，由 `llm.js` 的循环与
 * scheduler 预算决定。HTTP 非 2xx 一律走失败分类（可能触发协议降级重试，也可能直接致命）；
 * 读到的正文／思考／用量先写入尝试环境，供**中途失败**时估算已经发生的费用；回复为空时由截断策略
 * 决定是重试还是判失败。任何退出路径都先结算审计（成功／取消／失败三态）再关闭尝试作用域。
 *
 * 注意：这里的每一步 await 都留在**同一个 async 帧**内，是为了让失败与审计结算发生在与重构前
 * 完全相同的微任务位置（少一层 await 就会让结算晚于调用方观察到的拒绝）。
 *
 * @param {object} ctx - 静态请求上下文（端点、密钥、配置、消息、预算与作用域等）
 * @param {object} state - 动态跨尝试状态（token 预算、降档标记、物理尝试计数等）
 * @returns {Promise<object>} 完成后的结果包
 */
async function performAttempt(ctx, state) {
  const env = createAttemptEnv(ctx);
  try {
    buildPayload(env, ctx, state);
    const res = await sendRequest(env, ctx, state);
    env.httpStatus = res.status;
    if (!res.ok) await failResponse(env, ctx, state, res);
    await adoptJsonInsteadOfSse(env, ctx, res);
    assertReadableStream(env, ctx, state, res);
    const body = await readSuccessBody(env, ctx, res);
    env.observedContent = typeof body.content === 'string' ? body.content : '';
    env.observedReasoning = body.reasoning;
    env.rawUsage = body.usage || env.rawUsage;
    assertUsableContent(env, ctx, state, body);
    warnUsageEstimated(state, ctx, body.usage);
    env.resultUsage = normalizeUsage(body.usage, estimateUsage(ctx.messages, body.content, body.reasoning, env.rf));
    const out = buildOutcome(env, ctx, state, body);
    logAttemptSuccess(env, ctx, state, out);
    env.succeeded = true;
    return out;
  } catch (err) {
    throw failAttempt(env, ctx, err);
  } finally {
    settleAttempt(env, ctx);
    env.attemptScope.close();
  }
}

/**
 * 建立本次尝试的私有环境
 *
 * 约定：尝试截止时间取"本次超时"与"调用方绝对截止时间"的**较早者**（不是相加）；`t0` 在作用域建立之后取，
 * 与流式首字耗时（TTFT）的基准一致。`useStream` 允许在读取响应阶段被降级改写，其余字段只由本文件写。
 *
 * @param {object} ctx - 静态请求上下文
 * @returns {object} 尝试环境（作用域、审计登记号与本次观测到的中间量）
 */
function createAttemptEnv(ctx) {
  const attemptDeadline = Math.min(Date.now() + ctx.timeoutMs, Number(ctx.deadlineAt) || Infinity);
  const attemptScope = requestScope({ signal: ctx.scope.signal, deadlineAt: attemptDeadline });
  const t0 = Date.now();
  const sentStreamMode = ctx.capability.stream;
  const sentStructuredMode = ctx.structForced ? 'json_schema' : ctx.capability.structured;
  return {
    attemptDeadline, attemptScope, t0, sentStreamMode, sentStructuredMode,
    useStream: ctx.wantStream && sentStreamMode !== 'off',
    payload: null, requestId: null, httpStatus: null, rawUsage: null, rf: null, jsonData: undefined,
    observedContent: '', observedReasoning: '', resultUsage: null,
    succeeded: false, failureCode: 'LLM_REQUEST_FAILED', settled: false,
  };
}

/**
 * 组装本次请求体
 *
 * 约定：请求体由上层给定的 `body` 派生，只覆盖本次尝试的 `max_tokens` 预算、流式开关、流式用量选项
 * 与结构化输出格式；思考参数按端点能力写入或删除。**消息数组与其它采样参数原样透传**，一个字符都不改。
 *
 * @param {object} env - 尝试环境（写入 payload 与本次实际使用的结构化格式 rf）
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @returns {void}
 */
function buildPayload(env, ctx, state) {
  const payload = { ...ctx.body, max_tokens: state.tokenBudget };
  applyEffort(payload, ctx.useModel, state.curEffort, ctx.capability);
  if (env.useStream) {
    payload.stream = true;
    if (env.sentStreamMode === 'usage') payload.stream_options = { include_usage: true };
  }
  if (ctx.structEnabled && env.sentStructuredMode !== 'off') {
    env.rf = env.sentStructuredMode === 'json_object' ? { type: 'json_object' } : ctx.responseFormat;
    payload.response_format = env.rf;
  }
  env.payload = payload;
}

/**
 * 丢弃截止/中止后才返回的迟到响应：取消其响应体，避免连接与流被挂在半路。
 *
 * 约定：只在响应体支持 cancel 时调用；取消失败不影响调用方已收到的中止/截止错误。
 *
 * @param {Response} res 迟到的响应
 * @param {AbortSignal} signal 已中止的尝试信号
 * @returns {void}
 */
function discardLateResponse(res, signal) {
  if (!res || !res.body || typeof res.body.cancel !== 'function') return;
  // 取消失败只吞掉，不改写调用方已经收到的中止/截止错误
  Promise.resolve(res.body.cancel(abortReason(signal))).catch(() => {});
}

/**
 * 发起本次唯一的 HTTP 请求
 *
 * 约定：请求前先登记审计条目（标注是否为重试、是否协议回退），核对截止时间后再把请求预算减一、
 * 物理尝试数加一，并清掉"下一次是协议回退"标记；发送经尝试作用域包裹，排队、发送与读体都能被取消／超时立刻打断。
 * 请求预算为 0 时由上层拦截，本函数不做额外判断。
 *
 * @param {object} env - 尝试环境（写入审计登记号）
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @returns {Promise<Response>} fetch 响应（原样返回，不多套一层 async 帧）
 */
function sendRequest(env, ctx, state) {
  // 物理出口：登记审计 → 核对截止 → 记账 → 发起唯一一次 HTTP 请求（入队与并发由 llm.js／scheduler 决定）
  return env.attemptScope.run(() => {
    env.requestId = ctx.accounting?.begin({ seat: ctx.meta.seat, retry: state.physicalAttempts > 0 || !!ctx.meta.retry, protocolFallback: state.fallbackNext }) ?? null;
    env.attemptScope.check();
    if (env.requestId !== null) ctx.accounting.sent(env.requestId);
    if (ctx.requestBudget) ctx.requestBudget.remaining--;
    state.physicalAttempts++;
    state.fallbackNext = false;
    return fetch(ctx.endpoint, { // lint-allow: 由 llm.js 调度器入队控制的唯一底层 HTTP 通道
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.apiKey}`,
        ...(ctx.cfg.keepAlive === false ? { Connection: 'close' } : {}),
      },
      body: JSON.stringify(env.payload),
      signal: env.attemptScope.signal,
    })
      // 迟到响应清理：已中止或已过尝试截止才回来的响应体必须取消，否则作用域随后拒绝却把连接/流挂住
      .then((res) => {
        if (env.attemptScope.signal.aborted || Date.now() >= env.attemptDeadline) discardLateResponse(res, env.attemptScope.signal);
        return res;
      });
  });
}

/**
 * 处置非 2xx 响应
 *
 * 约定：先把响应体当错误体解析，尽量取回用量（取不到就保持缺失，绝不臆造）；400／422 时先判断是否属于
 * "高级特性被拒"并触发自适应降级重试；随后按统一分类处置——致命（配额／鉴权／策略）抛 LlmFatalError
 * 交上层暂停对局，其余带 retryable／retryAfterMs／rateLimited 抛出，退避与是否再试由 `llm.js` 决定。
 * 本函数一定会抛出，不返回。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {Response} res - 非 2xx 响应
 * @returns {Promise<void>} 不返回：总是抛出
 */
async function failResponse(env, ctx, state, res) {
  const text = await env.attemptScope.run(res.text());
  try { env.rawUsage = completionBody(JSON.parse(text))?.usage || null; } catch (_) { /* 非 JSON 错误体（网关 HTML 页）：用量保持缺失，不臆造 */ }
  handleProtocolDowngrade(rejectionOf(env, res, text), {
    capability: ctx.capability, capabilities: ctx.capabilities, sentStreamMode: env.sentStreamMode, sentStructuredMode: env.sentStructuredMode,
    useStream: env.useStream, rf: env.rf, structForced: ctx.structForced, state, logger: ctx.logger, label: ctx.label, meta: ctx.meta, status: res.status,
  });
  const cls = classifyFailure(res.status, text, res.headers);
  if (cls.fatal) {
    if (ctx.logger) ctx.logger.error('llm', `${ctx.label} 致命错误（${cls.kind}/${cls.code}）：${cls.message}`, { task: ctx.meta.task, seat: ctx.meta.seat });
    throwFatal(cls, res.status);
  }
  throwRetryable(cls, `LLM HTTP ${res.status}: ${(cls.message || text).slice(0, 500)}`, res.status);
}

/**
 * 识别"高级特性被服务商拒绝"的信号
 *
 * 约定：只有 400／422 才可能携带参数级拒绝信号（其余状态码不猜测）；判断依据是本次真正发出去的
 * 请求体（是否带了思考参数）与响应文本，识别结果交给协议降级逻辑决定是否换一种发法重试。
 *
 * @param {object} env - 尝试环境（取本次实际发出的请求体）
 * @param {Response} res - 非 2xx 响应（取状态码）
 * @param {string} text - 响应文本
 * @returns {string|null} 被拒特性标识；不适用时为 null
 */
function rejectionOf(env, res, text) {
  if (res.status !== 400 && res.status !== 422) return null;
  return rejectedFeature(text, env.useStream, env.rf, !!(env.payload.reasoning_effort || env.payload.thinking));
}

/**
 * 处理"流式请求却收到 JSON"的网关改造
 *
 * 约定：只有流式请求才看 content-type；若返回的是 JSON，说明这一份回复**已经计费**，必须直接复用、
 * 绝不重复外呼，同时把该端点＋模型的流式能力降级，后续尝试改用非流式；JSON 里带业务错误时按统一分类抛出。
 *
 * @param {object} env - 尝试环境（写入 jsonData，并可能把 useStream 置为 false）
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 2xx 响应
 * @returns {Promise<void>}
 */
async function adoptJsonInsteadOfSse(env, ctx, res) {
  if (!env.useStream) return;
  const ctype = String(res.headers.get('content-type') || '').toLowerCase();
  if (!ctype.includes('application/json')) return;
  const data = completionBody(await env.attemptScope.run(res.json()));
  env.rawUsage = data?.usage || null;
  throwOnGatewayBusinessError(ctx, res, data);
  ctx.capabilities.downgrade(ctx.capability, 'stream', 'plain');
  env.useStream = false;
  env.jsonData = data;
  if (ctx.logger) ctx.logger.warn('llm', `${ctx.label} 流式请求收到 JSON 而非 SSE → 直接读取已有回复，后续使用非流式`);
}

/**
 * 抛出"流式通道收到 JSON 业务错误"的错误
 *
 * 约定：网关把流式请求改造成 JSON 时，错误体可能带 error 或只带 code，两者任一都算失败；
 * 致命错误保留暂停对局语义，其余带重试标记抛出。分类结果完全来自 `classifyFailure`。
 *
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 响应（取状态码与响应头用于分类）
 * @param {object} data - 已解析的响应体
 * @returns {void} 不返回：带业务错误时抛出
 */
function throwOnGatewayBusinessError(ctx, res, data) {
  const cls = classifyFailure(res.status, JSON.stringify(data || {}), res.headers);
  if (!(data && (data.error || data.code))) return;
  if (cls.fatal) {
    if (ctx.logger) ctx.logger.error('llm', `${ctx.label} 致命错误（HTTP ${res.status} + 业务码 ${cls.kind}/${cls.code}）：${cls.message}`, { task: ctx.meta.task, seat: ctx.meta.seat });
    throwFatal(cls, res.status);
  }
  throwRetryable(cls, `LLM 响应体错误（HTTP ${res.status} ${cls.code}）：${cls.message.slice(0, 300)}`);
}

/**
 * 校验流式响应确实带可读流
 *
 * 约定：网关可能把 SSE 改造成没有 body 的响应；此时不能假装成功（否则会白等到超时），
 * 而是把该端点＋模型的流式能力降级为 plain、回退本次尝试计数并标记"下一次是协议回退"，
 * 抛出不退避的可重试错误，让上层立刻改用非流式重来（不额外消耗退避时间）。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {Response} res - 2xx 响应
 * @returns {void} 不返回：无流时抛出
 */
function assertReadableStream(env, ctx, state, res) {
  if (!env.useStream || (res.body && typeof res.body.getReader === 'function')) return;
  ctx.capabilities.downgrade(ctx.capability, 'stream', 'plain');
  state.attempts--;
  if (ctx.logger) ctx.logger.warn('llm', `${ctx.label} 响应无可读流（可能被网关改造）→ 此模型退回非流式`);
  const derr = new Error('响应不支持流式读取，退回非流式重试');
  derr.code = 'LLM_PROTOCOL_FALLBACK'; state.fallbackNext = true; derr.retryable = true; derr.noBackoff = true;
  throw derr;
}

/**
 * 按本次实际生效的模式读取成功响应
 *
 * 约定：`env.useStream` 可能已被降级改写，因此必须按**当前**取值分流；两条分支返回同构结果，
 * 供上层统一做空回复判定、截断处置与用量归一化。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 2xx 响应
 * @returns {Promise<{content: *, reasoning: string, usage: object|null, finishReason: *, ttftMs: number|null}>} 读取结果（原样返回，不多套一层 async 帧）
 */
function readSuccessBody(env, ctx, res) {
  return env.useStream ? readSseBody(env, ctx, res) : readJsonBody(env, ctx, res);
}

/**
 * 读取 SSE 流式响应
 *
 * 约定：增量一边累积进尝试环境（中途失败时用于估算已发生的费用），一边转发给调用方做打字机效果；
 * 流内出现的 error 负载按统一分类处置——致命直接抛 LlmFatalError，其余带重试标记抛出。
 * 已经收到的部分内容不会被丢弃，结算仍按已观测内容估算。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 带可读流的 2xx 响应
 * @returns {Promise<object>} 读取结果
 */
async function readSseBody(env, ctx, res) {
  // 增量回调：先累积（供中途失败的用量估算），再转发给调用方
  const onDelta = delta => {
    env.observedContent += delta.content;
    env.observedReasoning += delta.reasoning;
    if (ctx.onDelta) ctx.onDelta(delta);
  };
  // 用量回调：服务商可能在流末补发 usage，先记下，最终仍以归一化结果为准
  const s = await consumeSse(res, onDelta, env.t0, env.attemptScope.signal, value => { env.rawUsage = value; });
  if (s.error) {
    const cls = classifyFailure(res.status, JSON.stringify({ error: s.error }), res.headers);
    if (cls.fatal) throwFatal(cls);
    throwRetryable(cls, `LLM 流式错误（${cls.code}）：${cls.message.slice(0, 300)}`);
  }
  return { content: s.content, reasoning: s.reasoning, usage: s.usage, finishReason: s.finishReason, ttftMs: s.ttftMs };
}

/**
 * 读取非流式（或已降级为 JSON）的响应
 *
 * 约定：若前面已因"流式收到 JSON"读过一次响应体，必须复用同一份数据——再读一次既会失败，
 * 也等于对同一份已计费回复重复处理；HTTP 200 下的业务错误体同样要按分类抛出，不能被当成功。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 2xx 响应
 * @returns {Promise<object>} 读取结果
 */
async function readJsonBody(env, ctx, res) {
  const data = env.jsonData !== undefined ? env.jsonData : completionBody(await env.attemptScope.run(res.json()));
  env.rawUsage = data?.usage || null;
  throwOnBodyError(ctx, res, data);
  return { ...pickChoice(data), usage: data.usage, ttftMs: null };
}

/**
 * 抛出"HTTP 成功但响应体是业务错误"的错误
 *
 * 约定：只有响应体里真的带 error 才算失败；致命（配额／鉴权／策略）抛 LlmFatalError 以保留暂停对局语义，
 * 其余带 retryable／retryAfterMs／rateLimited 抛出，交上层退避重试。判定全部来自 `classifyFailure`。
 *
 * @param {object} ctx - 静态请求上下文
 * @param {Response} res - 响应（取状态码与响应头用于分类）
 * @param {object} data - 已解析的响应体
 * @returns {void} 不返回：带业务错误时抛出
 */
function throwOnBodyError(ctx, res, data) {
  if (!data || !data.error) return;
  const cls = classifyFailure(res.status, JSON.stringify(data), res.headers);
  if (cls.fatal) {
    if (ctx.logger) ctx.logger.error('llm', `${ctx.label} 致命错误（HTTP 200 + ${cls.kind}/${cls.code}）：${cls.message}`, { task: ctx.meta.task, seat: ctx.meta.seat });
    throwFatal(cls);
  }
  throwRetryable(cls, `LLM 响应体错误（HTTP ${res.status} ${cls.code}）：${cls.message.slice(0, 300)}`);
}

/**
 * 从响应体的首个选择项里取正文、思考与结束原因
 *
 * 约定：正文与思考都不是字符串时给空串（绝不把 undefined／数字拼进回复）；`finish_reason` 缺失时保持
 * 原值（undefined），由上层按"既非 length 又无正文"判失败。
 *
 * @param {object} data - 已解析的响应体
 * @returns {{content: string, reasoning: string, finishReason: (string|null|undefined)}} 选择项字段
 */
function pickChoice(data) {
  const choice = data.choices && data.choices[0];
  const message = choice && choice.message;
  return {
    content: (message && message.content) || '',
    reasoning: pickReasoning(message),
    finishReason: choice && choice.finish_reason,
  };
}

/**
 * 从选择项的消息里取思考内容
 *
 * 约定：兼容 `reasoning_content` 与 `reasoning` 两种字段命名（服务商不统一），
 * 字段不是字符串时按"无思考"处理（空串），不把 undefined 拼进思考文本。
 *
 * @param {object|undefined} message - 选择项里的 message 对象
 * @returns {string} 思考文本（没有则空串）
 */
function pickReasoning(message) {
  const raw = message && (message.reasoning_content || message.reasoning);
  return typeof raw === 'string' ? raw : '';
}

/**
 * 判定回复是否可用，不可用时按截断策略处置
 *
 * 约定：正文非空即通过；否则先让截断策略决定是否降档／放大预算重试（会抛出），
 * 都不适用就抛**不可重试**的响应异常——因为"HTTP 成功却没有正文"通常是配置错误（base_url／model／apiKey），
 * 盲目重试只会重复付费。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {object} body - 已读取的响应内容（含正文与结束原因）
 * @returns {void} 不返回：正文不可用时抛出
 */
function assertUsableContent(env, ctx, state, body) {
  if (typeof body.content === 'string' && body.content.trim()) return;
  handleTruncatedReply(ctx, state, body.finishReason);
  const err = new Error(`LLM 响应异常：HTTP ${env.httpStatus} 但没有可用的回复内容，请检查 base_url/model/apiKey 是否正确（finish_reason=${body.finishReason}）`);
  err.retryable = false;
  throw err;
}

/**
 * 处理"没有可用回复"里的截断分支（思考耗尽）
 *
 * 约定：只在 `finish_reason === 'length'` 时按截断处置——先降一档思考强度并放大预算（每次尝试最多一次），
 * 仍不足则把预算翻倍，直到硬上限；到达硬上限就不再重试，直接判为不可重试的输出上限错误。
 * 这些重试都**不计退避**（noBackoff）：它们不是在等外部条件恢复，而是换一个能收敛的请求。
 *
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {string|null|undefined} finishReason - 服务商给出的结束原因
 * @returns {void} 不返回：命中截断时抛出带重试语义的错误
 */
function handleTruncatedReply(ctx, state, finishReason) {
  if (finishReason !== 'length') return;
  const { logger, label, meta, baseMaxTokens, escalationCap } = ctx;
  if (!state.downgraded && baseMaxTokens < escalationCap) {
    state.downgraded = true;
    const fromEffort = state.curEffort;
    state.curEffort = lowerEffort(ctx.useModel, state.curEffort);
    state.tokenBudget = Math.min(Math.max(Math.round(baseMaxTokens * 1.5), 1000), escalationCap);
    if (logger) logger.warn('llm', `${label} 回复被截断（思考耗尽）→ 降档重试（effort ${fromEffort || '默认'}→${state.curEffort}，预算 ${baseMaxTokens}→${state.tokenBudget}）`, { task: meta.task, seat: meta.seat });
    const err = new Error('max_tokens 被思考耗尽，降档重试');
    err.retryable = true; err.noBackoff = true; err.downgraded = true;
    throw err;
  }
  if (state.tokenBudget < escalationCap) {
    const from = state.tokenBudget;
    state.tokenBudget = Math.min(Math.max(state.tokenBudget, 1000) * 2, escalationCap);
    if (logger) logger.warn('llm', `${label} 回复被截断（降档后仍不足，预算 ${from}）→ 提升至 ${state.tokenBudget} 重试`, { task: meta.task, seat: meta.seat });
    const err = new Error(`max_tokens 不足（思考耗尽），预算 ${from} → ${state.tokenBudget}`);
    err.retryable = true; err.noBackoff = true;
    throw err;
  }
  throwOutputLimit(state);
}

/**
 * 抛出"已达输出预算上限仍被思考耗尽"的错误
 *
 * 约定：这是**不可重试**的终止态——预算已经顶到硬上限，再试只是重复付费而不会收敛；
 * 错误码 `LLM_OUTPUT_LIMIT` 供上层识别为"模型无法收敛"而非网络或配额问题。
 *
 * @param {object} state - 动态跨尝试状态（读当前 token 预算用于提示）
 * @returns {never} 不返回：总是抛出
 */
function throwOutputLimit(state) {
  const err = new Error(`已达最大输出预算 ${state.tokenBudget} 仍被思考耗尽（模型无法收敛到答案），请调大 max_tokens 或更换模型`);
  err.code = 'LLM_OUTPUT_LIMIT'; err.retryable = false;
  throw err;
}

/**
 * 用量缺失时告警一次
 *
 * 约定：服务商没回流 usage 时改用本地估算值（统计仅供参考，不改计费口径、不改请求内容），
 * 同一局只提醒一次以免刷屏。该标记挂在跨尝试状态上，重试之间共享。
 *
 * @param {object} state - 动态跨尝试状态（写入 usageEstimatedWarned）
 * @param {object} ctx - 静态请求上下文
 * @param {object|null} usage - 服务商回流的用量（缺失为 null）
 * @returns {void}
 */
function warnUsageEstimated(state, ctx, usage) {
  if (usage || state.usageEstimatedWarned || !ctx.logger) return;
  state.usageEstimatedWarned = true;
  ctx.logger.warn('llm', `${ctx.label} 流式响应未返回 token 用量 → 本局改用估算值（统计仅供参考）`);
}

/**
 * 组装成功结果包
 *
 * 约定：只回报本次尝试的观测事实（正文、结束原因、归一化用量、延迟、首字耗时、尝试计数、
 * 实际生效的流式／结构化级别、是否降档），不改写任何状态；思考内容按统一收敛规则裁剪后再上报。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {object} body - 已读取的响应内容
 * @returns {object} 结果包
 */
function buildOutcome(env, ctx, state, body) {
  const usage = env.resultUsage;
  const latencyMs = Date.now() - env.t0;
  return {
    content: body.content, finishReason: body.finishReason, reasoning: finalizeReasoning(body.reasoning),
    usage, latencyMs, ttftMs: body.ttftMs, attempts: state.attempts, physicalAttempts: state.physicalAttempts,
    structuredLevel: env.rf?.type || 'off', streamed: env.useStream, downgraded: state.downgraded,
    effortRequested: ctx.eff != null ? String(ctx.eff) : null,
    effortConfirmed: Boolean(ctx.capability.effort !== 'off' && ((usage.reasoningTokens > 0) || (typeof body.reasoning === 'string' && body.reasoning.trim().length > 0))),
    effortCapability: ctx.capability.effort, reasoningTokens: usage.reasoningTokens || 0,
  };
}

/**
 * 输出一次成功尝试的调试日志
 *
 * 约定：只记观测事实（用量、延迟、首字耗时、尝试次数、是否流式），不含提示词与回复正文；
 * 没有日志器时静默跳过。日志抛错会让本次尝试按失败收尾，故调用点放在结果返回之前、成功标记之前。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {object} state - 动态跨尝试状态
 * @param {object} out - 结果包
 * @returns {void}
 */
function logAttemptSuccess(env, ctx, state, out) {
  if (!ctx.logger) return;
  ctx.logger.debug('llm', `${ctx.label} ok ${out.usage.promptTokens}pt(缓存${out.usage.cachedTokens})/${out.usage.completionTokens}ct ${out.latencyMs}ms${out.ttftMs != null ? ` 首字${out.ttftMs}ms` : ''} 尝试${state.attempts}${env.useStream ? ' 流式' : ''}`, {
    model: ctx.useModel, task: ctx.meta.task, seat: ctx.meta.seat,
  });
}

/**
 * 判定审计结算状态
 *
 * 约定：成功记 success；被取消（外部中止或超时）记 cancelled，便于区分"没花钱的取消"与真实失败；
 * 其余一律 failed。判定只看本次尝试信号与调用方信号，不看错误文本。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @returns {string} 'success'｜'cancelled'｜'failed'
 */
function settleStatus(env, ctx) {
  if (env.succeeded) return 'success';
  return env.attemptScope.signal.aborted || ctx.scope.signal.aborted ? 'cancelled' : 'failed';
}

/**
 * 结算本次尝试的审计条目（幂等）
 *
 * 约定：只有登记过的请求才结算；没有登记号（会计未启用）或已结算时直接返回，重复调用无副作用。
 * 用量优先用服务商回流值；若中途失败但已有观测到的正文／思考，则按本地估算给出**部分用量**并标记不完整——
 * 绝不因为"没读到完整用量"就把这次已经发生的付费调用记成 0。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @returns {void}
 */
function settleAttempt(env, ctx) {
  if (env.requestId === null || env.settled) return;
  const partial = env.observedContent || env.observedReasoning
    ? estimateUsage(ctx.messages, env.observedContent, env.observedReasoning, env.rf)
    : null;
  ctx.accounting?.settle(env.requestId, {
    status: settleStatus(env, ctx), usage: env.resultUsage || normalizeUsage(env.rawUsage, partial, true),
    httpStatus: env.httpStatus, errorCode: env.succeeded ? null : env.failureCode,
  });
  env.settled = true;
}

/**
 * 判定本次尝试是否因绝对截止时间到点而失败
 *
 * 约定：截止时间不是有限数时不判超时；已到点，或尝试作用域因同一截止时间被中止，都算超时。
 * 超时语义优先于服务商错误上报，便于上层区分"等太久"与"对方报错"。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @returns {boolean} 是否已到截止时间
 */
function isDeadlineExpired(env, ctx) {
  if (!Number.isFinite(ctx.deadlineAt)) return false;
  return Date.now() >= ctx.deadlineAt || (env.attemptScope.signal.aborted && env.attemptDeadline === ctx.deadlineAt);
}

/**
 * 失败收尾：定错误码、结算审计、按语义抛出
 *
 * 约定：失败码只接受 `LLM_*` 形态（其余归一为 LLM_REQUEST_FAILED），供审计与统计使用；
 * 抛出优先级为"外部中止 → 超时 → 尝试作用域被中止 → 原错误"，前三种都换成统一语义的错误对象，
 * 其余**原样抛出**（不包装、不改 message），上层据此分类退避与致命。
 *
 * @param {object} env - 尝试环境
 * @param {object} ctx - 静态请求上下文
 * @param {Error} err - 本次尝试抛出的原始错误
 * @returns {never} 不返回：总是抛出
 */
function failAttempt(env, ctx, err) {
  env.failureCode = failureCodeOf(env, ctx, err);
  settleAttempt(env, ctx);
  if (ctx.scope.signal.aborted) throw abortReason(ctx.scope.signal);
  if (isDeadlineExpired(env, ctx)) throw deadlineError();
  if (env.attemptScope.signal.aborted) throw abortReason(env.attemptScope.signal);
  throw err;
}

/**
 * 归一化失败错误码（供审计与统计）
 *
 * 约定：只接受 `LLM_*` 形态的码（取消、超时、协议回退等自研码），其余一律归一为 LLM_REQUEST_FAILED；
 * 取值优先看调用方作用域的中止原因，其次本次尝试作用域，最后才看原始错误——这样"被取消"与"服务商报错"
 * 在账本上不会混为一谈，也不会让任意运行时错误码污染统计口径。
 *
 * @param {object} env - 尝试环境（取本次尝试作用域的中止原因）
 * @param {object} ctx - 静态请求上下文（取调用方作用域的中止原因）
 * @param {Error} err - 本次尝试抛出的原始错误
 * @returns {string} 归一化后的失败码
 */
function failureCodeOf(env, ctx, err) {
  const code = ctx.scope.signal.reason?.code || env.attemptScope.signal.reason?.code || err.code;
  return /^LLM_[A-Z_0-9]{1,40}$/.test(code || '') ? code : 'LLM_REQUEST_FAILED';
}

/**
 * 抛出致命错误（配额／鉴权／策略类，重试无意义）
 *
 * 约定：是否致命完全由 `classifyFailure` 判定，本函数不改写分类；传了状态码才在错误上附带 `status`
 * （供上层展示与暂停判定），不传则不产生该字段，保持与原实现一致的字段集合。
 *
 * @param {object} cls - 分类结果
 * @param {number} [status] - HTTP 状态码（部分调用点需要）
 * @returns {never} 不返回：总是抛出
 */
function throwFatal(cls, status) {
  const fatal = new LlmFatalError(cls);
  if (status !== undefined) fatal.status = status;
  throw fatal;
}

/**
 * 抛出普通（可重试或不可重试）失败错误
 *
 * 约定：`retryable`／`retryAfterMs`（服务商给的等待时长）／`rateLimited` 一律照抄分类结果，
 * 本函数不新增任何重试判断；只有传了状态码的调用点才带 `status` 字段。文案由调用点给出，
 * 以便区分失败来源（HTTP 状态、流式错误、响应体错误）。
 *
 * @param {object} cls - 分类结果
 * @param {string} message - 面向日志与用户的错误信息
 * @param {number} [status] - HTTP 状态码（非 2xx 的调用点需要）
 * @returns {never} 不返回：总是抛出
 */
function throwRetryable(cls, message, status) {
  const err = new Error(message);
  err.retryable = cls.retryable;
  if (status !== undefined) err.status = status;
  err.retryAfterMs = cls.retryAfterMs;
  err.rateLimited = !!cls.rateLimited;
  throw err;
}

module.exports = {
  performAttempt,
};
