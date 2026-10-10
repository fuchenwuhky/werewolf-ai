/**
 * llm.js — OpenAI 兼容聊天客户端（零依赖，内置 fetch）
 *
 * 核心特性：
 * - 单并发调优：所有请求经 scheduler 串行泳道发出（1 Key = 1 并发）
 * - 流式通信：stream:true + SSE 增量解析，实时打字机动画
 * - 错误分类与退避：瞬时限流退避重试 / 配额与套餐致命错误交由上层暂停对局
 * - 自动重试与降档：软超时降档、思考耗尽预算放大、协议不支持自适应回退
 * - 遥测数据：prompt/cached/completion tokens、延迟、TTFT、重试次数
 *
 * 职责边界：本文件决定"发几次、隔多久、什么时候放弃"；单次物理请求的组装与发送在 llm-attempt.js。
 * 重试次数、退避序列、超时与 token 上限直接等于费用，任何调整都必须先过批准。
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
 *
 * 本函数只做三件事：把调用参数整理成一份调用计划、把作业交给调度器泳道排队、结束后关闭请求作用域。
 * 真正的作业内容（取 Key、重试循环、失败分类与退避）在 createJob 与 handleAttemptFailure 里。
 *
 * @param {object} cfg - 全局或玩家模型配置
 * @param {Array<object>} messages - 聊天上下文消息（原样发给模型，不做任何改写）
 * @param {object} [opts={}] - 调用可选参数（日志、超时、预算、优先级、流式回调等）
 * @returns {Promise<object>} 完成后的决策包
 */
async function chatCompletion(cfg, messages, opts = {}) {
  const plan = createCallPlan(cfg, messages, opts);
  try {
    return await plan.scope.run(plan.lane.enqueue(createJob(plan), {
      priority: plan.priority, label: plan.label, signal: plan.scope.signal,
    }));
  } finally {
    plan.scope.close();
  }
}

/**
 * 解析一次调用实际生效的端点、模型、重试次数、超时与输出上限，并取回自适应能力句柄
 *
 * 约定：调用方显式传入的值优先于配置值，两者都缺省时沿用既有默认（重试 3 次、超时 120 秒、
 * 输出 16000 tokens）；同时按"端点+模型"取得流式／结构化／思考参数的自适应级别供本次请求复用。
 * 请求体相关的原始开关（思考档位、流式、增量回调、结构化格式）原样带上，判定留给后续步骤。
 *
 * @param {object} cfg - 模型配置
 * @param {object} opts - 调用可选参数
 * @returns {object} 生效设置（含透传的请求开关）
 */
function resolveCallSettings(cfg, opts) {
  const endpoint = buildEndpoint(cfg.baseUrl);
  const useModel = opts.model || cfg.model;
  const capability = capabilities.acquire(cfg, endpoint, useModel);
  const maxRetries = opts.retries != null ? opts.retries : (cfg.retries != null ? cfg.retries : 3);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : (cfg.timeoutMs || 120000);
  const baseMaxTokens = opts.maxTokens || cfg.maxTokens || 16000;
  const escalationCap = Number(opts.hardCap) > 0 ? Math.max(Number(opts.hardCap), baseMaxTokens) : HARD_OUTPUT_CAP;
  return {
    endpoint, useModel, capability, maxRetries, timeoutMs, baseMaxTokens, escalationCap,
    effort: opts.effort, stream: opts.stream, onDelta: opts.onDelta, responseFormat: opts.responseFormat,
  };
}

/**
 * 请求发出前的中止检查
 *
 * 约定：调用方已经中止时**不发出请求**（失败关闭，避免产生任何费用），抛出带 aborted 标记的错误；
 * 该标记供上层区分"没花钱的取消"与真实失败。
 *
 * @param {AbortSignal|undefined} signal - 外部中止信号
 * @returns {void} 不返回：已中止时抛出
 */
function assertCallNotAborted(signal) {
  if (signal && signal.aborted) {
    const err = new Error('对局已终止，请求未发出');
    err.aborted = true;
    throw err;
  }
}

/**
 * 组装发往模型的请求体与本次调用的输出策略
 *
 * 约定：请求体的字段集合与取值规则属于对外协议——model 取生效模型、messages 原样透传、
 * temperature 缺省 0.8、max_tokens 取生效输出上限，不得增删字段；流式只在显式允许且调用方
 * 提供了增量回调时开启；结构化输出策略为 off 时不附加 response_format，为 json_schema 时强制附加。
 *
 * @param {object} cfg - 模型配置
 * @param {Array<object>} messages - 聊天上下文消息
 * @param {object} plan - 生效设置（含 useModel/baseMaxTokens/effort/stream/onDelta/responseFormat）
 * @returns {object} 请求体与输出策略
 */
function buildRequestPlan(cfg, messages, plan) {
  const body = {
    model: plan.useModel,
    messages,
    temperature: cfg.temperature != null ? cfg.temperature : 0.8,
    max_tokens: plan.baseMaxTokens,
  };
  const structPolicy = cfg.structuredOutput || 'auto';
  return {
    body,
    eff: plan.effort != null ? plan.effort : cfg.reasoningEffort,
    wantStream: (plan.stream != null ? !!plan.stream : cfg.stream !== false) && typeof plan.onDelta === 'function',
    structForced: structPolicy === 'json_schema',
    structEnabled: structPolicy !== 'off' && !!plan.responseFormat,
  };
}

/**
 * 依据上下文窗口预算收紧本次调用的输出上限
 *
 * 约定：候选窗口取配置与调用级两处的较小值，只采纳有限正数（非法或未配置一律忽略，避免把
 * "没配"误当成 0）；没有可用窗口时输出上限不变；窗口连基础输出都装不下时直接抛上下文预算错误，
 * 而不是发出一个注定被截断的请求（失败关闭，不花冤枉钱）。
 *
 * @param {object} cfg - 模型配置
 * @param {Array<object>} messages - 聊天上下文消息
 * @param {object} plan - 生效设置（含 baseMaxTokens/escalationCap/structEnabled/responseFormat）
 * @param {object} opts - 调用可选参数（取调用级 contextBudget）
 * @returns {number} 收紧后的输出上限
 */
function resolveEscalationCap(cfg, messages, plan, opts) {
  const windows = [cfg.contextBudget, opts.contextBudget]
    .map(Number)
    // 窗口过滤器：只保留有限正数，其余（undefined／NaN／0／负数）一律不参与收紧
    .filter(value => Number.isFinite(value) && value > 0);
  const window = windows.length ? Math.min(...windows) : Infinity;
  if (!Number.isFinite(window)) return plan.escalationCap;
  const input = requestWindow.messageTokens(messages) + requestWindow.schemaTokens(plan.structEnabled ? plan.responseFormat : null);
  const room = Math.floor(window - input - requestWindow.safetyTokens(window));
  if (plan.baseMaxTokens > room) throw requestWindow.contextBudgetError();
  return Math.min(plan.escalationCap, room);
}

/**
 * 准备并发泳道与请求作用域
 *
 * 约定：只有使用默认调度器时才改写它的泳道池（调用方自带的调度器由调用方自己配置）；
 * 泳道池按"键数／每键通道数／单键上限／自适应开关"设置，用来守住 1 Key = 1 并发的费用约束。
 * 作用域承载外部中止信号与绝对截止时间，供作业内部反复检查；标签缺省为 chat。
 *
 * @param {object} cfg - 模型配置
 * @param {object} plan - 调用计划（读 meta.label）
 * @param {object} opts - 调用可选参数（取 scheduler/signal/deadlineAt）
 * @returns {object} 泳道、Key 列表、标签与请求作用域
 */
function prepareLane(cfg, plan, opts) {
  const lane = opts.scheduler || defaultScheduler;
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
  const scope = requestScope({ signal: opts.signal, deadlineAt: opts.deadlineAt });
  return { lane, apiKeys, label: plan.meta.label || 'chat', scope };
}

/**
 * 构造进度上报器
 *
 * 约定：请求次数预算已耗尽时静默丢弃上报（不再提示"还会重试"）；调用方回调抛错一律吞掉，
 * 上报失败不得影响决策主流程。启用请求预算时 attempt 按剩余次数折算，保证进度与预算一致。
 *
 * @param {object} plan - 调用计划（读 requestBudget/onStatus）
 * @returns {(info: object) => void} 上报函数
 */
function makeStatusReporter(plan) {
  // 上报入口：预算耗尽直接返回；回调异常不外抛
  return (info) => {
    if (plan.requestBudget && plan.requestBudget.remaining <= 0) return;
    if (typeof plan.onStatus === 'function') {
      try {
        plan.onStatus({ ...info, attempt: plan.requestBudget ? 4 - plan.requestBudget.remaining : info.attempt });
      } catch (_) {}
    }
  };
}

/**
 * 汇总一次调用所需的全部状态
 *
 * 约定：计划对象同时充当作业的闭包环境，作业与其错误处理只依赖它，不再逐项传参；
 * 缺省值与既有调用契约一致（meta 缺省为空对象、优先级缺省为决策级）。步骤顺序也是约定的一部分：
 * 先解析生效设置、归一 meta 并做中止检查，再组装请求体、收紧输出上限、准备泳道与作用域，
 * 最后挂上进度上报器。
 *
 * @param {object} cfg - 模型配置
 * @param {Array<object>} messages - 聊天上下文消息
 * @param {object} opts - 调用可选参数
 * @returns {object} 调用计划
 */
function createCallPlan(cfg, messages, opts) {
  const plan = resolveCallSettings(cfg, opts);
  plan.meta = opts.meta === undefined ? {} : opts.meta;
  assertCallNotAborted(opts.signal);
  Object.assign(plan, buildRequestPlan(cfg, messages, plan));
  plan.escalationCap = resolveEscalationCap(cfg, messages, plan, opts);
  Object.assign(plan, prepareLane(cfg, plan, opts), {
    cfg, messages,
    logger: opts.logger, accounting: opts.accounting, requestBudget: opts.requestBudget,
    signal: opts.signal, deadlineAt: opts.deadlineAt, onDelta: opts.onDelta, onStart: opts.onStart,
    onStatus: opts.onStatus,
    priority: opts.priority != null ? opts.priority : PRIORITY.decision,
  });
  plan.status = makeStatusReporter(plan);
  return plan;
}

/**
 * 构造泳道内实际执行的作业函数
 *
 * 约定：同一 slot 复用同一把 API Key；进入后先检查作用域与外部中止，再在重试预算内反复发起
 * 单次请求（物理请求由 llm-attempt.js 执行）。每次失败交给 handleAttemptFailure 判定是继续、
 * 降档还是放弃；成功即回报调度器并返回结果包，重试耗尽则抛出最后一次错误（从未失败时用兜底文案）。
 *
 * @param {object} plan - 调用计划
 * @returns {(slot?: number) => Promise<object>} 作业函数
 */
function createJob(plan) {
  // 作业本体：循环内的 catch 只决定"是否继续"，任何抛出都会终止本次决策
  return async (slot = 0) => {
    const apiKey = beginJob(plan, slot);
    const state = newJobState(plan.baseMaxTokens, plan.eff);
    // 静态请求上下文：计划本身已含 llm-attempt 需要的全部字段，只补本次的 Key 与自适应能力句柄
    const ctx = { ...plan, apiKey, capabilities };
    while (state.attempts <= plan.maxRetries) {
      plan.scope.check();
      // 请求次数预算耗尽：费用上限类致命错误，不重试也不降档，直接结束本次决策
      if (plan.requestBudget && plan.requestBudget.remaining <= 0) throw attemptsLimitError();
      state.attempts++;
      try {
        const out = await performAttempt(ctx, state);
        plan.lane.noteSuccess(slot);
        return out;
      } catch (err) {
        if (!(await handleAttemptFailure(err, plan, state, slot))) break;
      }
    }
    throw state.lastErr || new Error('LLM 调用失败');
  };
}

/**
 * 作业入口：取本次使用的 API Key、通知调用方已开工、确认尚未中止
 *
 * 约定：Key 按 slot 夹紧到最后一枚（超出键数的 slot 复用末位 Key），没有配置 Key 列表时
 * 回落到配置里的单个 apiKey；开工通知抛错一律吞掉，不得让上报失败打断决策；
 * 外部已中止时抛出带 aborted 标记的错误，请求不发出（失败关闭）。
 *
 * @param {object} plan - 调用计划（读 scope/apiKeys/cfg/onStart/signal）
 * @param {number} slot - 调度器分配的并发槽位
 * @returns {string|undefined} 本次使用的 API Key
 */
function beginJob(plan, slot) {
  plan.scope.check();
  const apiKey = plan.apiKeys.length ? plan.apiKeys[Math.min(slot, plan.apiKeys.length - 1)] : plan.cfg.apiKey;
  if (typeof plan.onStart === 'function') {
    try { plan.onStart(slot); } catch (_) {}
  }
  if (plan.signal && plan.signal.aborted) {
    const err = new Error('对局已终止，请求取消');
    err.aborted = true;
    throw err;
  }
  return apiKey;
}

/**
 * 建立跨尝试共享的可变状态
 *
 * 约定：attempts 记逻辑尝试次数（协议回退会把它回退一次），tokenBudget 与 curEffort 是本次
 * 尝试实际发给模型的输出预算与思考档位，各降档标记保证同类自适应降档在一次调用内至多发生一次；
 * lastErr 保存最后一次失败，供重试耗尽后抛出。
 *
 * @param {number} tokenBudget - 初始输出预算
 * @param {string|undefined} curEffort - 初始思考档位
 * @returns {object} 可变状态
 */
function newJobState(tokenBudget, curEffort) {
  return {
    attempts: 0, tokenBudget, curEffort,
    downgraded: false, streamDown: 0, structDown: 0, effortDown: 0, maxTokensDown: 0,
    physicalAttempts: 0, fallbackNext: false, usageEstimatedWarned: false, lastErr: null,
  };
}

/** 请求次数预算耗尽的致命错误：带 LLM_ATTEMPTS 码且标记不可重试，上层据此直接结束本次决策 */
function attemptsLimitError() {
  const err = new Error('本次 AI 决策已达到请求次数上限');
  err.code = 'LLM_ATTEMPTS';
  err.retryable = false;
  return err;
}

/**
 * 处理一次请求失败
 *
 * 约定：先判"已中止／已过截止时间"这类不可重试的终止条件（直接抛出，终止本次决策），
 * 再按软超时降档与可重试判定决定继续还是放弃。错误分类、退避时长与放弃条件都是既有约定
 * （逐例即行为），不得在此新增或减少任何判定。
 *
 * @param {Error} err - 本次请求抛出的错误
 * @param {object} plan - 调用计划
 * @param {object} state - 跨尝试可变状态
 * @param {number} slot - 并发槽位（用于限流回报）
 * @returns {Promise<boolean>} true = 继续下一次尝试；false = 放弃，由调用方抛出最后一次错误
 */
async function handleAttemptFailure(err, plan, state, slot) {
  assertAttemptNotTerminated(plan);
  state.lastErr = err;
  const flags = classifyAttemptFailure(err, plan.signal);
  if (!flags.externalAbort && err.rateLimited) plan.lane.noteRateLimited(slot);
  if (shouldDowngradeOnTimeout(flags.timedOut, state, plan.maxRetries)) {
    downgradeOnTimeout(plan, state);
    return true;
  }
  logAttemptFailure(plan, state, err, flags);
  if (flags.externalAbort) return abortFailure(state);
  if (!flags.retryable || state.attempts > plan.maxRetries) return false;
  plan.status({ status: 'retrying', attempt: state.attempts + 1 });
  await waitForRetry(err, plan, state);
  return true;
}

/**
 * 检查本次调用是否已经终止
 *
 * 约定：外部作用域被中止时抛出中止原因；已过绝对截止时间时抛出截止时间错误。两者都属于
 * 不可重试的终止条件，优先于任何服务商错误上报，便于上层区分"等太久"与"对方报错"。
 *
 * @param {object} plan - 调用计划（读 scope/deadlineAt）
 * @returns {void} 不返回：已终止时抛出
 */
function assertAttemptNotTerminated(plan) {
  if (plan.scope.signal.aborted) throw abortReason(plan.scope.signal);
  if (Number.isFinite(plan.deadlineAt) && Date.now() >= plan.deadlineAt) throw deadlineError();
}

/**
 * 判定一次失败的性质
 *
 * 约定（即行为，逐例不得改动）：外部中止优先于一切，且不算可重试；软超时（含 AbortError）
 * 在错误对象上打 timedOut 标记并视为可重试；网络层 TypeError 同样按可重试处理；
 * 其余以错误自带的 retryable 为准（由 llm-error.js 的分类给出）。
 *
 * @param {Error} err - 本次请求抛出的错误
 * @param {AbortSignal|undefined} signal - 外部中止信号
 * @returns {{externalAbort: boolean, timedOut: boolean, retryable: boolean}} 失败性质
 */
function classifyAttemptFailure(err, signal) {
  const externalAbort = !!(signal && signal.aborted);
  const timedOut = !externalAbort && (err.timedOut || err.name === 'AbortError');
  if (timedOut) err.timedOut = true;
  return {
    externalAbort, timedOut,
    retryable: !externalAbort && (err.retryable || timedOut || err.name === 'TypeError'),
  };
}

/**
 * 判定是否走"软超时降档重试"
 *
 * 约定：只有确实超时、本次调用尚未降过档、且还有重试余额时才成立；降档每次调用至多一次，
 * 避免反复压缩预算把请求推向更容易失败的方向。
 *
 * @param {boolean} timedOut - 本次是否判定为软超时
 * @param {object} state - 跨尝试可变状态
 * @param {number} maxRetries - 本次调用的重试上限
 * @returns {boolean} 是否降档
 */
function shouldDowngradeOnTimeout(timedOut, state, maxRetries) {
  return timedOut && !state.downgraded && state.attempts <= maxRetries;
}

/**
 * 执行软超时降档并上报"重试中"
 *
 * 约定：思考档位下调一级，输出预算压到基础值的 60%（下限 800，上限为本次生效硬上限），
 * 并标记已降档。降档比例、日志文案与重试上报都是既有约定，不得调整——它们直接改变后续请求的花费。
 *
 * @param {object} plan - 调用计划（读 useModel/baseMaxTokens/escalationCap/logger/label/timeoutMs/meta）
 * @param {object} state - 跨尝试可变状态
 * @returns {void}
 */
function downgradeOnTimeout(plan, state) {
  state.downgraded = true;
  const fromEffort = state.curEffort;
  state.curEffort = lowerEffort(plan.useModel, state.curEffort);
  state.tokenBudget = Math.min(Math.max(Math.round(plan.baseMaxTokens * 0.6), 800), plan.escalationCap);
  if (plan.logger) {
    plan.logger.warn('llm', `${plan.label} 请求超时（${Math.round(plan.timeoutMs / 1000)}s）→ 降档重试（effort ${fromEffort || '默认'}→${state.curEffort}，预算→${state.tokenBudget}）`, {
      task: plan.meta.task, seat: plan.meta.seat,
    });
  }
  plan.status({ status: 'retrying', attempt: state.attempts + 1 });
}

/**
 * 记录一次失败
 *
 * 约定：外部中止、超时与普通错误各有固定文案（超时文案带秒数），retryable 字段一并上报供排查；
 * 没有日志器时静默跳过，日志内容不得改动。
 *
 * @param {object} plan - 调用计划（读 logger/label/timeoutMs/meta）
 * @param {object} state - 跨尝试可变状态（读 attempts）
 * @param {Error} err - 本次请求抛出的错误
 * @param {object} flags - 失败性质（externalAbort/retryable）
 * @returns {void}
 */
function logAttemptFailure(plan, state, err, flags) {
  if (!plan.logger) return;
  const msg = flags.externalAbort ? '对局已终止，请求被中止'
    : err.name === 'AbortError' ? `请求超时（${Math.round(plan.timeoutMs / 1000)}s，思考/生成未完成被中止）` : err.message;
  plan.logger.warn('llm', `${plan.label} 第${state.attempts}次失败：${msg}`, {
    task: plan.meta.task, seat: plan.meta.seat, retryable: flags.retryable,
  });
}

/** 外部中止的收尾：把最后一次错误替换为带 aborted 标记的终止错误，并指示调用方停止重试 */
function abortFailure(state) {
  state.lastErr = new Error('对局已终止，请求被中止');
  state.lastErr.aborted = true;
  return false;
}

/**
 * 退避等待后重试
 *
 * 约定：复用连接失效（stale socket）先计入连接错误统计并按需告警一次，并与显式 noBackoff 一样
 * 跳过等待立即重试；退避时长一律由 backoffMs 依据尝试次数与 Retry-After 给出，不得在此另行加码；
 * 等待过程可被作用域中止立刻打断。
 *
 * @param {Error} err - 本次请求抛出的错误
 * @param {object} plan - 调用计划（读 logger/label/meta/scope）
 * @param {object} state - 跨尝试可变状态（读 attempts）
 * @returns {Promise<void>}
 */
async function waitForRetry(err, plan, state) {
  const stale = isStaleSocketError(err);
  if (stale) {
    const { shouldWarn, errno } = recordConnError(err);
    if (plan.logger && shouldWarn) {
      plan.logger.warn('llm', `${plan.label} 复用连接已失效（${errno}）→ 立即重试。若频繁出现，可在设置中关闭 keep-alive（Connection: close 模式）`, { task: plan.meta.task, seat: plan.meta.seat });
    }
  }
  if (err.noBackoff) return;
  const waitMs = backoffMs({ attempt: state.attempts, retryAfterMs: err.retryAfterMs, noBackoff: stale || !!err.noBackoff });
  if (waitMs > 0) await wait(waitMs, plan.scope.signal);
}

/**
 * 测试设置页配置的连通性
 *
 * 约定：只发一次请求且不重试（temperature 0、输出上限与硬上限都锁在 1024、请求预算 1 次），
 * 避免一次"测试连接"变成多次付费调用；回复为空视为配置有误（base_url/model/apiKey 很可能不对），
 * 不盲目重试；中止与截止时间属于取消，原样抛出交由上层处置。
 *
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
        logger, meta: { label: '连接测试' }, stream: false, signal, deadlineAt, scheduler,
        effort: 'low', maxTokens: 1024, hardCap: 1024, requestBudget: { remaining: 1 }, accounting,
      });
    const reply = (out.content || '').trim();
    if (!reply) {
      return { ok: false, latencyMs: Date.now() - t0, error: '接口返回了空内容：base_url/model/apiKey 很可能配置不对' };
    }
    return { ok: true, latencyMs: Date.now() - t0, reply: reply.slice(0, 50), usage: out.usage };
  } catch (err) {
    return connectivityFailure(err, signal, t0);
  }
}

/**
 * 把连接测试的失败映射成结果对象
 *
 * 约定：外部中止与截止时间到点属于"取消"而非"配置错误"，原样抛出交给上层；输出上限与上下文
 * 预算两类各带专用错误码，便于设置页给出针对性提示（都表示"没拿到可用回复"，不是网络故障）；
 * 其余按错误文本截断 500 字符上报。
 *
 * @param {Error} err - chatCompletion 抛出的错误
 * @param {AbortSignal|undefined} signal - 外部中止信号
 * @param {number} t0 - 开始时刻（毫秒），用于计算耗时
 * @returns {object} 失败结果对象
 */
function connectivityFailure(err, signal, t0) {
  if (signal?.aborted || err.code === 'LLM_DEADLINE') throw err;
  if (err.code === 'LLM_OUTPUT_LIMIT') {
    return { ok: false, latencyMs: Date.now() - t0, errorCode: 'MODEL_TEST_OUTPUT_LIMIT',
      error: 'The provider responded, but the bounded diagnostic produced no usable reply.' };
  }
  if (err.code === 'LLM_CONTEXT_BUDGET') {
    return { ok: false, latencyMs: Date.now() - t0, errorCode: 'MODEL_CONTEXT_BUDGET',
      error: 'The local context budget is too small. No provider request was sent.' };
  }
  return { ok: false, latencyMs: Date.now() - t0, error: String(err.message || err).slice(0, 500) };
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
