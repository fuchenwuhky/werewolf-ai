/**
 * agent.js — AI 玩家智能体（分层记忆版）
 *
 * 架构：每次决策一次性组装 [system, L1纪要+L2实录+局面快照+任务]，
 * 不再 append-only 重放全部历史 → 上下文大小恒定，后期不再变慢。
 * 记忆：L1 每日反思纪要（跨天惰性生成，LLM 失败降级为事实骨架）；
 *      L2 昨天+今天实录（context.js 组装）；快照确定性生成（零幻觉）。
 * 缓存：system 整局稳定；L1/昨日实录在当天内逐字节稳定；快照放最后。
 */
'use strict';
const llm = require('./llm');
const { PRIORITY } = require('./scheduler');
const { buildSystemPrompt, reflectionInstruction, lessonInstruction } = require('./prompts');
const ctx = require('./context');
const effort = require('./effort');
const schemas = require('./schemas');
const journal = require('./journal');
const { englishError } = require('../engine/output-language');
const { renderEvent } = require('../engine/render');
const { withSignal, abortReason } = require('../request-scope');
const requestWindow = require('./request-budget');
const { accountingFor } = require('./request-ledger');
const evidence = require('./decision-evidence');

/** 从模型输出中提取 JSON（容忍代码围栏/前后缀文字） */
function extractJson(text) {
  if (!text || typeof text !== 'string') return null;
  let t = text.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  try { return JSON.parse(t); } catch (_) { /* 继续 */ }
  const start = t.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { if (inStr) esc = true; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(t.slice(start, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}

const DIGEST_MAX_CHARS = 700;

/**
 * 轻量补救重试（E1）的输出上限：在总预算内预留补救时间，不允许耗尽后再追加等待。
 * 1200 tokens 对"给一句合法发言/一个座位号"绰绰有余，而 hardCap 封死意味着
 * 即使模型再想跑长思考，也绝不可能把等待重新拉回几分钟。
 */
const CHEAP_RETRY_MAX_TOKENS = 1200;
const CHEAP_RETRY_HARD_CAP = 2000;

/**
 * 可以展示公开等待状态的任务：生成文本仍须完整校验后才能进入公开事件流。
 * 其余任务（狼队频道、女巫用药、查验…）一律保密——半成品文本同样是私密信息。
 * 注：flow.js 里所有 speech 事件的 context 都是公开的（day/sheriff/pk/lastwords），
 * 狼队频道走的是 wolf_propose 事件，不存在"私密 speech"。
 */
const PUBLIC_LIVE_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);

/** 纪要生成时忽略的事件类型（与上下文组装保持一致的噪音口径） */
const DIGEST_SKIP_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'ai_status']);

class Agent {
  constructor(player, game, llmCfg, logger, experienceStore = null, journalStore = null, requestLedgerStore = null) {
    this.player = player;
    this.game = game;
    this.llmCfg = llmCfg;
    this.journal = journalStore || null; // 决策 journal（恢复幂等的关键；null = 不做缓存）
    this.requestLedgerStore = requestLedgerStore;
    this.logger = logger || game.logger;
    this.lastSeq = 0;            // 仅用于标记"自上次决策以来的新事件"（◆）
    this.turns = 0;
    this.lastPromptTokens = 0;
    this.contextTokens = 0;      // 本次决策上下文估算（上帝面板可见）
    this.lastReasoning = '';     // 最近一次的内心独白（思考模型的 reasoning 轨迹，上帝面板/复盘用）
    this.compressions = 0;       // 兼容旧统计字段名：实际为"纪要生成次数"
    this.digests = new Map();    // day -> 纪要文本（L1）
    this.suspicion = {};         // seat -> 怀疑度（-100 确定好人 ~ +100 确定是狼，随每日反思更新）
    this._reflecting = new Map(); // day -> Promise（防并发重复反思）
    this._lightDays = [];        // 信息量不足、待与后续日合并的日期
    // 反思节流参数（可在设置页调）：低于阈值不发 LLM（0 = 关闭节流）；纪要总数封顶
    this.digestMinEvents = llmCfg.digestMinEvents != null && Number(llmCfg.digestMinEvents) >= 0
      ? Number(llmCfg.digestMinEvents) : 6;
    this.digestKeep = Number(llmCfg.digestKeep) > 0 ? Number(llmCfg.digestKeep) : 6;
    this._cacheWarned = false;   // 缓存告警每座每局只报一次（服务商缓存 TTL 过期属预期，不必刷屏）
    // 跨局经验：开局时按角色从经验池检索（局内稳定，保前缀缓存）
    this.experienceStore = experienceStore;
    const expText = experienceStore ? experienceStore.forRole(player.role).map((t) => `- ${t}`).join('\n') : '';
    const sys = { role: 'system', content: buildSystemPrompt(game, player, expText) };
    if (llmCfg.cacheControl) {
      sys.content = [{ type: 'text', text: sys.content, cache_control: { type: 'ephemeral' } }];
    }
    this.messages = [sys]; // 只保留 system；决策消息单次组装
  }

  /**
   * 日切边界：整理"上一天"的纪要（返回 Promise，引擎在边界等待以保证恢复确定性）。
   *
   * 为什么能在边界就生成：进入第 D 天时第 D-1 天已完整结束（含它自己的夜与投票），
   * 而第 D-1 天的纪要要到第 D+1 天才被需要（L2 实录覆盖"昨天+今天"）。
   * 出局 AI 不再整理；遗言/离场技能仍直接读取已有记忆与当时可见事件。
   */
  scheduleReflection(day) {
    if (!this._reflectionActive() || day < 1) return null;
    if (this.digests.has(day)) return null;
    if (this._reflecting.has(day)) return this._reflecting.get(day);
    const p = this._reflectDay(day, true)
      .then((text) => {
        this._reflecting.delete(day);
        return text;
      })
      .catch(error => { this._reflecting.delete(day); if (error.fatal) throw error; return this.digests.get(day); });
    this._reflecting.set(day, p);
    return p;
  }

  /**
   * 补齐"确实会进入上下文"的旧日纪要（窗口 = 最近 digestKeep 天中、昨天之前的部分）。
   * 边界批处理已经把绝大多数日子的纪要提前生成好了，这里通常一次 LLM 都不发。
   */
  async ensureDigests(signal) {
    // A dead player's last words/shot/badge decision is still allowed, but must not trigger
    // extra retrospective LLM calls (or wait for old background reflection work).
    if (!this.player.alive || this.player.isHuman || this.game.finished) return;
    const today = this.game.day || 0;
    const keep = this.digestKeep;
    const oldest = Math.max(1, today - 1 - keep); // 只有这个窗口内的纪要会进上下文
    for (let d = oldest; d <= today - 2; d++) {
      if (signal?.aborted) throw abortReason(signal);
      if (this.digests.has(d)) continue;
      if (this._reflecting.has(d)) { await this._reflecting.get(d); continue; }
      const p = this.scheduleReflection(d);
      if (p) await p; // 极端情况（断点恢复/边界任务被饿死）才走同步兜底，保证记忆不缺
    }
  }

  /** 纪要总数封顶：超出的最旧纪要丢弃（硬事实仍在局面快照的时间线里，不是信息丢失） */
  _pruneDigests() {
    const keys = [...this.digests.keys()].sort((a, b) => a - b);
    while (keys.length > this.digestKeep) this.digests.delete(keys.shift());
  }

  /** A completed request is not permission to mutate a dead or terminal agent. */
  _reflectionActive() {
    const g = this.game;
    return !!g && !g.finished && !g.forceEnded && !g.abortSignal?.aborted && this.player.alive && !this.player.isHuman;
  }

  /** Accept one validated reflection atomically; failed/cancelled merges leave prior days intact. */
  _acceptReflection(day, result, storeDigest) {
    if (!this._reflectionActive()) return null;
    const { text, days, suspicion, journalResult, light } = result;
    if (journalResult) {
      const { key, promptHash, hit, output } = journalResult;
      if (!hit) this._jwrite(key, { content: output.content }, output.usage, promptHash, { task: `第${day}天反思`, seat: this.player.seat });
      if (this.journal?.commit) this.journal.commit(this.game.id, key);
    }
    if (light && !this._lightDays.includes(day)) this._lightDays.push(day);
    if (days) {
      this._lightDays = this._lightDays.filter(d => !days.includes(d));
      for (const d of days) if (d !== day) this.digests.delete(d);
    }
    if (suspicion) Object.assign(this.suspicion, suspicion);
    if (storeDigest) { this.digests.set(day, text); this._pruneDigests(); }
    if (journalResult) {
      if (!journalResult.hit) {
        this.compressions++;
        if (this.game.llmStats) this.game.llmStats.compressions = (this.game.llmStats.compressions || 0) + 1;
      }
      this.logger.info('ai', `${this.player.seat}号 第${days.join('~')}天纪要生成完成（${text.length}字，怀疑度 ${Object.keys(this.suspicion).length} 人）`);
    }
    return text;
  }

  /**
   * 单日反思（可合并连续低信息日）。三道节流：
   *  1. 节流：该日可见事件少于 digestMinEvents → 用确定性事实骨架，不发 LLM 调用
   *  2. 合并：连续低信息日并入下一个"有信息的日子"，只出一条纪要
   *  3. 上限：见 _pruneDigests
   */
  async _reflectDay(day, storeDigest = false) {
    if (!this._reflectionActive()) return null;
    const g = this.game;
    const ledger = ctx.aggregate(g, this.player);
    const evsOf = (d) => (ledger.byDay.get(d) || []).filter((e) => !DIGEST_SKIP_TYPES.has(e.type));
    if (evsOf(day).length < this.digestMinEvents) {
      this.logger.debug('ai', `${this.player.seat}号 第${day}天信息量不足（${evsOf(day).length}<${this.digestMinEvents}），用事实骨架代替，省一次 LLM 调用`);
      return this._acceptReflection(day, { text: ctx.skeletonDigest(g, ledger, day), light: true }, storeDigest);
    }
    // 与之前连续的低信息日合并成一条
    const days = [...this._lightDays.filter((d) => d >= 1 && d < day), day];
    try {
      const eventsText = days
        .map((d) => evsOf(d).map((e) => (days.length > 1 ? `◆ 第${d}天：` : '') + renderEvent(g, e)).filter(Boolean).join('\n'))
        .filter(Boolean).join('\n') || '（这些天没有你可见的事件）';
      const promptText = reflectionInstruction(g, this.player, day, eventsText, days);
      // 反思在后台跑（日切边界入队，完成时刻取决于调度），g.seq 是流动的 → 不能用它做 key。
      // 用 (gameId, day, 'reflect', seat) 即可唯一确定"某局某人某天的纪要"。
      const rkey = journal.keyOf({ gameId: g.id, day, phase: 'reflect', seq: 0, seat: this.player.seat, task: 'reflect', contentLocale: g.contentLocale });
      const rph = journal.sha1(promptText);
      let content, output;
      const rhit = this._jread(rkey, rph);
      if (rhit) {
        content = (rhit.payload && rhit.payload.content) || '';
      } else {
        output = await withSignal(llm.chatCompletion(this.llmCfg,
          [{ role: 'user', content: promptText }],
          {
            logger: this.logger,
            effort: this.llmCfg.fastEffort || 'low', // 反思是账本维护，轻度即可；high 曾出现 7 分钟思考失控
            maxTokens: 2000,
            hardCap: 2000, timeoutMs: 30000, deadlineAt: Date.now() + 30000, retries:1,
            signal: g.abortSignal, // 终止对局时立即中断
            accounting: accountingFor(g, this.llmCfg, this.requestLedgerStore, 'reflection'),
            priority: PRIORITY.reflection, // 单并发通道内让位于玩家可见决策，但不许被无限饿死（调度器带老化）
            meta: { label: `${this.player.seat}号`, task: `第${day}天反思`, seat: this.player.seat },
          }), g.abortSignal);
        content = output.content;
      }
      if (!this._reflectionActive()) return null;
      let text = (content || '').trim();
      const suspicion = {};
      if (g.contentLocale === 'en-US') {
        const memo = extractJson(text);
        const languageError = englishError(memo?.summary, 200);
        if (languageError) throw new Error(languageError);
      }
      // 反思现在输出 JSON {summary, suspicion}：纪要进 L1，怀疑度进 agent 状态（解析失败降级为纯文本纪要）
      try {
        const parsed = extractJson(text);
        if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
          text = parsed.summary.trim();
          if (parsed.suspicion && typeof parsed.suspicion === 'object') {
            for (const [k, v] of Object.entries(parsed.suspicion)) {
              const s = parseInt(k, 10);
              const n = Number(v);
              if (Number.isInteger(s) && g.player(s) && s !== this.player.seat && Number.isFinite(n)) {
                suspicion[s] = Math.max(-100, Math.min(100, Math.round(n)));
              }
            }
          }
        }
      } catch (_) { /* 非 JSON 输出：按纯文本纪要处理 */ }
      if (g.contentLocale !== 'en-US' && text.length > DIGEST_MAX_CHARS) text = text.slice(0, DIGEST_MAX_CHARS) + '…';
      if (!text) throw new Error('empty digest');
      return this._acceptReflection(day, { text, days, suspicion,
        journalResult: { key:rkey, promptHash:rph, hit:rhit, output } }, storeDigest);
    } catch (err) {
      if (!this._reflectionActive()) return null;
      if (err.fatal || err.code === 'LLM_LEDGER_UNAVAILABLE') {
        g.pause({ kind: err.kind || 'storage', code: err.code, message: err.message });
        throw err;
      }
      if (err.code === 'LLM_GAME_CALL_LIMIT') throw err;
      this.logger.warn('ai', `${this.player.seat}号 第${day}天反思失败，降级为事实骨架：${err.message}`);
      return this._acceptReflection(day, { text: ctx.skeletonDigest(g, ledger, day) }, storeDigest);
    }
  }

  /** journal 读：命中即计入"省下多少"（不计入实际消耗，保证恢复后 token 增量为 0） */
  _jread(key, promptHash, compatibility = journal.contractOf(this.game, promptHash)) {
    if (!this.journal) return null;
    const e = this.journal.lookup(this.game.id, key, promptHash, compatibility);
    if (!e) return null;
    const g = this.game;
    g.llmStats.journalHits = (g.llmStats.journalHits || 0) + 1;
    const u = e.usage || {};
    if (this._historyUsages) this._historyUsages.push(u);
    g.llmStats.journalSavedTokens = (g.llmStats.journalSavedTokens || 0) + (u.promptTokens || 0) + (u.completionTokens || 0);
    return e;
  }

  _jwrite(key, payload, usage, promptHash, meta) {
    if (!this.journal) return;
    if (this._historyUsages) this._historyUsages.push(usage);
    return this.journal.record(this.game.id, key, { payload, usage, promptHash, meta,
      compatibility: meta?.compatibility || journal.contractOf(this.game, promptHash) });
  }

  /** 局终复盘：对照自己的反思纪要与终局真相提炼跨局经验（供经验池入库；mock 智能体无此能力） */
  async generateLessons() {
    const g = this.game;
    const digestLines = [...this.digests.entries()].sort((a, b) => a[0] - b[0])
      .map(([d, t]) => `◆ 第${d}天：${t}`).join('\n');
    const promptText = lessonInstruction(g, this.player, digestLines);
    // 局终复盘也要进 journal：否则恢复重跑终局会重复提炼、重复入库，还多花一次调用
    const key = journal.keyOf({ gameId: g.id, day: g.day, phase: 'lessons', seq: 0, seat: this.player.seat, task: 'lessons', contentLocale: g.contentLocale });
    const ph = journal.sha1(promptText);
    let content;
    const hit = this._jread(key, ph);
    if (hit) {
      content = (hit.payload && hit.payload.content) || '';
    } else {
      const out = await llm.chatCompletion(this.llmCfg,
        [{ role: 'user', content: promptText }],
        {
          logger: this.logger,
          effort: this.llmCfg.fastEffort || 'low',
          maxTokens: 2000,
          hardCap: 2000, timeoutMs: 30000, deadlineAt: Date.now() + 30000, retries:1,
          accounting: accountingFor(g, this.llmCfg, this.requestLedgerStore, 'lesson'),
          priority: PRIORITY.lesson, // 局终复盘：最低优先级，绝不与下一局的开局决策抢通道
          meta: { label: `${this.player.seat}号`, task: '局终复盘', seat: this.player.seat },
        });
      content = out.content;
      this._jwrite(key, { content }, out.usage, ph, { task: '局终复盘', seat: this.player.seat });
    }
    const parsed = extractJson(content || '');
    if (!parsed || !Array.isArray(parsed.lessons)) return [];
    if (this.journal?.commit) this.journal.commit(g.id, key);
    const role = this.player.role;
    return parsed.lessons
      .filter((t) => typeof t === 'string' && t.trim())
      .filter((text) => g.contentLocale !== 'en-US' || !englishError(text, 50))
      .slice(0, 3)
      .map((text) => ({ role, text: text.trim(), boardSize: g.players.length }));
  }

  async decide(request) {
    const g = this.game;
    const seat = this.player.seat;
    // 0. 跨天反思（新的一天的首次决策时最多补齐到昨天为止的纪要）
    if (request._decisionSignal?.aborted) throw abortReason(request._decisionSignal);
    await withSignal(this.ensureDigests(request._decisionSignal), request._decisionSignal);
    // Freeze the authorized event horizon BEFORE submitting the decision. Events arriving
    // while queued/generating are still new next time, never retroactively marked read.
    const visibleEvents = structuredClone(g.visibleEvents(seat, 0));
    const visibleUntilSeq = visibleEvents.reduce((max, event) => Math.max(max, event.seq), 0);
    const decisionEvidence = evidence.build(g, this.player, request, { visibleEvents, visibleUntilSeq });
    // 1. 组装上下文（L1 + L2 + 快照 + 任务，带预算裁剪）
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
    const allocation = requestWindow.allocate({ limit: budget, systemMessage: this.messages[0],
      responseFormat: this.llmCfg.structuredOutput === 'off' ? null : responseFormat,
      minimumInput: ctx.minimumTokens(g, this.player, request, state), maxTokens: plan.maxTokens, hardCap: plan.hardCap,
      minimumOutput: PUBLIC_LIVE_TASKS.has(request.task) ? 512 : 128 });
    const built = ctx.trimToBudget(g, this.player, request, state, allocation.userBudget);
    plan.maxTokens = allocation.maxTokens; plan.hardCap = allocation.hardCap;
    plan.contextWindow = allocation; this.lastPlan = plan;
    this.contextTokens = allocation.system + allocation.schema + built.tokens;
    this.lastMemory = built.memory;         // 本轮记忆检索结果（上帝面板可见：保留/省略了几条）
    this.lastSectionTokens = { ...built.sectionTokens, user: built.tokens, system: allocation.system, schema: allocation.schema,
      input: this.contextTokens, outputReserve: allocation.output, safety: allocation.safety, window: budget,
      total: this.contextTokens + allocation.output + allocation.safety,
      overBudget: allocation.impossible || built.overBudget };
    this.lastContextText = built.text;      // 上帝面板查看
    this.lastRequestTask = request.task;
    // 1.5 决策 journal：恢复重放时同一个决策点直接命中磁盘答案 → 零 LLM 调用、逐字一致
    const legacyKey = journal.keyOf({
      gameId: g.id, day: g.day, phase: g.phase, seq: g.seq, seat,
      contentLocale: g.contentLocale,
      task: request.task,
      // 校验失败后的带提示重问必须换 key，否则会把"上一次那份非法输出"原样还回去 → 无限重复同一次失败
      variant: String(request._retryNote || ''),
    });
    const jkey = request._journalPoint ? journal.candidateKeyOf(request._journalPoint, String(request._retryNote || '')) : legacyKey;
    const promptHash = journal.sha1(built.text + '\u0000' + JSON.stringify(this.messages[0].content));
    const compatibility = journal.contractOf(g, promptHash, responseFormat, {
      evidence: decisionEvidence,
      events: visibleEvents.filter(e => !DIGEST_SKIP_TYPES.has(e.type)).map(e => ({ seq:e.seq, day:e.day, phase:e.phase, type:e.type, actor:e.actor, data:e.data, text:e.text, visibleTo:e.visibleTo })),
    });
    if (this.journal) {
      const hitEntry = this._jread(jkey, promptHash, compatibility)
        || (jkey !== legacyKey ? this._jread(legacyKey, promptHash, compatibility) : null);
      if (hitEntry) {
        this.lastSeq = visibleUntilSeq;
        this.turns++;
        if (hitEntry.meta?.reasoning) {
          this.lastReasoning = hitEntry.meta.reasoning;
          g.emit('ai_reasoning', { actor:seat, visibleTo:'god', data:{task:request.task,text:hitEntry.meta.reasoning.slice(0,1500)} });
        }
        if (this.logger) this.logger.info('ai', `${seat}号 ${request.task} 命中决策 journal（省一次调用）`, { task: request.task, seat, day: g.day, phase: g.phase });
        return hitEntry.payload;
      }
    }
    // Paid committed history still replays before applying today's stricter allocation.
    if (allocation.impossible || built.overBudget) throw requestWindow.contextBudgetError();
    // 2. 单发调用（思考预算按"信息含量"调度：常规决策降档、关键节点加档）
    const messages = [this.messages[0], { role: 'user', content: built.text }];
    // The adapter reserves each PHYSICAL attempt, including retries and background
    // tasks. Successful decision counts alone cannot protect the match allowance.
    // 先显示排队状态，真正开始请求时再显示思考；同座位的迟到增量不能污染新缓冲。
    let liveEntry = null;
    let out;
    const attemptNumber = request._requestBudget ? 4 - request._requestBudget.remaining : request._cheapRetry ? 2 : 1;
    try {
      liveEntry = g.beginLive({seat,task:request.task,public:PUBLIC_LIVE_TASKS.has(request.task)});
      g.setLiveStatus(liveEntry, {status:request._cheapRetry ? 'retrying' : 'queued',attempt:attemptNumber});
      out = await llm.chatCompletion(this.llmCfg, messages, {
        logger: this.logger,
        effort: plan.effort,
        maxTokens: plan.maxTokens,
        hardCap: plan.hardCap, // 没有它，截断后的预算翻倍会让 maxTokens 形同虚设
        contextBudget: budget,
        // 分层模型（A2）：快速任务可换更小的模型；未配置 modelFast 时与主模型一致
        model: ctx.taskModel(request.task, this.llmCfg),
        // 分任务软超时（A3）：发言 90s / 微决策 30s，超时会在 llm 内部先降档重试一次。
        // 轻量补救则连超时也压到快速任务的档位：它本来就是"几秒钟要一份合法 JSON"。
        timeoutMs: request._cheapRetry
          ? Math.min(ctx.taskTimeoutMs(request.task, this.llmCfg), this.llmCfg.fastTimeoutMs || 30000)
          : ctx.taskTimeoutMs(request.task, this.llmCfg),
        signal: request._decisionSignal || g.abortSignal,
        deadlineAt: request._decisionDeadline,
        requestBudget: request._requestBudget,
        accounting: accountingFor(g, this.llmCfg, this.requestLedgerStore, 'decision'),
        retries: request._cheapRetry ? 0 : request._requestBudget ? 1 : undefined,
        priority: PRIORITY.decision, // 玩家可见决策：最高优先级
        meta: { label: `${seat}号`, task: request.task, seat, retry: !!request._cheapRetry || !!request._retryNote },
        onStart: () => g.setLiveStatus(liveEntry, {status:request._cheapRetry ? 'retrying' : 'thinking',attempt:attemptNumber}),
        onStatus: info => g.setLiveStatus(liveEntry, info),
        // Public speech in both languages waits for flow's evidence/language/action validation.
        // Do not expose partial JSON or a reasoning trace as public speech.
        onDelta: (d) => {
          // Public content waits for evidence + language/action validation in flow.
          // God-only reasoning can still update without presenting an unchecked statement.
          if (PUBLIC_LIVE_TASKS.has(request.task)) g.updateLive(liveEntry, { reasoning: d.reasoning });
          else if (g.contentLocale !== 'en-US') g.updateLive(liveEntry, d);
        },
        // 结构化输出：target 用候选座位枚举约束，模型在结构上无法吐出非法座位
        responseFormat,
      });
      if (request._decisionSignal?.aborted) throw request._decisionSignal.reason;
    } finally {
      g.endLive(liveEntry); // 成功/失败/暂停都必须清掉缓冲，避免残留半成品被反复下发
    }
    // 3. 更新"新事件"游标（本次调用时点之前的都算已读）
    this.lastSeq = visibleUntilSeq;
    this.turns++;
    // 3.5 内心独白：思考模型的 reasoning 轨迹，仅上帝可见（绝不进任何 AI 上下文——NOISE_TYPES 已过滤）
    if (out.reasoning) {
      this.lastReasoning = out.reasoning;
      g.emit('ai_reasoning', { actor: seat, visibleTo: 'god', data: { task: request.task, text: out.reasoning.slice(0, 1500) } });
    }
    // 4. 遥测
    this.lastPromptTokens = out.usage.promptTokens;
    g.llmStats.calls++;
    g.llmStats.promptTokens += out.usage.promptTokens;
    g.llmStats.cachedTokens += out.usage.cachedTokens;
    g.llmStats.completionTokens += out.usage.completionTokens;
    if (out.streamed) g.llmStats.streamedCalls = (g.llmStats.streamedCalls || 0) + 1;
    // 延迟明细：上帝面板与评测 harness 都要用它算 p90（只留最近 300 次，避免存档无限膨胀）
    if (out.latencyMs != null) {
      g.llmStats.latencyMsTotal = (g.llmStats.latencyMsTotal || 0) + out.latencyMs;
      g.llmStats.latencyMsMax = Math.max(g.llmStats.latencyMsMax || 0, out.latencyMs);
      if (!g.llmStats.latencies) g.llmStats.latencies = [];
      g.llmStats.latencies.push(out.latencyMs);
      if (g.llmStats.latencies.length > 300) g.llmStats.latencies.shift();
    }
    // 档位分布：上帝面板用它回答"这局的思考预算花在哪了"
    if (plan && plan.tier) {
      if (!g.llmStats.byTier) g.llmStats.byTier = {};
      g.llmStats.byTier[plan.tier] = (g.llmStats.byTier[plan.tier] || 0) + 1;
    }
    // 最近一次任务实际下发的结构化级别；不能读到另一个模型的进程全局状态。
    g.llmStats.structuredLevel = out.structuredLevel || llm.currentStructuredMode(this.llmCfg, ctx.taskModel(request.task, this.llmCfg));
    // 首字延迟（TTFT）：流式真正的体验指标——玩家多久能看到"开始打字"
    if (out.ttftMs != null) {
      g.llmStats.ttftMsTotal = (g.llmStats.ttftMsTotal || 0) + out.ttftMs;
      g.llmStats.ttftCount = (g.llmStats.ttftCount || 0) + 1;
      if (out.ttftMs > (g.llmStats.ttftMsMax || 0)) g.llmStats.ttftMsMax = out.ttftMs;
    }
    const hit = out.usage.promptTokens ? out.usage.cachedTokens / out.usage.promptTokens : 1;
    if (!this._cacheWarned && g.llmStats.calls > 4 && out.usage.promptTokens > 4000 && hit < 0.25) {
      this._cacheWarned = true;
      // 措辞依据（2026-09 实测，同一段提示词连发三次）：冷启动 0 命中 → 立刻重发 93% 命中 →
      // 60 秒后仍命中。所以 0% 一般是"前缀变了的那一次"（换天 / 换了角色的私有段 / 长时间空闲），
      // 不是缓存机制坏了。这里如实说明，避免把它读成系统性缺陷（用户实测报告里正是这么理解的）。
      this.logger.warn('ai', `${seat}号 本次未命中前缀缓存（${Math.round(hit * 100)}%，${out.usage.cachedTokens}/${out.usage.promptTokens} tokens）——常见于换天后/该角色首次调用/长时间空闲后的第一次，属正常冷启动；本局不再重复提醒`, { task: request.task, seat });
    }
    if (this.logger) {
      this.logger.debug('ai', `${seat}号 ${request.task} 模型回复：${(out.content || '').slice(0, 200)}`, {
        seat, task: request.task, contextTokens: built.tokens, trimmed: !!built.trimmed,
        promptTokens: out.usage.promptTokens, cachedTokens: out.usage.cachedTokens,
      });
    }
    // 5. 解析（失败返回 null → flow 校验失败 → 带提示重试 → 多次失败降级）
    const payload = extractJson(out.content);
    if (payload && typeof payload === 'object') {
      delete payload._evidenceError;
      const problem = evidence.validate(payload, decisionEvidence);
      if (problem) payload._evidenceError = problem;
    }
    if (payload == null && this.logger) {
      this.logger.warn('ai', `${seat}号 ${request.task} 无法从回复中解析 JSON：${(out.content || '').slice(0, 200)}`);
    }
    // 5.5 落 journal：服务崩溃/配额暂停后从这里恢复，重放不会重复花钱
    this._jwrite(jkey, payload, out.usage, promptHash, { task: request.task, seat, day: decisionEvidence.day, phase: decisionEvidence.phase,
      tier: plan && plan.tier, visibleUntilSeq, evidenceVersion: evidence.VERSION, rulesetId: decisionEvidence.rulesetId,
      rulesetVersion: decisionEvidence.rulesetVersion, rulesDigest: decisionEvidence.rulesDigest, speechGuardVersion: evidence.SPEECH_GUARD_VERSION,
      compatibility, reasoning: out.reasoning || '' });
    return payload;
  }
}

/** 供 server 使用的工厂（experienceStore：跨局经验池；journal：决策 journal，均可为 null） */
function makeAgentFactory(llmCfg, logger, experienceStore = null, journalStore = null, requestLedgerStore = null) {
  return (player, game) => new Agent(player, game, llmCfg, logger, experienceStore, journalStore, requestLedgerStore);
}

module.exports = { Agent, makeAgentFactory, extractJson };
