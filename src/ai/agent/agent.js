/**
 * agent.js — AI 玩家智能体（分层记忆与统一调度决策根）
 *
 * 架构：每次决策一次性组装 [system, L1纪要+L2实录+局面快照+任务]，
 * 不再 append-only 重放全部历史 → 上下文大小恒定，后期不再变慢。
 * 记忆：L1 每日反思纪要（跨天惰性生成，LLM 失败降级为事实骨架）；
 *      L2 昨天+今天实录（context.js 组装）；快照确定性生成（零幻觉）。
 * 缓存：system 整局稳定；L1/昨日实录在当天内逐字节稳定；快照放最后。
 */
'use strict';

const llm = require('../gateway/llm/llm');
const { PRIORITY } = require('../scheduling/scheduler');
const { buildSystemPrompt } = require('./prompts/prompts');
const ctx = require('../context/context');
const effort = require('../scheduling/budgets/effort');
const schemas = require('./prompts/schemas');
const journal = require('../context/journal');
const { withSignal, abortReason } = require('../../platform/request/scope');
const requestWindow = require('../scheduling/budgets/request-budget');
const { accountingFor } = require('../accounting/request-ledger');
const evidence = require('./decision/decision-evidence');
const { extractJson } = require('./runtime/agent-json');
const { recordDecisionTelemetry } = require('./runtime/agent-telemetry');
const {
  DIGEST_SKIP_TYPES,
  isReflectionActive,
  pruneDigests,
  journalRead,
  journalWrite,
  acceptReflection,
  reflectDay,
  scheduleReflection,
  ensureDigests,
} = require('./reflection/agent-reflection');
const { generateLessons } = require('../learning/agent-lessons');

const CHEAP_RETRY_MAX_TOKENS = 2000;
const CHEAP_RETRY_HARD_CAP = 3000;
const PUBLIC_LIVE_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);

/**
 * AI 智能体主控制器
 */
class Agent {
  /**
   * 构造单个 AI 玩家：冻结整局稳定的 system 消息，并初始化记忆、日志与账本句柄。
   *
   * 位置契约（对外调用方式与旧签名完全一致，跨文件调用点无需改动）：
   * 第 4~7 个实参依次是 logger、experienceStore、journalStore、requestLedgerStore，
   * 缺省值与原默认值相同（后三个为 null，logger 回落到 game.logger）。
   * 形参用"3 个具名参数 + 剩余参数"承载，再按位置解构，避免参数个数超限。
   *
   * 约定：system 消息在此处**一次性**构造并整局复用，这是提示词缓存生效的前提；
   * 跨局经验按本局角色取一次、拼成纯文本注入 system；cacheControl 打开时把 system
   * 正文改写成带 ephemeral 缓存标记的文本块（同一份内容，仅换承载形态）。
   * 记忆相关阈值（digestMinEvents / digestKeep）在此归一化，非法或缺失时取默认值。
   *
   * @param {object} player - 玩家对象
   * @param {object} game - 对局对象
   * @param {object} llmCfg - LLM 配置
   * @param {...object} rest - 依次为 logger、experienceStore、journalStore、requestLedgerStore
   */
  constructor(player, game, llmCfg, ...rest) {
    // 位置契约解构：与旧签名第 4~7 个形参一一对应，缺省值与原默认值保持一致
    const [logger, experienceStore = null, journalStore = null, requestLedgerStore = null] = rest;
    this.player = player;
    this.game = game;
    this.llmCfg = llmCfg;
    this.journal = journalStore || null;
    this.requestLedgerStore = requestLedgerStore;
    this.logger = logger || game.logger;
    this.lastSeq = 0;
    this.turns = 0;
    this.lastPromptTokens = 0;
    this.contextTokens = 0;
    this.lastReasoning = '';
    this.compressions = 0;
    this.digests = new Map();
    this.suspicion = {};
    this._reflecting = new Map();
    this._lightDays = [];
    const digest = digestConfig(llmCfg);
    this.digestMinEvents = digest.minEvents;
    this.digestKeep = digest.keep;
    this._cacheWarned = false;
    this.experienceStore = experienceStore;
    this.messages = [systemMessage(game, player, experienceStore, llmCfg)];
  }

  /**
   * 请求生成指定天数的 L1 反思纪要（当天内惰性触发，同一批只跑一次）。
   * @param {number} day - 目标天数
   * @returns {Promise<string>|null} 生成中的 Promise；不该反思或已有时返回 null
   */
  scheduleReflection(day) { return scheduleReflection(this, day); }

  /**
   * 补齐进入上下文之前缺失的旧日纪要，逐个等待完成；中断信号生效时抛出中断原因。
   * @param {AbortSignal} [signal] - 决策中断信号
   * @returns {Promise<void>}
   */
  ensureDigests(signal) { return ensureDigests(this, signal); }

  /**
   * 纪要总数封顶：超出 digestKeep 的最旧纪要直接丢弃（幂等，可重复调用）。
   * @returns {void}
   */
  _pruneDigests() { pruneDigests(this); }

  /**
   * 判断本智能体当前是否还能做活跃反思（对局未结束、玩家存活且非人类）。
   * @returns {boolean} 可反思为 true
   */
  _reflectionActive() { return isReflectionActive(this); }

  /**
   * 原子性接受单日反思结果：按需写日志、更新怀疑度并（可选）落 L1 纪要。
   * @param {number} day - 目标天数
   * @param {object} result - 反思结果（文本、天数、怀疑度、日志结果）
   * @param {boolean} storeDigest - 是否写入 L1 纪要表
   * @returns {string|null} 纪要文本；不可反思或失败时为 null
   */
  _acceptReflection(day, result, storeDigest) { return acceptReflection(this, day, result, storeDigest); }

  /**
   * 执行某一天的反思（走模型，失败时按低信息日降级为事实骨架）。
   * @param {number} day - 目标天数
   * @param {boolean} storeDigest - 是否写入 L1 纪要表
   * @returns {Promise<string|null>} 纪要文本
   */
  _reflectDay(day, storeDigest) { return reflectDay(this, day, storeDigest); }

  /**
   * 从决策日志读取已记录的快照（命中可省一次付费调用）。
   * @param {string} key - 日志键
   * @param {string} promptHash - 提示词哈希
   * @param {string} compatibility - 合同哈希
   * @returns {object|null} 命中条目；未命中或未开日志时为 null
   */
  _jread(key, promptHash, compatibility) { return journalRead(this, key, promptHash, compatibility); }

  /**
   * 把决策快照写入决策日志（未开日志时为空操作）。
   *
   * 位置契约：第 4、5 个实参依次是 promptHash 与 meta，用剩余参数承载以免参数超限；
   * 跨文件与本文件调用点仍按 5 个位置实参传入，测试中对该方法的覆写签名同样不受影响。
   *
   * @param {string} key - 日志键
   * @param {object} payload - 模型响应载荷
   * @param {object} usage - token 用量
   * @param {...object} rest - 依次为 promptHash、meta
   * @returns {*} 日志模块的写入结果
   */
  _jwrite(key, payload, usage, ...rest) {
    // 位置契约解构：与旧签名第 4、5 个形参一一对应
    const [promptHash, meta] = rest;
    return journalWrite(this, key, payload, usage, promptHash, meta);
  }

  /**
   * 终局真相提炼：把本局经验沉淀进跨局经验池（无经验池时为空操作）。
   * @returns {Promise<*>} 提炼结果
   */
  generateLessons() { return generateLessons(this); }

  /**
   * 执行单次行动决策：前置准备 → 日志复用 → 唯一一次模型调用 → 收尾落地。
   *
   * 约定（顺序即语义，不得调整）：
   *  1. 中断信号已中止时直接抛出中断原因，不进入任何模型调用；
   *  2. 查决策日志**优先于**预算错误：已付费的旧结果永远优先复用，省一次调用；
   *  3. 命中日志返回的是日志条目的 payload，payload 为 null 也算命中（"不重复付费"优先）；
   *  4. 未命中才做预算不可能判定，然后发起至多一次模型调用（重试次数与超时由传入预算决定）；
   *  5. 无论载荷是否可用都会写回日志，失败也留痕。
   *
   * @param {object} request - 决策请求对象
   * @returns {Promise<object|null>} 决策载荷
   */
  async decide(request) {
    const prep = await this._prepareDecision(request);
    const keys = this._prepareKeys(request, prep);
    const hitEntry = this._journalHit(request, prep, keys);
    if (hitEntry) return hitEntry.payload;
    if (prep.allocation.impossible || prep.built.overBudget) throw requestWindow.contextBudgetError();
    const out = await this._callModel(request, prep);
    return this._finish(request, prep, keys, out);
  }

  /**
   * 决策前置：补齐旧日记忆、冻结可见事件与证据合同、算出预算/schema/effort 计划。
   *
   * 约定：可见事件在**本次调用时**克隆并冻结，之后新产生的事件不会进入本次决策；
   * 预算与计划一旦算出就写回实例字段（lastPlan/lastMemory/lastSectionTokens/lastContextText
   * /lastRequestTask），这些写回必须发生在查日志之前，日志命中与失败路径才照旧可读；
   * 轻量补救重试只覆盖计划字段，不改变本次的调用次数。
   *
   * @param {object} request - 决策请求对象
   * @returns {Promise<object>} 前置上下文（g/seat/证据/计划/预算/裁剪结果）
   */
  async _prepareDecision(request) {
    const g = this.game;
    const seat = this.player.seat;
    if (request._decisionSignal?.aborted) throw abortReason(request._decisionSignal);
    await withSignal(this.ensureDigests(request._decisionSignal), request._decisionSignal);

    const visibleEvents = structuredClone(g.visibleEvents(seat, 0));
    // 可见截止序号：本智能体能看到的最大事件号，同时是日志键与决策快照的时间边界
    const visibleUntilSeq = visibleEvents.reduce((max, event) => Math.max(max, event.seq), 0);
    const decisionEvidence = evidence.build(g, this.player, request, { visibleEvents, visibleUntilSeq });

    const state = {
      digests: new Map(this.digests),
      lastSeq: this.lastSeq,
      // 只带昨天与今天：更早的日子已由 L1 纪要覆盖，避免上下文随天数线性膨胀
      transcriptDays: [g.day - 1, g.day].filter((d) => d >= 1),
      suspicion: this.suspicion,
      visibleEvents, visibleUntilSeq, decisionEvidence,
    };
    const budget = Number(this.llmCfg.contextBudget) > 0 ? Number(this.llmCfg.contextBudget) : 12000;
    const responseFormat = schemas.schemaFor(request.task, request, { aliveSeats: g.aliveSeats(), seat, decisionEvidence });
    const plan = effort.planEffort(g, this.player, request, { cfg: this.llmCfg, lastSeq: this.lastSeq });
    if (request._cheapRetry) applyCheapRetry(plan, request, this.llmCfg);
    const allocation = requestWindow.allocate({
      limit: budget, systemMessage: this.messages[0],
      responseFormat: this.llmCfg.structuredOutput === 'off' ? null : responseFormat,
      minimumInput: ctx.minimumTokens(g, this.player, request, state), maxTokens: plan.maxTokens, hardCap: plan.hardCap,
      minimumOutput: PUBLIC_LIVE_TASKS.has(request.task) ? 512 : 128,
    });
    const built = ctx.trimToBudget(g, this.player, request, state, allocation.userBudget);
    plan.maxTokens = allocation.maxTokens; plan.hardCap = allocation.hardCap;
    plan.contextWindow = allocation; this.lastPlan = plan;
    this.contextTokens = allocation.system + allocation.schema + built.tokens;
    this.lastMemory = built.memory;
    this.lastSectionTokens = {
      ...built.sectionTokens, user: built.tokens, system: allocation.system, schema: allocation.schema,
      input: this.contextTokens, outputReserve: allocation.output, safety: allocation.safety, window: budget,
      total: this.contextTokens + allocation.output + allocation.safety,
      overBudget: allocation.impossible || built.overBudget,
    };
    this.lastContextText = built.text;
    this.lastRequestTask = request.task;
    return { g, seat, visibleEvents, visibleUntilSeq, decisionEvidence, responseFormat, plan, budget, allocation, built };
  }

  /**
   * 组装决策日志的三把钥匙与本次的证据兼容性合同。
   *
   * 约定：旧键沿用（对局/天/阶段/序号/座位/语言/任务/重试标记）的稳定组合，候选键在请求
   * 带 journalPoint 时按其位置生成，两者都保留以便历史付费条目仍可复用；
   * **提示词哈希必须逐字节取自本次真正发出的用户正文与 system 内容**——提示词有任何变化
   * 都会导致日志失配，这是防止复用错答案的核心；兼容性合同只收录非噪音类型的事件，
   * 用于判断旧条目能否安全复用。
   *
   * @param {object} request - 决策请求对象
   * @param {object} prep - _prepareDecision 的返回上下文
   * @returns {{legacyKey: string, jkey: string, promptHash: string, compatibility: string}} 日志键与哈希
   */
  _prepareKeys(request, prep) {
    const { g, seat, decisionEvidence, visibleEvents, responseFormat, built } = prep;
    const legacyKey = journal.keyOf({
      gameId: g.id, day: g.day, phase: g.phase, seq: g.seq, seat,
      contentLocale: g.contentLocale, task: request.task,
      variant: String(request._retryNote || ''),
    });
    const jkey = request._journalPoint ? journal.candidateKeyOf(request._journalPoint, String(request._retryNote || '')) : legacyKey;
    const promptHash = journal.sha1(built.text + '\u0000' + JSON.stringify(this.messages[0].content));
    const compatibility = journal.contractOf(g, promptHash, responseFormat, {
      evidence: decisionEvidence,
      // 事件只留可比较字段并剔除噪音类型：兼容性判定不该被无关字段或噪音事件带偏
      events: visibleEvents.filter(e => !DIGEST_SKIP_TYPES.has(e.type)).map(e => ({
        seq: e.seq, day: e.day, phase: e.phase, type: e.type, actor: e.actor, data: e.data, text: e.text, visibleTo: e.visibleTo,
      })),
    });
    return { legacyKey, jkey, promptHash, compatibility };
  }

  /**
   * 查决策日志并复用命中条目（省一次付费调用）。
   *
   * 约定：未开日志直接不命中；先用候选键查，未命中且候选键与旧键不同时再查旧键；
   * 命中即推进 lastSeq/turns、回放推理文本、记一条"省一次调用"日志，然后返回**整条日志条目**
   * ——由调用方取 payload，即使 payload 为 null 也算命中（不重复付费优先于载荷是否可用）。
   *
   * @param {object} request - 决策请求对象
   * @param {object} prep - _prepareDecision 的返回上下文
   * @param {object} keys - _prepareKeys 的返回结果
   * @returns {object|null} 命中的日志条目；未命中为 null
   */
  _journalHit(request, prep, keys) {
    if (!this.journal) return null;
    const { jkey, legacyKey, promptHash, compatibility } = keys;
    const hitEntry = this._jread(jkey, promptHash, compatibility)
      || (jkey !== legacyKey ? this._jread(legacyKey, promptHash, compatibility) : null);
    if (!hitEntry) return null;
    this.lastSeq = prep.visibleUntilSeq;
    this.turns++;
    if (hitEntry.meta?.reasoning) {
      this.lastReasoning = hitEntry.meta.reasoning;
      prep.g.emit('ai_reasoning', { actor: prep.seat, visibleTo: 'god', data: { task: request.task, text: hitEntry.meta.reasoning.slice(0, 1500) } });
    }
    if (this.logger) this.logger.info('ai', `${prep.seat}号 ${request.task} 命中决策 journal（省一次调用）`, { task: request.task, seat: prep.seat, day: prep.g.day, phase: prep.g.phase });
    return hitEntry;
  }

  /**
   * 组装单次模型调用的采样与回调参数（不含消息本体）。
   *
   * 约定（费用与并发相关，逐字段冻结，不得改动）：effort/maxTokens/hardCap 取自计划；
   * timeoutMs 在轻量补救重试时取"任务超时与 fastTimeoutMs 的较小值"、否则取任务超时；
   * retries 仅在带预算时给 1、轻量补救重试给 0、其余交给网关默认值；
   * 并发优先级固定为 decision；回调只把进度写回直播状态，不改变请求内容。
   * 回调闭包捕获本次 liveEntry，因此参数对象必须在 beginLive 之后组装。
   *
   * @param {object} request - 决策请求对象
   * @param {object} prep - _prepareDecision 的返回上下文
   * @param {number} attemptNumber - 展示用尝试序号（不影响实际重试次数）
   * @param {object} liveEntry - 本次直播条目
   * @returns {object} 传给 llm.chatCompletion 的参数对象
   */
  _chatOptions(request, prep, attemptNumber, liveEntry) {
    const { g, seat, plan, budget, responseFormat } = prep;
    return {
      logger: this.logger,
      effort: plan.effort,
      maxTokens: plan.maxTokens,
      hardCap: plan.hardCap,
      contextBudget: budget,
      model: ctx.taskModel(request.task, this.llmCfg),
      timeoutMs: request._cheapRetry
        ? Math.min(ctx.taskTimeoutMs(request.task, this.llmCfg), this.llmCfg.fastTimeoutMs || 30000)
        : ctx.taskTimeoutMs(request.task, this.llmCfg),
      signal: request._decisionSignal || g.abortSignal,
      deadlineAt: request._decisionDeadline,
      requestBudget: request._requestBudget,
      accounting: accountingFor(g, this.llmCfg, this.requestLedgerStore, 'decision'),
      retries: request._cheapRetry ? 0 : request._requestBudget ? 1 : undefined,
      priority: PRIORITY.decision,
      meta: { label: `${seat}号`, task: request.task, seat, retry: !!request._cheapRetry || !!request._retryNote },
      // 开始回调：把直播状态从"排队"推进到"思考中"（轻量补救重试显示为 retrying）
      onStart: () => g.setLiveStatus(liveEntry, { status: request._cheapRetry ? 'retrying' : 'thinking', attempt: attemptNumber }),
      // 状态回调：把网关上报的进度信息原样写回直播条目，不做二次加工
      onStatus: info => g.setLiveStatus(liveEntry, info),
      // 增量回调：公开发言只回放推理；非英文局额外回放正文增量，英文局不流式回放正文
      onDelta: (d) => {
        if (PUBLIC_LIVE_TASKS.has(request.task)) g.updateLive(liveEntry, { reasoning: d.reasoning });
        else if (g.contentLocale !== 'en-US') g.updateLive(liveEntry, d);
      },
      responseFormat,
    };
  }

  /**
   * 发起本次决策的**唯一一次**模型调用。
   *
   * 约定：消息固定为 [整局稳定的 system, 本次用户正文]，不追加任何历史；
   * 直播条目在调用前建立、在 finally 中无条件结束（异常路径也不残留"正在思考"状态）；
   * 调用返回后若中断信号已中止则抛出中断原因（丢弃这次已产生的回复）；
   * 重试次数、超时与 token 上限全部来自 _chatOptions，本方法不做任何额外重试。
   *
   * @param {object} request - 决策请求对象
   * @param {object} prep - _prepareDecision 的返回上下文
   * @returns {Promise<object>} 网关返回的回复对象
   */
  async _callModel(request, prep) {
    const { g, seat, built } = prep;
    const messages = [this.messages[0], { role: 'user', content: built.text }];
    let liveEntry = null;
    let out;
    const attemptNumber = request._requestBudget ? 4 - request._requestBudget.remaining : request._cheapRetry ? 2 : 1;
    try {
      liveEntry = g.beginLive({ seat, task: request.task, public: PUBLIC_LIVE_TASKS.has(request.task) });
      g.setLiveStatus(liveEntry, { status: request._cheapRetry ? 'retrying' : 'queued', attempt: attemptNumber });
      out = await llm.chatCompletion(this.llmCfg, messages, this._chatOptions(request, prep, attemptNumber, liveEntry));
      if (request._decisionSignal?.aborted) throw request._decisionSignal.reason;
    } finally {
      g.endLive(liveEntry);
    }
    return out;
  }

  /**
   * 从模型回复中解析决策载荷，并跑一次证据校验。
   *
   * 约定：解析不出对象时返回 null（由调用方告警，不抛错）；
   * 解析成功时先清掉上一次的 _evidenceError，再校验一次并把问题写回同一字段，
   * 使"证据不合规"成为可观测的载荷字段而不是异常。
   *
   * @param {object} out - 网关返回的回复对象
   * @param {object} decisionEvidence - 本次冻结的证据合同
   * @returns {object|null} 解析后的载荷
   */
  _parsePayload(out, decisionEvidence) {
    const payload = extractJson(out.content);
    if (payload && typeof payload === 'object') {
      delete payload._evidenceError;
      const problem = evidence.validate(payload, decisionEvidence);
      if (problem) payload._evidenceError = problem;
    }
    return payload;
  }

  /**
   * 决策收尾：推进回合、回放推理、记录遥测、解析载荷并写入决策日志。
   *
   * 约定：无论载荷是否可用都会写日志（失败也留痕，避免重复付费并便于复盘）；
   * 载荷为 null 时只记一条告警；日志元数据记录**本次冻结**的天/阶段/可见截止序号与各版本号
   * （证据版本、规则集、规则摘要、发言守卫版本），供回放与兼容性判定使用。
   *
   * @param {object} request - 决策请求对象
   * @param {object} prep - _prepareDecision 的返回上下文
   * @param {object} keys - _prepareKeys 的返回结果
   * @param {object} out - 网关返回的回复对象
   * @returns {object|null} 解析后的决策载荷
   */
  _finish(request, prep, keys, out) {
    const { seat, visibleUntilSeq, decisionEvidence, plan, built } = prep;
    this.lastSeq = visibleUntilSeq;
    this.turns++;
    if (out.reasoning) {
      this.lastReasoning = out.reasoning;
      prep.g.emit('ai_reasoning', { actor: seat, visibleTo: 'god', data: { task: request.task, text: out.reasoning.slice(0, 1500) } });
    }

    recordDecisionTelemetry({ agent: this, out, plan, built, seat, request });

    const payload = this._parsePayload(out, decisionEvidence);
    if (payload == null && this.logger) {
      this.logger.warn('ai', `${seat}号 ${request.task} 无法从回复中解析 JSON：${(out.content || '').slice(0, 200)}`);
    }

    this._jwrite(keys.jkey, payload, out.usage, keys.promptHash, {
      task: request.task, seat, day: decisionEvidence.day, phase: decisionEvidence.phase,
      tier: plan && plan.tier, visibleUntilSeq, evidenceVersion: evidence.VERSION, rulesetId: decisionEvidence.rulesetId,
      rulesetVersion: decisionEvidence.rulesetVersion, rulesDigest: decisionEvidence.rulesDigest, speechGuardVersion: evidence.SPEECH_GUARD_VERSION,
      compatibility: keys.compatibility, reasoning: out.reasoning || '',
    });
    return payload;
  }
}

/**
 * 归一化分层记忆的两个阈值：触发纪要的条数与保留纪要的条数。
 *
 * 约定：digestMinEvents 仅在"非空且数值 ≥ 0"时采用，否则取 6；digestKeep 仅在数值 > 0 时
 * 采用，否则取 6。两者都强制转数字，避免配置里写成字符串后比较退化为字符串比较。
 *
 * @param {object} llmCfg - LLM 配置
 * @returns {{minEvents: number, keep: number}} 归一化后的阈值
 */
function digestConfig(llmCfg) {
  const minEvents = llmCfg.digestMinEvents != null && Number(llmCfg.digestMinEvents) >= 0
    ? Number(llmCfg.digestMinEvents) : 6;
  const keep = Number(llmCfg.digestKeep) > 0 ? Number(llmCfg.digestKeep) : 6;
  return { minEvents, keep };
}

/**
 * 构造整局稳定的 system 消息（提示词缓存与逐字节复用的前提）。
 *
 * 约定：跨局经验按本局角色取一次，拼成逐条"- "开头的多行纯文本注入 system；无经验池时
 * 注入空串，不写任何占位文字；cacheControl 打开时把正文包成带 ephemeral 缓存标记的文本块，
 * 文本内容一个字符都不变，只改承载形态。
 *
 * @param {object} game - 对局对象
 * @param {object} player - 玩家对象
 * @param {object|null} experienceStore - 跨局经验池
 * @param {object} llmCfg - LLM 配置
 * @returns {{role: string, content: (string|Array<object>)}} system 消息
 */
function systemMessage(game, player, experienceStore, llmCfg) {
  // 经验文本按角色取一次并逐条列成"- "开头；无经验池时为空串（不注入任何占位文字）
  const expText = experienceStore ? experienceStore.forRole(player.role).map((t) => `- ${t}`).join('\n') : '';
  const sys = { role: 'system', content: buildSystemPrompt(game, player, expText) };
  if (llmCfg.cacheControl) {
    sys.content = [{ type: 'text', text: sys.content, cache_control: { type: 'ephemeral' } }];
  }
  return sys;
}

/**
 * 应用"轻量补救重试"的计划覆盖：降低或关闭思考，并把预算压到极小上限。
 *
 * 约定（费用相关，数值冻结）：推理模型（模型名含 deepseek）关闭思考，其余用 fastEffort
 * （缺省 low）；maxTokens/hardCap 取原计划与补救上限的较小值；reasons 换成补救说明并标记 cheap。
 * 只就地修改传入的计划对象，不发任何请求，也不改变调用次数。
 *
 * @param {object} plan - effort 计划（就地修改）
 * @param {object} request - 决策请求对象
 * @param {object} cfg - LLM 配置
 * @returns {void}
 */
function applyCheapRetry(plan, request, cfg) {
  plan.effort = /deepseek/i.test(ctx.taskModel(request.task, cfg)) ? 'none' : cfg.fastEffort || 'low';
  plan.maxTokens = Math.min(plan.maxTokens, CHEAP_RETRY_MAX_TOKENS);
  plan.hardCap = Math.min(plan.hardCap, CHEAP_RETRY_HARD_CAP);
  plan.reasons = ['轻量补救重试：总预算内预留补救 → 低/关闭思考 + 极小预算'];
  plan.cheap = true;
}

/**
 * 供引擎和服务器使用的 Agent 构造工厂。
 *
 * 位置契约（跨文件调用点无需改动）：第 3~5 个实参依次是 experienceStore、journalStore、
 * requestLedgerStore，缺省 null；用剩余参数＋数组解构承载，避免参数个数超限。
 *
 * @param {object} llmCfg - 配置
 * @param {object} logger - 日志
 * @param {...object} rest - 依次为 experienceStore、journalStore、requestLedgerStore
 * @returns {Function} (player, game) => Agent
 */
function makeAgentFactory(llmCfg, logger, ...rest) {
  // 位置契约解构：与旧签名第 3~5 个形参一一对应，缺省值与原默认值保持一致
  const [experienceStore = null, journalStore = null, requestLedgerStore = null] = rest;
  // 工厂返回值：每次为一名玩家新建智能体，共享同一份配置、日志与各类存储句柄
  return (player, game) => new Agent(player, game, llmCfg, logger, experienceStore, journalStore, requestLedgerStore);
}

module.exports = { Agent, makeAgentFactory, extractJson, CHEAP_RETRY_MAX_TOKENS, CHEAP_RETRY_HARD_CAP };
