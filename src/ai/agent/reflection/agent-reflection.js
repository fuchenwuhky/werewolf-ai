/**
 * agent-reflection.js — AI 智能体跨天分层记忆维护与局终经验提炼
 *
 * 负责日切边界的反思调度、低信息日事实骨架降级与节流合并、
 * 怀疑度更新、以及终局真相提炼经验沉淀。
 */
'use strict';

const llm = require('../../gateway/llm/llm');
const { PRIORITY } = require('../../scheduling/scheduler');
const { reflectionInstruction } = require('../prompts/prompts');
const ctx = require('../../context/context');
const journal = require('../../context/journal');
const { englishError } = require('../../../engine/render/output-language');
const { renderEvent } = require('../../../engine/render/render');
const { withSignal, abortReason } = require('../../../platform/request/scope');
const { accountingFor } = require('../../accounting/request-ledger');
const { extractJson } = require('../runtime/agent-json');

const DIGEST_MAX_CHARS = 700;
/** 纪要生成时忽略的事件类型（与上下文组装保持一致的噪音口径） */
const DIGEST_SKIP_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'ai_status']);

/**
 * 判断当前智能体是否仍可进行活跃反思
 * @param {object} agent - 智能体实例
 * @returns {boolean}
 */
function isReflectionActive(agent) {
  const g = agent.game;
  return !!g && !g.finished && !g.forceEnded && !g.abortSignal?.aborted && agent.player.alive && !agent.player.isHuman;
}

/**
 * 纪要总数封顶：超出的最旧纪要丢弃。
 *
 * 约定：只按天数裁剪，不改写保留项的内容；丢弃是**永久**的（不落盘、不重试），
 * 因此 ensureDigests 的补齐窗口必须与 digestKeep 保持一致，否则会反复重建旧纪要、白花模型调用。
 *
 * @param {object} agent - 智能体实例
 */
function pruneDigests(agent) {
  // 天数升序：最旧的排在前面，超限时从队首依次丢弃
  const keys = [...agent.digests.keys()].sort((a, b) => a - b);
  while (keys.length > agent.digestKeep) {
    agent.digests.delete(keys.shift());
  }
}

/**
 * 从 DecisionJournal 查找已记录的决策快照
 * @param {object} agent - 智能体实例
 * @param {string} key - 日志键
 * @param {string} promptHash - 提示词哈希
 * @param {string} [compatibility] - 合同哈希
 * @returns {object|null}
 */
function journalRead(agent, key, promptHash, compatibility = journal.contractOf(agent.game, promptHash)) {
  if (!agent.journal) return null;
  const e = agent.journal.lookup(agent.game.id, key, promptHash, compatibility);
  if (!e) return null;
  const g = agent.game;
  g.llmStats.journalHits = (g.llmStats.journalHits || 0) + 1;
  const u = e.usage || {};
  if (agent._historyUsages) agent._historyUsages.push(u);
  g.llmStats.journalSavedTokens = (g.llmStats.journalSavedTokens || 0) + (u.promptTokens || 0) + (u.completionTokens || 0);
  return e;
}

/**
 * 向 DecisionJournal 写入决策快照（未开日志时为空操作）。
 *
 * 位置契约：第 4、5、6 个实参依次是 usage、promptHash、meta，用剩余参数承载以免参数超限；
 * 跨文件调用点（agent.js 的 _jwrite、agent-lessons.js）仍按 6 个位置实参传入，
 * 形参含义与顺序不变。
 *
 * 约定：写入的 compatibility 优先取 meta 里显式给出的合同哈希，缺省才用当前提示词
 * 现算一次——保证"同一份提示词合同"能被后续 journalRead 命中，从而省掉付费调用。
 *
 * @param {object} agent - 智能体实例
 * @param {string} key - 日志键
 * @param {object} payload - 响应载荷
 * @param {...*} rest - 依次为 usage（Token 用量）、promptHash（提示词哈希）、meta（元数据）
 * @returns {*} 日志模块的写入结果；未开日志时为 undefined
 */
function journalWrite(agent, key, payload, ...rest) {
  // 位置契约解构：与旧签名第 4、5、6 个形参一一对应
  const [usage, promptHash, meta] = rest;
  if (!agent.journal) return;
  if (agent._historyUsages) agent._historyUsages.push(usage);
  return agent.journal.record(agent.game.id, key, {
    payload,
    usage,
    promptHash,
    meta,
    compatibility: meta?.compatibility || journal.contractOf(agent.game, promptHash),
  });
}

/**
 * 原子性接受单日反思结果：把"日志提交 → 轻量日簿记 → 怀疑度合并 → 纪要落表 → 产出日志"
 * 按固定顺序落地，各步互不短路，因此同一份结果被重复接受也不会重复计费。
 *
 * 约定：只有仍处于活跃反思状态时才受理；日志提交必须先于纪要落表，否则崩溃窗口里会出现
 * "有纪要却没有可复用快照"，下一次仍要重新付费调用。
 *
 * @param {object} agent - 智能体实例
 * @param {number} day - 目标天数
 * @param {object} result - 反思结果（文本、覆盖天数、怀疑度、日志结果、是否轻量日）
 * @param {boolean} storeDigest - 是否持久化进 L1 纪要表
 * @returns {string|null} 纪要文本；不可反思时为 null
 */
function acceptReflection(agent, day, result, storeDigest) {
  if (!isReflectionActive(agent)) return null;
  const { text, days, suspicion, journalResult, light } = result;
  if (journalResult) commitReflectionJournal(agent, day, journalResult);
  applyLightDayBookkeeping(agent, day, days, light);
  if (suspicion) Object.assign(agent.suspicion, suspicion);
  if (storeDigest) {
    agent.digests.set(day, text);
    pruneDigests(agent);
  }
  if (journalResult) logReflectionOutcome(agent, journalResult, text, days);
  return text;
}

/**
 * 提交反思日志快照：未命中日志才写入，随后无条件提交（命中时提交是幂等空操作）。
 *
 * 约定：写入必须发生在提交之前，保证提交完成后立刻能被后续 journalRead 命中；
 * 未开决策日志时为完全空操作（不写盘、不改统计）。
 *
 * @param {object} agent - 智能体实例
 * @param {number} day - 目标天数（仅用于日志条目的任务标签）
 * @param {object} journalResult - 本次调用的日志结果（日志键、提示词哈希、是否命中、模型输出）
 */
function commitReflectionJournal(agent, day, journalResult) {
  const { key, promptHash, hit, output } = journalResult;
  if (!hit) journalWrite(agent, key, { content: output.content }, output.usage, promptHash, { task: `第${day}天反思`, seat: agent.player.seat });
  if (agent.journal?.commit) agent.journal.commit(agent.game.id, key);
}

/**
 * 轻量日簿记：把当天记为"信息量不足的骨架日"，并清掉已被新纪要合并的旧日条目。
 *
 * 约定：只处理 days 列出的天数，且**不删除** day 自己（它正要被本次新纪要覆盖）；
 * 被合并删除的旧纪要不会重建，避免同一天被反思两次而重复付费。
 *
 * @param {object} agent - 智能体实例
 * @param {number} day - 本次纪要归属的天数
 * @param {number[]|undefined} days - 本次纪要覆盖的天数列表
 * @param {boolean|undefined} light - 是否为低信息量的骨架日
 */
function applyLightDayBookkeeping(agent, day, days, light) {
  if (light && !agent._lightDays.includes(day)) agent._lightDays.push(day);
  if (days) {
    // 去重：被本次纪要覆盖的天数不再单独保留"轻量日"标记
    agent._lightDays = agent._lightDays.filter(d => !days.includes(d));
    for (const d of days) if (d !== day) agent.digests.delete(d);
  }
}

/**
 * 记录一次反思的产出：未命中日志才计入压缩次数，并留一条含字数的 info 日志。
 *
 * 约定：必须在怀疑度合并之后调用——日志里的"怀疑度 N 人"数的是合并后的当前条目数，
 * 提前调用会少报人数。
 *
 * @param {object} agent - 智能体实例
 * @param {object} journalResult - 本次调用的日志结果
 * @param {string} text - 最终纪要文本
 * @param {number[]} days - 本次纪要覆盖的天数列表
 */
function logReflectionOutcome(agent, journalResult, text, days) {
  if (!journalResult.hit) {
    agent.compressions++;
    if (agent.game.llmStats) agent.game.llmStats.compressions = (agent.game.llmStats.compressions || 0) + 1;
  }
  agent.logger?.info('ai', `${agent.player.seat}号 第${days.join('~')}天纪要生成完成（${text.length}字，怀疑度 ${Object.keys(agent.suspicion).length} 人）`);
}
/**
 * 解析反思回复，提取纪要文本与怀疑度评分。
 *
 * 约定（顺序敏感）：英文对局先校验摘要语言，不合格直接抛错、不做降级；随后才做 JSON 容错解析——
 * 解析失败或字段不合法时**原样保留**纯文本回复，绝不因为模型没按格式输出就丢掉内容。
 * 非英文对局最后按字符数截断（截断符也计入），空文本一律抛错由上层降级。
 *
 * @param {string} content - 模型原始回复
 * @param {object} g - 对局实例
 * @param {number} seat - 自身座位号
 * @returns {{text: string, suspicion: object}} 纪要文本与座位到怀疑度的映射
 */
function parseReflectionOutput(content, g, seat) {
  let text = (content || '').trim();
  const suspicion = {};
  if (g.contentLocale === 'en-US') assertEnglishMemo(text);
  text = mergeReflectionJson(text, g, seat, suspicion);
  if (g.contentLocale !== 'en-US' && text.length > DIGEST_MAX_CHARS) text = text.slice(0, DIGEST_MAX_CHARS) + '…';
  if (!text) throw new Error('empty digest');
  return { text, suspicion };
}

/**
 * 英文对局的摘要语言门槛：摘要里出现中文残留时直接抛错，交给上层按失败处理。
 *
 * 约定：只在 en-US 对局调用；错误措辞由 output-language 模块统一生成，这里不改写。
 *
 * @param {string} text - 模型原始回复
 */
function assertEnglishMemo(text) {
  const memo = extractJson(text);
  const languageError = englishError(memo?.summary, 200);
  if (languageError) throw new Error(languageError);
}

/**
 * 容错解析反思 JSON：摘要合法才替换文本，并顺带收集怀疑度评分。
 *
 * 约定：整段包在 try 里，任何解析异常都退回"原纯文本"；但摘要一旦被判定合法就**先**替换文本，
 * 之后收集怀疑度时若抛异常也不会把摘要还原——与拆分前逐句等价。
 *
 * @param {string} text - 当前纪要文本（模型原始回复）
 * @param {object} g - 对局实例
 * @param {number} seat - 自身座位号
 * @param {object} suspicion - 怀疑度输出容器，命中即就地写入
 * @returns {string} 最终纪要文本
 */
function mergeReflectionJson(text, g, seat, suspicion) {
  let out = text;
  try {
    const parsed = extractJson(text);
    if (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      out = parsed.summary.trim();
      collectSuspicion(parsed.suspicion, g, seat, suspicion);
    }
  } catch (_) { /* 保持原纯文本处理 */ }
  return out;
}

/**
 * 收集并规范化怀疑度评分：逐条过滤非法座位与非法分值。
 *
 * 约定：座位键必须是整数、在对局中真实存在、且不是自己；分值必须是有限数，
 * 四舍五入后夹到 [-100, 100]；不满足条件的条目直接丢弃（不报错、不取默认值）。
 *
 * @param {object|undefined} raw - 模型给出的原始怀疑度映射
 * @param {object} g - 对局实例
 * @param {number} seat - 自身座位号
 * @param {object} suspicion - 怀疑度输出容器，命中即就地写入
 */
function collectSuspicion(raw, g, seat, suspicion) {
  if (!raw || typeof raw !== 'object') return;
  for (const [k, v] of Object.entries(raw)) {
    const s = parseInt(k, 10);
    const n = Number(v);
    if (Number.isInteger(s) && g.player(s) && s !== seat && Number.isFinite(n)) {
      suspicion[s] = Math.max(-100, Math.min(100, Math.round(n)));
    }
  }
}

/**
 * 执行单日反思流程：先判活跃状态与当天信息量，信息不足直接用事实骨架（零模型调用），
 * 否则合并历史轻量日、走一次模型调用并把结果落地。
 *
 * 约定：本函数最多发起**一次**模型调用（命中决策日志快照时为 0 次）；任何失败都降级为
 * 事实骨架，只有"标记为致命"的错误与"全局调用额度耗尽"才继续向上抛。
 *
 * @param {object} agent - 智能体实例
 * @param {number} day - 天数
 * @param {boolean} storeDigest - 是否存储纪要
 * @returns {Promise<string|null>} 纪要文本；不可反思时为 null
 */
async function reflectDay(agent, day, storeDigest = false) {
  if (!isReflectionActive(agent)) return null;
  const g = agent.game;
  const ledger = ctx.aggregate(g, agent.player);
  if (visibleEventsOf(ledger, day).length < agent.digestMinEvents) {
    agent.logger?.debug('ai', `${agent.player.seat}号 第${day}天信息量不足（${visibleEventsOf(ledger, day).length}<${agent.digestMinEvents}），用事实骨架代替，省一次 LLM 调用`);
    return acceptReflection(agent, day, { text: ctx.skeletonDigest(g, ledger, day), light: true }, storeDigest);
  }
  // 待合并天数：此前被标记为轻量日、且严格早于当天的天数，末尾补上当天（当天必须最后，见合并口径）
  const days = [...agent._lightDays.filter((d) => d >= 1 && d < day), day];
  const req = { g, day, days, ledger, storeDigest };
  try {
    return await performReflection(agent, req);
  } catch (err) {
    return handleReflectionFailure(agent, req, err);
  }
}

/**
 * 取某一天里"对反思有意义"的可见事件：按账本原顺序返回，只过滤噪音类型。
 *
 * 约定：过滤口径与上下文组装保持一致（DIGEST_SKIP_TYPES 里的思考过程、状态与错误事件不算
 * 信息量）；顺序必须保持账本顺序，否则提示词里的事件次序会变。
 *
 * @param {object} ledger - 按天事件账本
 * @param {number} d - 天数
 * @returns {object[]} 过滤后的事件列表
 */
function visibleEventsOf(ledger, d) {
  // 逐条过滤：只保留对反思有信息量的类型，且保持账本原有顺序
  return (ledger.byDay.get(d) || []).filter((e) => !DIGEST_SKIP_TYPES.has(e.type));
}

/**
 * 组装反思提示词里的"事件回顾"文本。
 *
 * 约定：多天合并时每天加 `◆ 第N天：` 前缀（单天不加），逐条渲染事件、丢掉空串，
 * 天与天之间用换行拼接；整体为空时回落到固定占位句。分隔符、前缀与拼接顺序都属于提示词合同。
 *
 * @param {object} g - 对局实例
 * @param {number[]} days - 待回顾的天数（升序，末位为当天）
 * @param {object} ledger - 该智能体的按天事件账本
 * @returns {string} 事件回顾文本（保证非空）
 */
function buildEventsText(g, days, ledger) {
  const text = days
    // 逐天渲染：只有合并多天时才标出天数前缀，避免单天提示词里多出标题
    .map((d) => visibleEventsOf(ledger, d).map((e) => (days.length > 1 ? `◆ 第${d}天：` : '') + renderEvent(g, e)).filter(Boolean).join('\n'))
    .filter(Boolean).join('\n');
  return text || '（这些天没有你可见的事件）';
}

/**
 * 执行一次真实反思调用：组装提示词、查日志快照、未命中才走模型，最后解析并落地。
 *
 * 约定：日志键与提示词哈希都取自同一份 promptText，保证"命中判定"与"实际发送内容"严格对应
 * （改写提示词即自动失效，不会复用旧结果）；命中快照时 output 保持 undefined，与拆分前一致。
 *
 * @param {object} agent - 智能体实例
 * @param {object} req - 单日反思请求（g/day/days/ledger/storeDigest）
 * @returns {Promise<string|null>} 纪要文本；调用途中失去活跃状态时为 null
 */
async function performReflection(agent, req) {
  const { g, day, days, ledger, storeDigest } = req;
  const eventsText = buildEventsText(g, days, ledger);
  const promptText = reflectionInstruction(g, agent.player, { day, eventsText, days });
  const rkey = journal.keyOf({ gameId: g.id, day, phase: 'reflect', seq: 0, seat: agent.player.seat, task: 'reflect', contentLocale: g.contentLocale });
  const rph = journal.sha1(promptText);
  let content, output;
  const rhit = journalRead(agent, rkey, rph);
  if (rhit) {
    content = (rhit.payload && rhit.payload.content) || '';
  } else {
    output = await callReflectionModel(agent, g, promptText, day);
    content = output.content;
  }
  if (!isReflectionActive(agent)) return null;
  const { text, suspicion } = parseReflectionOutput(content, g, agent.player.seat);
  return acceptReflection(agent, day, {
    text, days, suspicion,
    journalResult: { key: rkey, promptHash: rph, hit: rhit, output },
  }, storeDigest);
}

/**
 * 发起单次反思模型调用（本模块唯一一处真正的付费调用点）。
 *
 * 约定：调用参数逐字保留——effort 取 fastEffort（缺省 low）、maxTokens 4000、hardCap 6000、
 * 超时 30 秒且只重试 1 次、优先级 reflection、带请求账本。2000/2000 在真实 deepseek-chat
 * 对局中 4/4 次思考耗尽（ISS-C05-02），因此把首发预算提到 4000，并留 6000 硬上限给一次放大重试。
 * 这些数值直接决定费用与延迟，不得再改小；整次调用包在 withSignal 里，对局中断会立刻取消。
 *
 * @param {object} agent - 智能体实例
 * @param {object} g - 对局实例
 * @param {string} promptText - 已组装好的提示词文本
 * @param {number} day - 天数（仅用于日志标签）
 * @returns {Promise<object>} 模型输出对象（含 content 与 usage）
 */
async function callReflectionModel(agent, g, promptText, day) {
  return withSignal(llm.chatCompletion(agent.llmCfg,
    [{ role: 'user', content: promptText }],
    {
      logger: agent.logger,
      effort: agent.llmCfg.fastEffort || 'low',
      maxTokens: 4000,
      hardCap: 6000, timeoutMs: 30000, deadlineAt: Date.now() + 30000, retries: 1,
      signal: g.abortSignal,
      accounting: accountingFor(g, agent.llmCfg, agent.requestLedgerStore, 'reflection'),
      priority: PRIORITY.reflection,
      meta: { label: `${agent.player.seat}号`, task: `第${day}天反思`, seat: agent.player.seat },
    }), g.abortSignal);
}

/**
 * 反思失败的统一处置：致命错误与全局额度耗尽继续上抛，其余一律降级为事实骨架。
 *
 * 约定：上抛前先让对局进入暂停（由上层决定恢复或终止）；降级**只在仍处于活跃反思状态**时
 * 进行——对局已结束或已中断时直接返回 null，不再产生纪要、也不再发起任何调用。
 *
 * @param {object} agent - 智能体实例
 * @param {object} req - 单日反思请求（g/day/ledger/storeDigest）
 * @param {Error} err - 反思过程中抛出的错误
 * @returns {string|null} 降级得到的骨架纪要文本；不可反思时为 null
 */
function handleReflectionFailure(agent, req, err) {
  const { g, day, ledger, storeDigest } = req;
  if (!isReflectionActive(agent)) return null;
  if (err.fatal || err.code === 'LLM_LEDGER_UNAVAILABLE') {
    g.pause({ kind: err.kind || 'storage', code: err.code, message: err.message });
    throw err;
  }
  if (err.code === 'LLM_GAME_CALL_LIMIT') throw err;
  agent.logger?.warn('ai', `${agent.player.seat}号 第${day}天反思失败，降级为事实骨架：${err.message}`);
  return acceptReflection(agent, day, { text: ctx.skeletonDigest(g, ledger, day) }, storeDigest);
}

/**
 * 安排指定天的异步反思：同一天最多只有一个在飞任务，重复调用返回同一个 Promise。
 *
 * 约定：已有该天纪要、不在活跃反思状态、或天数小于 1 时返回 null（不排队、不调用模型）；
 * 无论成败都先把该天从"在飞"表摘除，避免后续补齐被永久挡住；非致命错误吞掉并回落到
 * 已有纪要（可能为 undefined），致命错误继续上抛。
 *
 * @param {object} agent - 智能体实例
 * @param {number} day - 天数
 * @returns {Promise<string>|null} 反思 Promise；无需反思时为 null
 */
function scheduleReflection(agent, day) {
  if (!isReflectionActive(agent) || day < 1) return null;
  if (agent.digests.has(day)) return null;
  if (agent._reflecting.has(day)) return agent._reflecting.get(day);
  const p = reflectDay(agent, day, true)
    // 完成回调：先摘掉"在飞"标记再交出文本，保证后续补齐不会等待一个已结束的任务
    .then((text) => {
      agent._reflecting.delete(day);
      return text;
    })
    // 失败回调：同样先摘标记；致命错误原样上抛，其余降级为已有纪要
    .catch(error => {
      agent._reflecting.delete(day);
      if (error.fatal) throw error;
      return agent.digests.get(day);
    });
  agent._reflecting.set(day, p);
  return p;
}

/**
 * 补齐待进入上下文的旧日纪要：只处理"仍在保留窗口内且尚未生成"的天数。
 *
 * 约定：窗口由 digestKeep 决定（从 today-1 往前数 keep 天，且不早于第 1 天），到 today-2 为止——
 * 当天与前一天不在补齐范围。已有纪要的天跳过，已有在飞任务的等它完成而不重复发起，
 * 每轮开始前检查中断信号。
 *
 * @param {object} agent - 智能体实例
 * @param {AbortSignal} [signal] - 中断信号
 * @returns {Promise<void>} 窗口内该补的都补完（或抛中断原因）时兑现
 */
async function ensureDigests(agent, signal) {
  if (!agent.player.alive || agent.player.isHuman || agent.game.finished) return;
  const today = agent.game.day || 0;
  const keep = agent.digestKeep;
  const oldest = Math.max(1, today - 1 - keep);
  // 逐日补齐：顺序由旧到新，保证合并口径与历史一致
  for (let d = oldest; d <= today - 2; d++) await ensureDigestForDay(agent, d, signal);
}

/**
 * 补齐单日纪要：已有就跳过，在飞就等待，缺失才发起。
 *
 * 约定：判定顺序不可调换——先查中断信号，再查已有纪要，最后才查在飞任务；
 * 这样中断能立刻生效，也不会为已有结果重复发起付费调用。
 *
 * @param {object} agent - 智能体实例
 * @param {number} d - 待补齐的天数
 * @param {AbortSignal} [signal] - 中断信号
 * @returns {Promise<void>} 该天可用（已有或已完成）时兑现
 */
async function ensureDigestForDay(agent, d, signal) {
  if (signal?.aborted) throw abortReason(signal);
  if (agent.digests.has(d)) return;
  if (agent._reflecting.has(d)) { await agent._reflecting.get(d); return; }
  const p = scheduleReflection(agent, d);
  if (p) await p;
}

module.exports = {
  DIGEST_MAX_CHARS,
  DIGEST_SKIP_TYPES,
  isReflectionActive,
  pruneDigests,
  journalRead,
  journalWrite,
  acceptReflection,
  reflectDay,
  scheduleReflection,
  ensureDigests,
};
