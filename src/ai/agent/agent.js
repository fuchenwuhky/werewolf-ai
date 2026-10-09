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

const CHEAP_RETRY_MAX_TOKENS = 1200;
const CHEAP_RETRY_HARD_CAP = 2000;
const PUBLIC_LIVE_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);

/**
 * AI 智能体主控制器
 */
class Agent {
  /**
   * @param {object} player - 玩家对象
   * @param {object} game - 对局对象
   * @param {object} llmCfg - LLM 配置
   * @param {object} [logger] - 日志记录器
   * @param {object|null} [experienceStore] - 跨局经验池
   * @param {object|null} [journalStore] - 决策日志
   * @param {object|null} [requestLedgerStore] - 请求账本
   */
  constructor(player, game, llmCfg, logger, experienceStore = null, journalStore = null, requestLedgerStore = null) {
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
    this.digestMinEvents = llmCfg.digestMinEvents != null && Number(llmCfg.digestMinEvents) >= 0
      ? Number(llmCfg.digestMinEvents) : 6;
    this.digestKeep = Number(llmCfg.digestKeep) > 0 ? Number(llmCfg.digestKeep) : 6;
    this._cacheWarned = false;
    this.experienceStore = experienceStore;
    const expText = experienceStore ? experienceStore.forRole(player.role).map((t) => `- ${t}`).join('\n') : '';
    const sys = { role: 'system', content: buildSystemPrompt(game, player, expText) };
    if (llmCfg.cacheControl) {
      sys.content = [{ type: 'text', text: sys.content, cache_control: { type: 'ephemeral' } }];
    }
    this.messages = [sys];
  }

  scheduleReflection(day) { return scheduleReflection(this, day); }
  ensureDigests(signal) { return ensureDigests(this, signal); }
  _pruneDigests() { pruneDigests(this); }
  _reflectionActive() { return isReflectionActive(this); }
  _acceptReflection(day, result, storeDigest) { return acceptReflection(this, day, result, storeDigest); }
  _reflectDay(day, storeDigest) { return reflectDay(this, day, storeDigest); }
  _jread(key, promptHash, compatibility) { return journalRead(this, key, promptHash, compatibility); }
  _jwrite(key, payload, usage, promptHash, meta) { return journalWrite(this, key, payload, usage, promptHash, meta); }
  generateLessons() { return generateLessons(this); }

  /**
   * 执行单次行动决策
   * @param {object} request - 决策请求对象
   * @returns {Promise<object|null>} 决策载荷
   */
  async decide(request) {
    const g = this.game;
    const seat = this.player.seat;
    if (request._decisionSignal?.aborted) throw abortReason(request._decisionSignal);
    await withSignal(this.ensureDigests(request._decisionSignal), request._decisionSignal);

    const visibleEvents = structuredClone(g.visibleEvents(seat, 0));
    const visibleUntilSeq = visibleEvents.reduce((max, event) => Math.max(max, event.seq), 0);
    const decisionEvidence = evidence.build(g, this.player, request, { visibleEvents, visibleUntilSeq });

    const state = {
      digests: new Map(this.digests),
      lastSeq: this.lastSeq,
      transcriptDays: [g.day - 1, g.day].filter((d) => d >= 1),
      suspicion: this.suspicion,
      visibleEvents, visibleUntilSeq, decisionEvidence,
    };
    const budget = Number(this.llmCfg.contextBudget) > 0 ? Number(this.llmCfg.contextBudget) : 12000;
    const responseFormat = schemas.schemaFor(request.task, request, { aliveSeats: g.aliveSeats(), seat, decisionEvidence });
    const plan = effort.planEffort(g, this.player, request, { cfg: this.llmCfg, lastSeq: this.lastSeq });
    if (request._cheapRetry) {
      plan.effort = /deepseek/i.test(ctx.taskModel(request.task, this.llmCfg)) ? 'none' : this.llmCfg.fastEffort || 'low';
      plan.maxTokens = Math.min(plan.maxTokens, CHEAP_RETRY_MAX_TOKENS);
      plan.hardCap = Math.min(plan.hardCap, CHEAP_RETRY_HARD_CAP);
      plan.reasons = ['轻量补救重试：总预算内预留补救 → 低/关闭思考 + 极小预算'];
      plan.cheap = true;
    }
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

    const legacyKey = journal.keyOf({
      gameId: g.id, day: g.day, phase: g.phase, seq: g.seq, seat,
      contentLocale: g.contentLocale, task: request.task,
      variant: String(request._retryNote || ''),
    });
    const jkey = request._journalPoint ? journal.candidateKeyOf(request._journalPoint, String(request._retryNote || '')) : legacyKey;
    const promptHash = journal.sha1(built.text + '\u0000' + JSON.stringify(this.messages[0].content));
    const compatibility = journal.contractOf(g, promptHash, responseFormat, {
      evidence: decisionEvidence,
      events: visibleEvents.filter(e => !DIGEST_SKIP_TYPES.has(e.type)).map(e => ({
        seq: e.seq, day: e.day, phase: e.phase, type: e.type, actor: e.actor, data: e.data, text: e.text, visibleTo: e.visibleTo,
      })),
    });

    if (this.journal) {
      const hitEntry = this._jread(jkey, promptHash, compatibility)
        || (jkey !== legacyKey ? this._jread(legacyKey, promptHash, compatibility) : null);
      if (hitEntry) {
        this.lastSeq = visibleUntilSeq;
        this.turns++;
        if (hitEntry.meta?.reasoning) {
          this.lastReasoning = hitEntry.meta.reasoning;
          g.emit('ai_reasoning', { actor: seat, visibleTo: 'god', data: { task: request.task, text: hitEntry.meta.reasoning.slice(0, 1500) } });
        }
        if (this.logger) this.logger.info('ai', `${seat}号 ${request.task} 命中决策 journal（省一次调用）`, { task: request.task, seat, day: g.day, phase: g.phase });
        return hitEntry.payload;
      }
    }

    if (allocation.impossible || built.overBudget) throw requestWindow.contextBudgetError();

    const messages = [this.messages[0], { role: 'user', content: built.text }];
    let liveEntry = null;
    let out;
    const attemptNumber = request._requestBudget ? 4 - request._requestBudget.remaining : request._cheapRetry ? 2 : 1;
    try {
      liveEntry = g.beginLive({ seat, task: request.task, public: PUBLIC_LIVE_TASKS.has(request.task) });
      g.setLiveStatus(liveEntry, { status: request._cheapRetry ? 'retrying' : 'queued', attempt: attemptNumber });
      out = await llm.chatCompletion(this.llmCfg, messages, {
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
        onStart: () => g.setLiveStatus(liveEntry, { status: request._cheapRetry ? 'retrying' : 'thinking', attempt: attemptNumber }),
        onStatus: info => g.setLiveStatus(liveEntry, info),
        onDelta: (d) => {
          if (PUBLIC_LIVE_TASKS.has(request.task)) g.updateLive(liveEntry, { reasoning: d.reasoning });
          else if (g.contentLocale !== 'en-US') g.updateLive(liveEntry, d);
        },
        responseFormat,
      });
      if (request._decisionSignal?.aborted) throw request._decisionSignal.reason;
    } finally {
      g.endLive(liveEntry);
    }

    this.lastSeq = visibleUntilSeq;
    this.turns++;
    if (out.reasoning) {
      this.lastReasoning = out.reasoning;
      g.emit('ai_reasoning', { actor: seat, visibleTo: 'god', data: { task: request.task, text: out.reasoning.slice(0, 1500) } });
    }

    recordDecisionTelemetry(this, out, plan, built, seat, request);

    const payload = extractJson(out.content);
    if (payload && typeof payload === 'object') {
      delete payload._evidenceError;
      const problem = evidence.validate(payload, decisionEvidence);
      if (problem) payload._evidenceError = problem;
    }
    if (payload == null && this.logger) {
      this.logger.warn('ai', `${seat}号 ${request.task} 无法从回复中解析 JSON：${(out.content || '').slice(0, 200)}`);
    }

    this._jwrite(jkey, payload, out.usage, promptHash, {
      task: request.task, seat, day: decisionEvidence.day, phase: decisionEvidence.phase,
      tier: plan && plan.tier, visibleUntilSeq, evidenceVersion: evidence.VERSION, rulesetId: decisionEvidence.rulesetId,
      rulesetVersion: decisionEvidence.rulesetVersion, rulesDigest: decisionEvidence.rulesDigest, speechGuardVersion: evidence.SPEECH_GUARD_VERSION,
      compatibility, reasoning: out.reasoning || '',
    });
    return payload;
  }
}

/**
 * 供引擎和服务器使用的 Agent 构造工厂
 * @param {object} llmCfg - 配置
 * @param {object} logger - 日志
 * @param {object|null} [experienceStore]
 * @param {object|null} [journalStore]
 * @param {object|null} [requestLedgerStore]
 * @returns {Function}
 */
function makeAgentFactory(llmCfg, logger, experienceStore = null, journalStore = null, requestLedgerStore = null) {
  return (player, game) => new Agent(player, game, llmCfg, logger, experienceStore, journalStore, requestLedgerStore);
}

module.exports = { Agent, makeAgentFactory, extractJson };
