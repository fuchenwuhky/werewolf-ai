/**
 * llm.js — OpenAI 兼容聊天客户端（零依赖，内置 fetch）
 * - 单并发：所有请求经 scheduler 的唯一串行通道发出（1 Key = 1 并发）
 * - 流式：stream:true + SSE 增量解析（大幅降低"感知延迟"，同一条请求零额外并发）
 * - 错误分类：瞬时限流退避重试 / 配额与套餐致命（交由上层暂停对局）
 * - 自动重试（网络错误/429/5xx）、思考耗尽预算翻倍
 * - 遥测：prompt/cached/completion tokens、延迟、TTFT、重试次数
 */
'use strict';
const { scheduler: defaultScheduler, PRIORITY } = require('./scheduler');
const { LlmFatalError } = require('../errors');
const { parseApiKeys, perKeyChannels } = require('../config');
const { requestScope, abortReason, deadlineError, withSignal, wait } = require('../request-scope');
const { ProviderCapabilities } = require('./provider-capabilities');
const requestWindow = require('./request-budget');
const { estimateTokens } = require('./tokens');

function buildEndpoint(baseUrl) {
  let u = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//.test(u)) u = 'https://' + u;
  if (u.endsWith('/chat/completions')) return u;
  return u + '/chat/completions';
}

/** Cline 等网关将非流式 completion 放入成功响应的 data 中；错误体仍交给原错误分类。 */
function completionBody(body) {
  if (body && body.success === true && !body.error && !Array.isArray(body.choices)
    && body.data && Array.isArray(body.data.choices)) return body.data;
  return body;
}

// DeepSeek minimal 与 low 是同一档；低档失败时真正关闭思考才是有效的轻量补救。
const isDeepSeek = model => /deepseek/i.test(String(model));
function lowerEffort(model, effort) {
  if (!isDeepSeek(model)) return 'minimal';
  return ['high', 'medium', 'xhigh', 'max', 'ultra'].includes(effort) ? 'low' : 'none';
}
function applyEffort(payload, model, effort, capability) {
  if (capability?.effort === 'off') {
    delete payload.reasoning_effort;
    delete payload.thinking;
  } else {
    if (effort) payload.reasoning_effort = effort;
    else delete payload.reasoning_effort;
    if (isDeepSeek(model)) {
      if (effort === 'minimal') payload.reasoning_effort = 'low';
      if (effort === 'none') payload.thinking = { type: 'disabled' };
    }
  }
  if (capability?.maxTokensField === 'max_completion_tokens' && payload.max_tokens != null) {
    payload.max_completion_tokens = payload.max_tokens;
    delete payload.max_tokens;
  }
}

// 思考模型的 reasoning 计入输出上限：截断时预算 ×4 连续放大，直到此硬上限
const HARD_OUTPUT_CAP = 32768;

// ---------- 支持级别按 endpoint + 实际模型 + 配置版本隔离，永不全局降级 ----------
// 'usage'：stream + stream_options.include_usage（拿得到 token 用量）
// 'plain'：stream 但不带 stream_options（用量改为估算）
// 'off'  ：服务商不支持流式 → 退回非流式
const capabilities = new ProviderCapabilities();
/** 测试用：重置自适应级别 */
function resetStreamMode() { capabilities.reset('stream'); }
function currentStreamMode(cfg = {}, model = cfg.model) { return capabilities.current('stream', cfg, buildEndpoint(cfg.baseUrl), model); }

// ---------- 结构化输出级别（同样自适应） ----------
// 'json_schema'：服务商支持严格 Schema（target 用 enum 约束，非法目标在结构上就不可能）
// 'json_object'：只保证是合法 JSON，语义约束仍靠提示词 + 事后校验
// 'off'        ：服务商不支持 response_format → 纯提示词模式
function resetStructuredMode() { capabilities.reset('structured'); }
function currentStructuredMode(cfg = {}, model = cfg.model) { return capabilities.current('structured', cfg, buildEndpoint(cfg.baseUrl), model); }

// ---------- 思考能力级别（同样自适应） ----------
// 'supported'：服务商端点支持 reasoning_effort 或 thinking 参数
// 'off'      ：服务商端点不支持思考参数 → 下发时不带 reasoning_effort 与 thinking
function resetEffortMode() { capabilities.reset('effort'); }
function currentEffortMode(cfg = {}, model = cfg.model) { return capabilities.current('effort', cfg, buildEndpoint(cfg.baseUrl), model); }

/** Only parameter-specific evidence may disable a capability; invalid prompts/auth do not. */
function rejectedFeature(text, useStream, rf, hasEffort = false) {
  const business = parseBusinessError(text);
  let parameter = '';
  try { parameter = String(JSON.parse(text)?.error?.param || '').toLowerCase(); } catch (_) { /* Plain-text gateways. */ }
  if (parameter) {
    if (rf && /^(?:response_format|json_schema|json_object)(?:\.|$)/.test(parameter)) return 'structured';
    if (useStream && /^stream(?:_options)?(?:\.|$)/.test(parameter)) return 'stream';
    if (hasEffort && /^(?:reasoning_effort|thinking)(?:\.|$)/.test(parameter)) return 'effort';
    if (/^max_tokens(?:\.|$)/.test(parameter) && /max_completion_tokens/.test(String(business.message || text).toLowerCase())) return 'max_completion_tokens';
    return null; // A message containing an echoed schema is not a schema rejection.
  }
  const message = String(business.message || text).toLowerCase();
  if (rf && /response_format|json_schema|json_object/.test(message)) return 'structured';
  if (useStream && /stream_options|\bstream\b|streaming/.test(message)) return 'stream';
  if (hasEffort && (/reasoning_effort|unrecognized parameter: reasoning_effort|extra inputs are not permitted: reasoning_effort|unsupported parameter: reasoning_effort|\bthinking\b/.test(message))) return 'effort';
  if (/max_tokens is not supported.*max_completion_tokens|unsupported parameter: max_tokens|use max_completion_tokens/.test(message)) return 'max_completion_tokens';
  // Legacy gateways report ONLY 1214 for an invalid parameter. With one optional feature,
  // adaptation is unambiguous; with both features or any other message, fail closed.
  if (business.code === '1214' && !business.message && !useStream && rf) return 'structured';
  return null;
}

// ---------- 服务商错误分类：区分"等两秒重试"与"重试也没用" ----------
// 瞬时限流 → 退避重试（1302 已达速率限制 / 1305 模型访问量过大）
const TRANSIENT_BIZ_CODES = new Set(['1302', '1305']);
// 配额耗尽 → 重试无意义，必须暂停对局等待重置（1308 用量上限 / 1310 周月上限 / 1316~1321 各档上限 / 1113 欠费）
const QUOTA_BIZ_CODES = new Set(['1113', '1308', '1310', '1316', '1317', '1318', '1319', '1320', '1321']);
// 套餐与合规 → 需人工处理（1309 套餐到期 / 1311 未开放该模型 / 1313 使用模式不符合公平使用策略 / 1315 Key 类型不符）
const POLICY_BIZ_CODES = new Set(['1309', '1311', '1313', '1315']);

/** 从响应体里取业务错误码（兼容 {error:{code}} 与 {code} 两种形态） */
function parseBusinessError(text) {
  try {
    const j = JSON.parse(text);
    const e = j && j.error;
    if (e && typeof e === 'object' && (e.code != null || e.type != null || e.message != null)) {
      return { code: String(e.code != null ? e.code : (e.type || '')), message: String(e.message || '') };
    }
    if (j && j.code != null) return { code: String(j.code), message: String(j.message || '') };
  } catch (_) { /* 非 JSON 响应体（如网关 HTML 错误页） */ }
  return { code: '', message: '' };
}

/** 从"您的限额将在 X 重置"里提取重置时间，供前端展示 */
function parseFlushTime(message) {
  const m = String(message || '').match(/将在\s*([^，。；]+?)\s*重置/);
  return m ? m[1].trim() : null;
}

/** 尊重 Retry-After（秒数或 HTTP-date） */
function parseRetryAfter(headers) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : null;
}

/**
 * "连接在池子里放死了"这一类错误的 errno：
 * 服务端/防火墙把空闲连接掐断后，复用的那一次会被本地立刻感知为 socket 已死。
 * 这类错误**重试几乎必定立刻成功**，所以不该像限流那样退避等待——直接重试。
 */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ERR_SOCKET_CLOSED']);
let connErrorCount = 0;     // 复用连接出问题的次数（keepAlive 打开后用它判断是否该回退）
let connErrorWarned = false;

/** 取 fetch 失败的最底层 errno（undici 把真实原因放在 err.cause 里，可能嵌套一层） */
function errnoOf(err) {
  let e = err;
  for (let i = 0; i < 4 && e; i++) {
    if (e.code) return String(e.code);
    e = e.cause;
  }
  return '';
}

/** 本次失败是否属于"复用连接已死"（重试应立即进行，无需退避） */
function isStaleSocketError(err) {
  return STALE_SOCKET_CODES.has(errnoOf(err));
}

/**
 * 退避时长（纯函数，便于测试）：
 *  - 服务商给了 Retry-After 就听它的（上限 120s）
 *  - 否则平方退避 × 抖动（0.7~1.3），避免多客户端退避同步撞点
 *  - `noBackoff`（降级重试 / 死连接重试）立即返回 0
 * @param rand 注入随机源，默认 Math.random（测试用）
 */
function backoffMs({ attempt, retryAfterMs = null, noBackoff = false, rand = Math.random }) {
  if (noBackoff) return 0;
  if (retryAfterMs != null) return Math.min(retryAfterMs, 120000);
  const base = 800 * attempt * attempt; // 0.8s, 3.2s
  return Math.round(base * (0.7 + rand() * 0.6));
}

/**
 * 把一次失败翻译成处置决定。
 * @returns {{retryable:boolean, fatal:boolean, kind?:string, code:string, message:string,
 *            nextFlushTime?:string|null, retryAfterMs?:number|null}}
 */
function classifyFailure(status, text, headers) {
  const biz = parseBusinessError(text);
  const code = biz.code;
  if (QUOTA_BIZ_CODES.has(code)) {
    return {
      retryable: false, fatal: true, kind: 'quota', code,
      message: biz.message || `账户配额已用尽（业务码 ${code}）`,
      nextFlushTime: parseFlushTime(biz.message),
    };
  }
  if (POLICY_BIZ_CODES.has(code)) {
    return {
      retryable: false, fatal: true, kind: 'policy', code,
      message: biz.message || `套餐/权限受限（业务码 ${code}）`,
      nextFlushTime: null,
    };
  }
  if (TRANSIENT_BIZ_CODES.has(code)) {
    return {
      retryable: true, fatal: false, code, rateLimited: true,
      message: biz.message || `触发速率限制（业务码 ${code}）`,
      retryAfterMs: parseRetryAfter(headers),
    };
  }
  // 鉴权失败：配置问题，重试无意义，也不该降级成烂棋
  if (status === 401 || status === 403) {
    return {
      retryable: false, fatal: true, kind: 'policy', code,
      message: biz.message || `鉴权/权限失败（HTTP ${status}），请检查 API Key 与模型权限`,
      nextFlushTime: null,
    };
  }
  return {
    retryable: status === 429 || status >= 500, fatal: false, code,
    // 429 是"并发/速率超额"的明确信号 → 交给调度器做乘性回退（把该 Key 的泳道数砍半）
    rateLimited: status === 429,
    message: biz.message || `HTTP ${status}`,
    retryAfterMs: parseRetryAfter(headers),
  };
}

// ---------- 用量归一化 ----------
function normalizeUsage(u, fallback = null, incomplete = false) {
  const usage = u || {};
  const raw = {
    promptTokens: usage.prompt_tokens,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens,
    completionTokens: usage.completion_tokens,
  };
  const out = { sources: {}, estimated: false, incomplete };
  for (const field of Object.keys(raw)) {
    const value = raw[field];
    const reported = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    out[field] = reported ? value : fallback?.[field] || 0;
    out.sources[field] = reported ? 'provider' : fallback?.sources[field] || 'unknown';
    if (out.sources[field] === 'estimated') out.estimated = true;
  }
  const rTokens = usage.completion_tokens_details?.reasoning_tokens;
  if (typeof rTokens === 'number' && Number.isSafeInteger(rTokens) && rTokens >= 0) {
    out.reasoningTokens = rTokens;
  }
  // A failed/interrupted response is not a complete billing receipt, even if it
  // reported partial tokens. Keep those tokens, and mark its remaining usage unknown.
  return out;
}
function estimateUsage(messages, content, reasoning, responseFormat) {
  return {
    promptTokens: requestWindow.messageTokens(messages) + requestWindow.schemaTokens(responseFormat),
    cachedTokens: 0,
    completionTokens: estimateTokens(content) + estimateTokens(reasoning),
    sources: { promptTokens: 'estimated', cachedTokens: 'unknown', completionTokens: 'estimated' },
    estimated: true,
  };
}

/** 收尾 reasoning：空则 null，过长截断（与既有行为一致） */
function finalizeReasoning(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 6000) : null;
}

/**
 * 消费 SSE 流：逐块解析 data: 行，累积 content / reasoning_content 并回调增量。
 * @param startedAt 请求发出时刻：TTFT 必须从"发出"算起，而不是从 fetch resolve 算起
 *   （服务端可能延迟冲刷响应头，那样会把首字延迟算成 0）
 * 返回 {content, reasoning, usage, finishReason, ttftMs, error}
 */
async function consumeSse(res, onDelta, startedAt, signal, onUsage) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  let ttftMs = null;
  let errorPayload = null;
  const t0 = Number.isFinite(startedAt) ? startedAt : Date.now();
  let ended = false;
  const cancel = () => { reader.cancel(abortReason(signal)).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once:true });
  try { for (;;) {
    const { done, value } = await withSignal(reader.read(), signal);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line || line.startsWith(':')) continue;          // SSE 注释/心跳
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') { ended = true; break; }
      if (!data) continue;
      let j;
      try { j = JSON.parse(data); } catch (_) { continue; }
      if (j.usage) { usage = j.usage; if (onUsage) onUsage(usage); }
      if (j.error) { errorPayload = j.error; continue; }
      const ch = j.choices && j.choices[0];
      if (!ch) continue;
      if (ch.finish_reason) finishReason = ch.finish_reason;
      const d = ch.delta || ch.message || {};
      const dc = typeof d.content === 'string' ? d.content : '';
      const rawR = d.reasoning_content != null ? d.reasoning_content : d.reasoning;
      const dr = typeof rawR === 'string' ? rawR : '';
      if (dc || dr) {
        if (ttftMs == null) ttftMs = Date.now() - t0;
        content += dc;
        reasoning += dr;
        if (onDelta) { try { onDelta({ content: dc, reasoning: dr }); } catch (_) { /* 回调异常不得影响请求 */ } }
      }
    }
    if (ended) break;
  } } finally {
    signal?.removeEventListener('abort', cancel);
    if (ended) reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch (_) { /* abort 时尚有被取消的 read */ }
  }
  return { content, reasoning, usage, finishReason, ttftMs, error: errorPayload };
}

/**
 * @param {object} opts {logger, meta, effort, maxTokens, signal, priority, scheduler, onDelta, stream}
 *   - effort/maxTokens：单次调用级覆盖（如按任务分层思考强度），缺省回落 cfg
 *   - signal：外部中止信号（终止对局时立即中断在途请求，不重试）
 *   - priority：队列优先级（PRIORITY.decision/reflection/lesson），缺省 decision
 *   - scheduler：覆盖默认单例（测试用）
 *   - onDelta：流式增量回调 {content, reasoning}（不传则整段返回；传了才真正开启流式）
 *   - stream：强制开关流式（缺省 cfg.stream !== false）
 *   - hardCap：思考耗尽时"预算翻倍"的上限（缺省 32768）；不设它则 maxTokens 形同虚设
 *   - responseFormat：结构化输出约束（schemas.schemaFor 产出）；是否真正下发由
 *     cfg.structuredOutput 与本 endpoint/model/config 的自适应级别决定
 * @returns {content, reasoning, usage, latencyMs, ttftMs, attempts, streamed}
 */
async function chatCompletion(cfg, messages, { logger, meta = {}, effort, maxTokens, model, timeoutMs: callTimeoutMs, signal, deadlineAt, requestBudget, contextBudget, retries, priority, scheduler: sched, onDelta, onStart, onStatus, stream, hardCap, responseFormat, accounting } = {}) {
  const endpoint = buildEndpoint(cfg.baseUrl);
  // 分层模型（A2）：调用方可为快速任务指定更小的模型，缺省回落 cfg.model
  const useModel = model || cfg.model;
  const capability = capabilities.acquire(cfg, endpoint, useModel);
  const maxRetries = retries != null ? retries : cfg.retries != null ? cfg.retries : 3;
  // 分任务软超时（A3）：调用方可按任务压死上限。360s 的 cfg.timeoutMs 只作兜底 ——
  // 过去的用法是"所有任务都可能等 6 分钟"，一次卡住的发言就能让整局看起来死掉。
  const timeoutMs = Number(callTimeoutMs) > 0 ? Number(callTimeoutMs) : (cfg.timeoutMs || 120000);
  const baseMaxTokens = maxTokens || cfg.maxTokens || 16000;
  // 预算翻倍的硬上限：调用方可按任务档位压低（结构化决策不需要 32k 的思考空间）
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
  applyEffort(body, useModel, eff, capability);
  const status = info => {
    if (requestBudget && requestBudget.remaining <= 0) return;
    if (typeof onStatus === 'function') {
      try { onStatus({...info,attempt:requestBudget ? 4 - requestBudget.remaining : info.attempt}); } catch (_) {}
    }
  };

  // 只有调用方真的消费增量时才走流式：
  // 流式的价值在于实时反馈（前端"打字中"、上帝视角独白直播）；
  // 无人消费增量时用非流式更简单，且能拿到服务商精确回流的 token 用量。
  const wantStream = (stream != null ? !!stream : cfg.stream !== false) && typeof onDelta === 'function';
  // 结构化输出：'off' 从不下发；'json_schema' 为强制（不降级，失败即暴露配置问题）
  const structPolicy = cfg.structuredOutput || 'auto';
  const structForced = structPolicy === 'json_schema';
  const structEnabled = structPolicy !== 'off' && !!responseFormat;
  // A call-level limit may tighten the device limit, never enlarge it. Guard ALL call
  // types, including reflection/lessons/diagnostics, before queueing or sending anything.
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
  // Key 池（keypool）：调度器给每个在途任务分配一把 Key（slot = Key 序号），
  // 同一把 Key 的连续请求打同一个账号，服务商侧的 prompt 缓存才不会因为换 Key 而全部落空。
  const apiKeys = parseApiKeys(cfg);
  // 池大小与每把 Key 的初始泳道数都来自配置（自动跟随，允许运行中改）：
  // 单 Key 且未显式指定时 = 1 条泳道 = 与从前的严格串行完全一致；之后由调度器按**实际可用额度**自适应。
  // 放在这里而不是启动时同步，是为了避免"配置从哪条路径进来"的时序问题（设置页/环境变量/存档恢复）。
  if (lane === defaultScheduler) {
    const keys = Math.max(1, apiKeys.length);
    lane.setPool({
      keys,
      perKey: perKeyChannels(cfg, keys),
      maxPerKey: cfg.maxChannelsPerKey,
      adaptive: cfg.adaptiveConcurrency !== false,
    });
  }
  let usageEstimatedWarned = false;
  const scope = requestScope({signal, deadlineAt});

  // 整段"重试 + 退避"都在泳道内执行：退避期间也不该放别的请求出去，
  // 否则等于自己在服务商侧制造并发。
  const job = async (slot = 0) => {
    scope.check();
    // 泳道 ↦ Key：单 Key（默认）时恒等于 cfg.apiKey，多 Key 时每把 Key 打自己的账号。
    const apiKey = apiKeys.length ? apiKeys[Math.min(slot, apiKeys.length - 1)] : cfg.apiKey;
    // 请求真正开始时才通知上层（直播缓冲放在这一刻开始，才不会出现"还没轮到就已经在打字"的错位）
    if (typeof onStart === 'function') {
      try { onStart(slot); } catch (_) { /* 直播面板的问题不该影响对局 */ }
    }
    if (signal && signal.aborted) {
      const err = new Error('对局已终止，请求取消');
      err.aborted = true;
      throw err;
    }
    let attempts = 0;
    let lastErr = null;
    let tokenBudget = baseMaxTokens;
    // A3 降档重试：先使用模型真正支持的低档；DeepSeek 低档再失败时关闭思考。
    // 理由：这两类失败的根因都是"模型在思考里绕太久"，把 effort 压到最低比给更多预算更快也更省；
    // 只有降档后仍被截断（说明是正文太长而非思考太长）才回退到旧的"翻倍预算"路径。
    let curEffort = eff;
    let downgraded = false;
    // 流式协议降级（usage→plain→off）不计入用户的重试预算：
    // 那是协议适配而非失败重试，否则 retries:0 的用户会直接失败而不是优雅降级。
    let streamDown = 0;
    let structDown = 0;
    let effortDown = 0;
    let maxTokensDown = 0;
    let physicalAttempts = 0;
    let fallbackNext = false;
    while (attempts <= maxRetries) {
      scope.check();
      if (requestBudget && requestBudget.remaining <= 0) {
        const err = new Error('本次 AI 决策已达到请求次数上限'); err.code = 'LLM_ATTEMPTS'; err.retryable = false;
        throw err;
      }
      attempts++;
      const attemptDeadline = Math.min(Date.now() + timeoutMs, Number(deadlineAt) || Infinity);
      const attemptScope = requestScope({signal:scope.signal, deadlineAt:attemptDeadline});
      const t0 = Date.now();
      const sentStreamMode = capability.stream;
      // Forced schema really is forced, even after an earlier auto-mode downgrade.
      const sentStructuredMode = structForced ? 'json_schema' : capability.structured;
      let useStream = wantStream && sentStreamMode !== 'off';
      let requestId = null, httpStatus = null, rawUsage = null, rf = null;
      let observedContent = '', observedReasoning = '', resultUsage = null, succeeded = false, failureCode = 'LLM_REQUEST_FAILED';
      let settled = false;
      const settle = () => {
        if (requestId === null || settled) return;
        const partial = observedContent || observedReasoning ? estimateUsage(messages, observedContent, observedReasoning, rf) : null;
        accounting.settle(requestId, {
          status: succeeded ? 'success' : attemptScope.signal.aborted || scope.signal.aborted ? 'cancelled' : 'failed',
          usage: resultUsage || normalizeUsage(rawUsage, partial, true), httpStatus,
          errorCode: succeeded ? null : failureCode,
        });
        settled = true;
      };
      try {
        const payload = { ...body, max_tokens: tokenBudget };
        // 降档后按调用级覆盖 effort（body 里的 reasoning_effort 是初始档位）
        applyEffort(payload, useModel, curEffort, capability);
        if (useStream) {
          payload.stream = true;
          if (sentStreamMode === 'usage') payload.stream_options = { include_usage: true };
        }
        // 结构化输出：按当前自适应级别下发（json_object 级别只保证"是合法 JSON"）
        if (structEnabled && sentStructuredMode !== 'off') {
          rf = sentStructuredMode === 'json_object' ? { type: 'json_object' } : responseFormat;
          payload.response_format = rf;
        }
        const serialized = JSON.stringify(payload);
        const res = await attemptScope.run(() => {
          requestId = accounting?.begin({ seat: meta.seat, retry: physicalAttempts > 0 || !!meta.retry, protocolFallback: fallbackNext }) ?? null;
          // A durable reservation may involve slow IO. Recheck BEFORE creating fetch.
          attemptScope.check();
          if (requestId !== null) accounting.sent(requestId);
          if (requestBudget) requestBudget.remaining--;
          physicalAttempts++; fallbackNext = false;
          return fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            // keep-alive 默认开：实测串行 5 次调用从"5 条连接"降到"1 条"，省掉每次约 90ms 的 TCP+TLS 握手。
            // 曾经的顾虑是"Windows 下复用长连接会被防火墙静默掐断"，现在由两道保险兜住：
            //   ① keepAlive:false 可一键回到旧行为（发 Connection: close）；
            //   ② 复用连接已死（ECONNRESET/EPIPE）时**不退避、立刻重试**，并把次数记进遥测。
            ...(cfg.keepAlive === false ? { Connection: 'close' } : {}),
          },
          body: serialized,
          signal: attemptScope.signal,
          });
        });
        httpStatus = res.status;
        if (!res.ok) {
          const text = await attemptScope.run(res.text());
          try { rawUsage = completionBody(JSON.parse(text))?.usage || null; } catch (_) { /* No billing receipt in a non-JSON error. */ }
          const rejection = (res.status === 400 || res.status === 422) ? rejectedFeature(text, useStream, rf, !!(payload.reasoning_effort || payload.thinking)) : null;
          // 服务商不支持流式参数：自适应降级后重试一次，避免整局失去流式能力
          if (rejection === 'stream' && useStream && streamDown < 2) {
            streamDown++;
            attempts--; // 降级不消耗重试预算
            const next = capabilities.downgrade(capability, 'stream', sentStreamMode);
            if (logger) {
              logger.warn('llm', `${label} 流式请求被拒（HTTP ${res.status}）→ 降级为${next === 'off' ? '非流式' : '不带 stream_options 的流式'}并重试`, { task: meta.task, seat: meta.seat });
            }
            const derr = new Error(`流式不可用，降级重试（HTTP ${res.status}）`);
            derr.code = 'LLM_PROTOCOL_FALLBACK'; fallbackNext = true;
            derr.retryable = true;
            derr.noBackoff = true;
            throw derr;
          }
          // 服务商不支持该结构化输出级别：json_schema → json_object → off 逐级降级
          if (rejection === 'structured' && rf && !structForced && structDown < 2) {
            structDown++;
            attempts--; // 降级不消耗重试预算
            const next = capabilities.downgrade(capability, 'structured', sentStructuredMode);
            if (logger) {
              logger.warn('llm', `${label} 结构化输出被拒（HTTP ${res.status}）→ 此模型降级为 ${next === 'off' ? '纯提示词模式' : 'json_object'}并重试`, { task: meta.task, seat: meta.seat });
            }
            const derr = new Error(`结构化输出级别不可用，降级重试（HTTP ${res.status}）`);
            derr.code = 'LLM_PROTOCOL_FALLBACK'; fallbackNext = true;
            derr.retryable = true;
            derr.noBackoff = true;
            throw derr;
          }
          // 服务商不支持思考/推理参数：降级为 off 并重试一次，下发时不带 reasoning_effort 与 thinking
          if (rejection === 'effort' && capability.effort !== 'off' && effortDown < 2) {
            effortDown++;
            attempts--; // 降级不消耗重试预算
            const next = capabilities.downgrade(capability, 'effort', 'supported');
            if (logger) {
              logger.warn('llm', `${label} 思考参数被拒（HTTP ${res.status}）→ 降级为关闭思考参数（${next}）并重试`, { task: meta.task, seat: meta.seat });
            }
            const derr = new Error(`思考参数不可用，降级重试（HTTP ${res.status}）`);
            derr.code = 'LLM_PROTOCOL_FALLBACK'; fallbackNext = true;
            derr.retryable = true;
            derr.noBackoff = true;
            throw derr;
          }
          // 服务商不支持 max_tokens：切换为 max_completion_tokens 并重试
          if (rejection === 'max_completion_tokens' && capability.maxTokensField !== 'max_completion_tokens' && maxTokensDown < 2) {
            maxTokensDown++;
            attempts--; // 降级不消耗重试预算
            capability.maxTokensField = 'max_completion_tokens';
            if (logger) {
              logger.warn('llm', `${label} max_tokens 参数被拒（HTTP ${res.status}）→ 切换为 max_completion_tokens 并重试`, { task: meta.task, seat: meta.seat });
            }
            const derr = new Error(`max_tokens 不可用，切换为 max_completion_tokens 并重试（HTTP ${res.status}）`);
            derr.code = 'LLM_PROTOCOL_FALLBACK'; fallbackNext = true;
            derr.retryable = true;
            derr.noBackoff = true;
            throw derr;
          }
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
          err.rateLimited = !!cls.rateLimited; // 让 catch 里能通知调度器"这把 Key 的泳道开多了"
          throw err;
        }

        // ---- 上游网关可能忽略 stream:true，直接回 HTTP 200 + 一个 JSON 错误体 ----
        // 实测（P1 假 LLM 注入）：配额错误就是这么来的。若按 SSE 解析，这种响应只会被当成
        // "没有内容" → 校验失败 → 重试 → 永远重复（单局空转上万次调用，真实额度按次烧掉）。
        // 用 Content-Type 判断（比嗅探首字节稳，也不必预读流）：
        //   · 是错误体 → 按业务码分类，致命就走既有的暂停路径；
        //   · 已有 JSON 回复 → 本次直接读取，后续改非流式；不丢弃已付费的成功回答再外呼。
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

        // ---- 流式 / 非流式两条路径，统一产出 content / reasoning / usage / finishReason ----
        if (useStream && (!res.body || typeof res.body.getReader !== 'function')) {
          // 网关/代理把响应体改造过，读不到流：仅此模型退回非流式。
          capabilities.downgrade(capability, 'stream', 'plain');
          attempts--; // 协议降级不消耗重试预算
          if (logger) logger.warn('llm', `${label} 响应无可读流（可能被网关改造）→ 此模型退回非流式`);
          const derr = new Error('响应不支持流式读取，退回非流式重试');
          derr.code = 'LLM_PROTOCOL_FALLBACK'; fallbackNext = true;
          derr.retryable = true;
          derr.noBackoff = true;
          throw derr;
        }
        let content = '';
        let reasoning = '';
        let usage = null;
        let finishReason = null;
        let ttftMs = null;
        if (useStream) {
          const s = await consumeSse(res, delta => {
            observedContent += delta.content; observedReasoning += delta.reasoning;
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
          // 有的服务商把限流/配额错误放在 HTTP 200 的响应体里：同样按业务码处置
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
        observedReasoning = reasoning; rawUsage = usage || rawUsage;

        // 服务商返回成功但没有可用回复 → 明确报错并记录可诊断信息
        if (typeof content !== 'string' || !content.trim()) {
          // ① 先降档：思考模型把预算全花在 reasoning 上（finish_reason=length），
          //    用模型支持的低档/关闭思考补救，避免 minimal 映射回 low 后仍然耗尽思考预算。
          if (finishReason === 'length' && !downgraded && baseMaxTokens < escalationCap) {
            downgraded = true;
            const fromEffort = curEffort;
            curEffort = lowerEffort(useModel, curEffort);
            tokenBudget = Math.min(Math.max(Math.round(baseMaxTokens * 1.5), 1000), escalationCap);
            if (logger) logger.warn('llm', `${label} 回复被截断（思考耗尽）→ 降档重试（effort ${fromEffort || '默认'}→${curEffort}，预算 ${baseMaxTokens}→${tokenBudget}）`, { task: meta.task, seat: meta.seat });
            const err = new Error('max_tokens 被思考耗尽，降档重试');
            err.retryable = true;
            err.noBackoff = true;
            err.downgraded = true;
            throw err;
          }
          // ② 降档后仍被截断 → 说明是正文本身太长，这时才回退到"逐步翻倍预算"
          if (finishReason === 'length' && tokenBudget < escalationCap) {
            const from = tokenBudget;
            tokenBudget = Math.min(Math.max(tokenBudget, 1000) * 2, escalationCap);
            if (logger) logger.warn('llm', `${label} 回复被截断（降档后仍不足，预算 ${from}）→ 提升至 ${tokenBudget} 重试`, { task: meta.task, seat: meta.seat });
            const err = new Error(`max_tokens 不足（思考耗尽），预算 ${from} → ${tokenBudget}`);
            err.retryable = true;
            err.noBackoff = true; // 提升预算重试无需退避等待
            throw err;
          }
          if (finishReason === 'length') {
            const err = new Error(`已达最大输出预算 ${tokenBudget} 仍被思考耗尽（模型无法收敛到答案），请调大 max_tokens 或更换模型`);
            err.code = 'LLM_OUTPUT_LIMIT';
            err.retryable = false;
            throw err;
          }
          const err = new Error(`LLM 响应异常：HTTP ${res.status} 但没有可用的回复内容，请检查 base_url/model/apiKey 是否正确（finish_reason=${finishReason}）`);
          err.retryable = false;
          throw err;
        }

        // 用量：流式且服务商未回流 usage 时估算兜底（只告警一次，避免刷屏）
        if (!usage) {
          if (!usageEstimatedWarned && logger) {
            usageEstimatedWarned = true;
            logger.warn('llm', `${label} 流式响应未返回 token 用量 → 本局改用估算值（统计仅供参考）`);
          }
        }
        usage = normalizeUsage(usage, estimateUsage(messages, content, reasoning, rf));
        resultUsage = usage;

        // 调用总耗时：从请求发出到本次回复完整拿到（流式 = 流读完），
        // 这样上帝面板的耗时统计里流式与非流式口径一致。
        const latencyMs = Date.now() - t0;
        const out = {
          content,
          finishReason,
          reasoning: finalizeReasoning(reasoning),
          usage,
          latencyMs,
          ttftMs,
          attempts,
          physicalAttempts,
          structuredLevel: rf?.type || 'off',
          streamed: useStream,
          downgraded, // A3：这次调用是否发生过"降档重试"（上帝面板/遥测用）
          effortRequested: eff != null ? String(eff) : null,
          effortConfirmed: Boolean(capability.effort !== 'off' && ((usage.reasoningTokens > 0) || (typeof reasoning === 'string' && reasoning.trim().length > 0))),
          effortCapability: capability.effort,
          reasoningTokens: usage.reasoningTokens || 0,
        };
        if (logger) {
          logger.debug('llm', `${label} ok ${out.usage.promptTokens}pt(缓存${out.usage.cachedTokens})/${out.usage.completionTokens}ct ${latencyMs}ms${ttftMs != null ? ` 首字${ttftMs}ms` : ''} 尝试${attempts}${useStream ? ' 流式' : ''}`, {
            model: useModel, task: meta.task, seat: meta.seat,
          });
        }
        // 成功反馈给调度器：只有"该 Key 泳道跑满时连续成功"才会加档（见 scheduler.noteSuccess）
        lane.noteSuccess(slot);
        succeeded = true;
        return out;
      } catch (err) {
        const code = scope.signal.reason?.code || attemptScope.signal.reason?.code || err.code;
        failureCode = /^LLM_[A-Z_0-9]{1,40}$/.test(code || '') ? code : 'LLM_REQUEST_FAILED';
        settle(); // Settle before backoff: cancelling the wait must not rewrite an HTTP failure.
        if (scope.signal.aborted) throw abortReason(scope.signal);
        // 同一截止时间的两个 timer 触发顺序不保证；不能把总截止误认成可再试的单次软超时。
        if (Number.isFinite(deadlineAt) && (Date.now() >= deadlineAt || (attemptScope.signal.aborted && attemptDeadline === deadlineAt))) throw deadlineError();
        if (attemptScope.signal.aborted) err = abortReason(attemptScope.signal);
        lastErr = err;
        const externalAbort = !!(signal && signal.aborted); // 外部终止 ≠ 超时：立即退出不重试
        const timedOut = !externalAbort && (err.timedOut || err.name === 'AbortError');
        if (timedOut) err.timedOut = true; // 让上层能区分"超时"与"服务端报错"
        // 限流反馈给调度器：乘性回退该 Key 的泳道数（"这把 Key 实际允许几并发"只有服务商知道，
        // 撞到限流就是最直接的证据）。降档重试与退避照旧，两者互补：泳道数治源头，退避治当下。
        if (!externalAbort && err.rateLimited) lane.noteRateLimited(slot);
        // 单次软超时先有效降档；总截止已在上面拦截，绝不延长总预算。
        if (timedOut && !downgraded && attempts <= maxRetries) {
          downgraded = true;
          const fromEffort = curEffort;
          curEffort = lowerEffort(useModel, curEffort);
          tokenBudget = Math.min(Math.max(Math.round(baseMaxTokens * 0.6), 800), escalationCap);
          if (logger) logger.warn('llm', `${label} 请求超时（${Math.round(timeoutMs / 1000)}s）→ 降档重试（effort ${fromEffort || '默认'}→${curEffort}，预算→${tokenBudget}）`, { task: meta.task, seat: meta.seat });
          status({status:'retrying',attempt:attempts+1});
          continue; // 不等待退避：降档本身就是换一种打法，退避只是白等
        }
        const retryable = !externalAbort && (err.retryable || timedOut || err.name === 'TypeError');
        const msg = externalAbort ? '对局已终止，请求被中止'
          : err.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)}s，思考/生成未完成被中止）` : err.message;
        if (logger) logger.warn('llm', `${label} 第${attempts}次失败：${msg}`, { task: meta.task, seat: meta.seat, retryable });
        if (externalAbort) {
          lastErr = new Error('对局已终止，请求被中止');
          lastErr.aborted = true;
          break;
        }
        if (!retryable || attempts > maxRetries) break;
        status({status:'retrying',attempt:attempts+1});
        // 死连接（复用连接被掐断）：立即重试，不退避——退避 0.8s 纯属白等，重试基本必然成功
        const stale = isStaleSocketError(err);
        if (stale) {
          connErrorCount++;
          if (logger && !connErrorWarned) {
            connErrorWarned = true;
            logger.warn('llm', `${label} 复用连接已失效（${errnoOf(err)}）→ 立即重试。若频繁出现，可在设置中关闭 keep-alive（Connection: close 模式）`, { task: meta.task, seat: meta.seat });
          }
        }
        // 退避：优先尊重服务商的 Retry-After；否则平方退避 + 抖动
        //（抖动用于避免多客户端同时退避造成的同步撞点）
        if (!err.noBackoff) {
          const waitMs = backoffMs({ attempt: attempts, retryAfterMs: err.retryAfterMs, noBackoff: stale || !!err.noBackoff });
          if (waitMs > 0) await wait(waitMs, scope.signal);
        }
      } finally {
        settle();
        attemptScope.close();
      }
    }
    throw lastErr || new Error('LLM 调用失败');
  };

  try { return await scope.run(lane.enqueue(job, { priority: priority != null ? priority : PRIORITY.decision, label, signal:scope.signal })); }
  finally { scope.close(); }
}

/** 测试连通性（设置页"测试连接"）：要求模型真实返回非空内容才算成功 */
async function testConnection(cfg, logger, { signal, deadlineAt, scheduler, accounting = null } = {}) {
  const t0 = Date.now();
  try {
    const out = await chatCompletion({ ...cfg, temperature: 0, retries: 0 },
      [{ role: 'user', content: 'Reply exactly: Connected.' }], { logger, meta: { label: '连接测试' }, stream: false,
        signal, deadlineAt, scheduler, effort: 'low', maxTokens: 1024, hardCap: 1024, requestBudget: { remaining: 1 }, accounting });
    const reply = (out.content || '').trim();
    if (!reply) {
      return { ok: false, latencyMs: Date.now() - t0, error: '接口返回了空内容：base_url/model/apiKey 很可能配置不对' };
    }
    return { ok: true, latencyMs: Date.now() - t0, reply: reply.slice(0, 50), usage: out.usage };
  } catch (err) {
    if (signal?.aborted || err.code === 'LLM_DEADLINE') throw err;
    if (err.code === 'LLM_OUTPUT_LIMIT') return { ok: false, latencyMs: Date.now() - t0,
      errorCode: 'MODEL_TEST_OUTPUT_LIMIT', error: 'The provider responded, but the bounded diagnostic produced no usable reply.' };
    if (err.code === 'LLM_CONTEXT_BUDGET') return { ok: false, latencyMs: Date.now() - t0,
      errorCode: 'MODEL_CONTEXT_BUDGET', error: 'The local context budget is too small. No provider request was sent.' };
    return { ok: false, latencyMs: Date.now() - t0, error: String(err.message || err).slice(0, 500) };
  }
}

module.exports = {
  chatCompletion, testConnection, buildEndpoint, classifyFailure, parseBusinessError,
  currentStreamMode, resetStreamMode, currentStructuredMode, resetStructuredMode,
  currentEffortMode, resetEffortMode,
  // 退避/连接：导出纯函数与计数，便于测试与遥测
  backoffMs, parseRetryAfter, isStaleSocketError, connErrorStats, resetConnErrorStats,
};

/** keep-alive 相关的连接错误计数（上帝面板/日志用：判断本机是否该关掉复用） */
function connErrorStats() { return { count: connErrorCount, warned: connErrorWarned }; }
function resetConnErrorStats() { connErrorCount = 0; connErrorWarned = false; }
