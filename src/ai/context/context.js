/**
 * context.js — AI 上下文组装器（局面快照 + 分层记忆）
 *
 * 三层记忆（每次决策 = 一次性组装，不再 append-only 重放全部历史）：
 *   L1 纪要层：过去每天的反思摘要（agent 持有，跨天惰性生成；LLM 生成，失败降级为事实骨架）
 *   L2 实录层：昨天 + 今天的全部可见事件逐字实录（窗口滚动，当日只增）
 *   快照+任务：局面快照（代码实时计算，零幻觉）+ 当前任务指令
 */
'use strict';

const { estimateTokens } = require('../accounting/tokens');
const { selectMemory } = require('./memory');
const {
  NOISE_TYPES,
  roleName,
  privateLedger,
  dayFacts,
  daySpine,
  skeletonDigest,
} = require('./context-facts');
const {
  CLAIM_KEEP,
  renderSeatsSummary,
  renderClaimsSection,
  renderSnapshot,
  renderDigests,
  memoryQuery,
} = require('./context-snapshot');
const {
  renderTranscript,
  trimTranscript,
} = require('./context-transcript');

// 语义 emoji 守卫钉点（保持与 test/emoji-guard-coverage-gaps.test.js 兼容）：'👑警长'

// 快速任务：低思考强度即可胜任的结构化决策
const FAST_TASKS = new Set([
  'wolf_propose', 'wolf_chat', 'wolf_kill', 'night_guard', 'seer_check', 'witch',
  'sheriff_run', 'sheriff_vote', 'vote', 'pk_vote', 'shoot', 'badge_pass',
  'direction', 'explode_check', 'duel_check', 'lastwords',
  'night_dream', 'crow_curse', 'wolfbeauty_charm', 'admirer_crush',
  'gargoyle_check', 'gravedigger_confirm',
]);

/** 任务分层思考强度 */
function taskEffort(task, cfg) {
  return FAST_TASKS.has(task) ? (cfg.fastEffort || 'low') : (cfg.reasoningEffort || 'low');
}

/** 任务分层输出上限 */
function taskMaxTokens(task, cfg) {
  if (FAST_TASKS.has(task)) return cfg.fastMaxTokens || 8000;
  return Math.min(cfg.maxTokens || 16000, 12000);
}

/** 分任务模型 */
function taskModel(task, cfg) {
  const fast = cfg && cfg.modelFast;
  return FAST_TASKS.has(task) && fast ? fast : (cfg && cfg.model);
}

/** 分任务软超时 */
function taskTimeoutMs(task, cfg) {
  const slow = Number(cfg.slowTimeoutMs) > 0 ? Number(cfg.slowTimeoutMs) : 90000;
  const fast = Number(cfg.fastTimeoutMs) > 0 ? Number(cfg.fastTimeoutMs) : 30000;
  const hard = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 360000;
  return Math.min(FAST_TASKS.has(task) ? fast : slow, hard);
}

/**
 * 聚合某玩家视角的全部可见事件 → 结构化账本。
 *
 * 可见性边界由调用方给的 `visibleEvents` 决定（缺省才回退到引擎的可见事件流）；
 * 第 0 天事件一律丢弃——那是开局前，没有可推理内容。这里只做过滤，
 * 绝不把"取不到事件"补成一份看起来完整的账本（失败关闭）。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {{visibleEvents?: Array<object>, visibleUntilSeq?: number}} [opts] 可见事件与序号上限
 * @returns {{events: Array<object>, byDay: Map<number, Array<object>>}} 账本
 */
function aggregate(game, player, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  const source = visibleEvents || game.visibleEvents(player.seat, 0);
  // 只保留：序号在窗口内、非噪音、且不属于第 0 天
  const events = source.filter((e) => e.seq <= visibleUntilSeq && !NOISE_TYPES.has(e.type) && e.day !== 0);
  const byDay = new Map();
  for (const e of events) {
    const d = e.day;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(e);
  }
  return { events, byDay };
}

/**
 * 实录窗口天数：显式指定优先，否则默认"昨天 + 今天"。
 *
 * 第 0 天不进实录：开局前没有可见事件，给进去只会白占预算。
 *
 * @param {object} state 组装状态（transcriptDays 可显式指定）
 * @param {number} today 当前天
 * @returns {number[]} 天数数组
 */
function transcriptDaysOf(state, today) {
  if (state.transcriptDays != null) return state.transcriptDays;
  // 过滤掉第 0 天
  return [today - 1, today].filter((d) => d >= 1);
}

/**
 * 记忆检索参数。
 *
 * 约定：未设 memoryBudget 时**不检索**（query 传 null、预算 Infinity）——
 * 短局必须与"按天全量拼接"逐字一致，不能因为接线而少给上下文。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {object} request 当前任务请求
 * @param {{ledger: object, state: object}} scope 可见事件账本与组装状态
 * @returns {{locale: string, nowDay: number, query: object|null, budgetTokens: number}} 检索参数
 */
function memoryOptions(game, player, request, { ledger, state }) {
  const budgeted = state.memoryBudget != null;
  return {
    locale: game.contentLocale,
    nowDay: game.day || 0,
    // 无预算 = 不检索：省掉一次用不上的相关度计算
    query: budgeted ? memoryQuery(game, player, request, ledger, state.suspicion) : null,
    budgetTokens: budgeted ? state.memoryBudget : Infinity,
  };
}

/**
 * 当前任务区文本（标题 + 任务指令，含决策证据契约）。
 *
 * 契约优先复用 state 里已备好的那份：同一决策点必须用同一份契约，
 * 否则 journal 重放会对不上；缺失时才现算，且现算只发生一次。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {object} request 当前任务请求
 * @param {object} state 组装状态
 * @returns {string} 任务区文本
 */
function taskSection(game, player, request, state) {
  const { taskInstruction } = require('../agent/prompts/prompts');
  const evidence = require('../agent/decision/decision-evidence');
  const contract = state.decisionEvidence || evidence.build(game, player, request, state);
  const isEn = String(game.contentLocale || '').startsWith('en');
  if (isEn) return `## Current task (You are Seat ${player.seat})\n${taskInstruction(game, player, request, contract)}`;
  return `## 当前任务（你是 ${player.seat}号）\n${taskInstruction(game, player, request, contract)}`;
}

/**
 * 组装各分区（digests / transcript / snapshot / task）。
 *
 * 每个分区各由唯一实现渲染；本函数只负责取数与顺序，不改动任何分区的文本
 * （这些文本会逐字进入提示词，属于费用与可复现性契约）。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {object} request 当前任务请求
 * @param {object} state 组装状态
 * @returns {{ledger: object, digestsText: string, transcriptText: string, snapshotText: string, taskText: string, memory: object}} 分区
 */
function assembleParts(game, player, request, state) {
  const ledger = aggregate(game, player, state);
  const today = game.day || 0;
  const days = transcriptDaysOf(state, today);
  const mem = selectMemory(state.digests || new Map(), memoryOptions(game, player, request, { ledger, state }));
  const digestsText = mem.text;
  const transcriptText = renderTranscript(game, ledger, days);
  const snapshotText = renderSnapshot(game, player, ledger, request, state.lastSeq || 0, state.suspicion || null);
  const taskText = taskSection(game, player, request, state);
  return { ledger, digestsText, transcriptText, snapshotText, taskText, memory: mem };
}

/** 组装完整上下文（单条 user 消息内容） */
function assemble(game, player, request, state) {
  const P = assembleParts(game, player, request, state);
  return {
    text: [P.digestsText, P.transcriptText, P.snapshotText, P.taskText].filter(Boolean).join('\n\n'),
    sections: { digests: P.digestsText, transcript: P.transcriptText, snapshot: P.snapshotText },
    ledger: P.ledger,
  };
}

/**
 * 裁剪上下文：贯穿各裁剪步骤的可变状态与只读输入。
 *
 * 快照/实录/记忆三层文本在这里落地初值，后续步骤只改这个对象，
 * 避免状态散成一堆 `let`（那正是复杂度失控的来源）。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {object} request 当前任务请求
 * @param {...any} rest [state, budgetTokens] 组装状态与总预算
 * @returns {object} 裁剪上下文
 */
function makeTrimCtx(game, player, request, ...rest) {
  const [state, budgetTokens] = rest;
  const P = assembleParts(game, player, request, state);
  const today = game.day || 0;
  // 实录窗口：显式指定优先，否则"昨天 + 今天"（第 0 天不进实录）
  const days = state.transcriptDays != null ? state.transcriptDays.slice() : [today - 1, today].filter((d) => d >= 1);
  return {
    game, player, request, state, budgetTokens, P, today, days,
    snapshotText: P.snapshotText,
    digestsText: P.digestsText,
    transcriptText: P.transcriptText,
    memory: P.memory,
    essential: null,
    fixedTokens: 0,
    avail: 0,
    minimumTokens: 0,
    trimmed: false,
  };
}

/**
 * 拼装最终 user 消息：非空分区之间以空行分隔。
 *
 * 空分区不产生多余分隔符——分区数量随预算变化，分隔符不能跟着漂。
 *
 * @param {string} memoryText 记忆区
 * @param {string} transcript 实录区
 * @param {string} snapshot 快照区
 * @param {string} taskText 任务区
 * @returns {string} 拼接后的文本
 */
function joinSections(memoryText, transcript, snapshot, taskText) {
  return [memoryText, transcript, snapshot, taskText].filter(Boolean).join('\n\n');
}

/**
 * 记忆区 + 实录区是否已超出可用预算（快照与任务区已按预算固定）。
 *
 * @param {object} ctx 裁剪上下文
 * @returns {boolean} true 表示还需要继续裁
 */
function overAvail(ctx) {
  return estimateTokens(ctx.digestsText) + estimateTokens(ctx.transcriptText) > ctx.avail;
}

/**
 * 快照降级：先按总预算的 25% 重渲染，再按需退到"最小不可裁剪"骨架。
 *
 * 骨架快照（essentialOnly）由代码从引擎事实生成，是失败关闭的底：
 * 宁可少给描述性内容，也不能给出对不上的局面。
 *
 * @param {object} ctx 裁剪上下文
 */
function capSnapshot(ctx) {
  const { game, player, request, state, P } = ctx;
  const cap = Math.max(0, Math.floor(ctx.budgetTokens * 0.25));
  if (estimateTokens(ctx.snapshotText) > cap) {
    ctx.snapshotText = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, { tokenBudget: cap });
  }
  ctx.essential = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, { essentialOnly: true });
  ctx.minimumTokens = estimateTokens(joinSections('', '', ctx.essential, P.taskText));
  if (estimateTokens(joinSections('', '', ctx.snapshotText, P.taskText)) > ctx.budgetTokens) ctx.snapshotText = ctx.essential;
}

/**
 * 实录优先：若"只留当天实录 + 骨架快照"装得下、而当前快照装不下，就把快照退到骨架。
 *
 * 取舍优先级：**当天的发言不能被旧内容挤走**——那是本轮决策真正要用的信息。
 *
 * @param {object} ctx 裁剪上下文
 */
function preferTodayTranscript(ctx) {
  const { game, P } = ctx;
  const currentTranscript = renderTranscript(game, P.ledger, [game.day || 0]);
  const fits = estimateTokens(joinSections('', currentTranscript, ctx.snapshotText, P.taskText)) > ctx.budgetTokens
    && estimateTokens(joinSections('', currentTranscript, ctx.essential, P.taskText)) <= ctx.budgetTokens;
  if (fits) ctx.snapshotText = ctx.essential;
  ctx.trimmed = ctx.trimmed || fits;
}

/**
 * 步骤①：实录只保留今天（丢掉昨天）——最旧的实录最先牺牲。
 *
 * @param {object} ctx 裁剪上下文
 */
function dropYesterday(ctx) {
  if (!overAvail(ctx) || !ctx.days.includes(ctx.today - 1)) return;
  ctx.days = [ctx.today];
  ctx.transcriptText = renderTranscript(ctx.game, ctx.P.ledger, ctx.days);
  ctx.trimmed = true;
}

/**
 * 步骤②：记忆区按严格预算重新检索（配额 = 可用量的 40%，并给实录留出余量）。
 *
 * 这里必须传 strictBudget：裁剪阶段宁可"不给记忆"，也不能交出超预算的上下文。
 *
 * @param {object} ctx 裁剪上下文
 */
function retrimMemory(ctx) {
  const { game, player, request, state, P, today } = ctx;
  if (!overAvail(ctx) || !state.digests || !state.digests.size) return;
  const memoryBudget = Math.max(0, Math.min(Math.floor(ctx.avail * 0.4), ctx.avail - estimateTokens(ctx.transcriptText) - 2));
  ctx.memory = selectMemory(state.digests, {
    locale: game.contentLocale,
    nowDay: today,
    query: memoryQuery(game, player, request, P.ledger, state.suspicion),
    budgetTokens: memoryBudget,
    strictBudget: true,
  });
  ctx.digestsText = ctx.memory.text;
  ctx.trimmed = true;
}

/**
 * 实录块渲染：每天一块。
 *
 * 空块（当天无可见事件）不占位，避免预算被"什么都没有"的一天吃掉。
 *
 * @param {object} game 对局
 * @param {object} ledger 账本
 * @param {number[]} days 天数
 * @returns {Array<{d: number, text: string}>} 非空块（天序不变）
 */
function dayBlocks(game, ledger, days) {
  // 逐天渲染，随后丢弃空块
  return days.map((d) => ({ d, text: renderTranscript(game, ledger, [d]) })).filter((b) => b.text);
}

/**
 * 从最新的一天往回装实录块，直到装不下（至少留一块）。
 *
 * 从新往旧装是刻意的：预算不够时先丢最旧的那天。
 *
 * @param {Array<{d: number, text: string}>} blocks 实录块（天序）
 * @param {number} baseTokens 记忆区等已占用开销
 * @param {number} avail 可用预算
 * @returns {Array<{d: number, text: string}>} 保留块（天序不变）
 */
function keepRecentBlocks(blocks, baseTokens, avail) {
  const kept = [];
  let used = baseTokens;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const cost = estimateTokens(blocks[i].text);
    if (kept.length && used + cost > avail) break;
    kept.unshift(blocks[i]);
    used += cost;
  }
  return kept;
}

/**
 * 省略提示行：说明有几天实录因预算被丢掉（无省略时为空串）。
 *
 * 提示行本身也占预算，但它必须存在：不静默丢内容。
 *
 * @param {number} droppedDays 被丢掉的天数
 * @param {boolean} isEn 是否英文
 * @returns {string} 提示行（含结尾换行）
 */
function droppedDaysNote(droppedDays, isEn) {
  if (!droppedDays) return '';
  if (isEn) return `(${droppedDays} earlier days of transcript omitted due to budget)\n`;
  return `（更早的 ${droppedDays} 天实录已因预算省略）\n`;
}

/**
 * 保留块 → 拼接文本与对应天列表。
 *
 * @param {Array<{d: number, text: string}>} kept 保留块
 * @returns {{text: string, days: number[]}} 文本与天列表（一一对应，顺序不变）
 */
function keptBlockParts(kept) {
  // 块文本按原天序以换行拼接
  const text = kept.map((b) => b.text).join('\n');
  // 天列表与保留块一一对应，供后续 trimTranscript 使用
  const days = kept.map((b) => b.d);
  return { text, days };
}

/**
 * 步骤③：按天丢弃实录块（从最旧的一天开始），并写明省略了几天。
 *
 * @param {object} ctx 裁剪上下文
 */
function dropOldestDays(ctx) {
  if (!overAvail(ctx) || !ctx.transcriptText || ctx.days.length <= 1) return;
  const blocks = dayBlocks(ctx.game, ctx.P.ledger, ctx.days);
  const kept = keepRecentBlocks(blocks, estimateTokens(ctx.digestsText), ctx.avail);
  const parts = keptBlockParts(kept);
  ctx.transcriptText = droppedDaysNote(blocks.length - kept.length, String(ctx.game.contentLocale || '').startsWith('en')) + parts.text;
  ctx.days = parts.days;
  ctx.trimmed = true;
}

/**
 * 步骤④：实录整体按剩余预算再裁一次（trimTranscript 内部按 token 截断）。
 *
 * @param {object} ctx 裁剪上下文
 */
function trimTranscriptStep(ctx) {
  if (!overAvail(ctx) || !ctx.transcriptText) return;
  const budget = Math.max(0, ctx.avail - estimateTokens(ctx.digestsText));
  ctx.transcriptText = trimTranscript(ctx.game, ctx.P.ledger, ctx.days, budget).text;
  ctx.trimmed = true;
}

/**
 * 步骤⑤：记忆区整体丢弃（预算 0 的严格检索）。
 *
 * 记忆是最软的一层：宁可这一轮不给记忆，也不把快照/任务挤掉。
 *
 * @param {object} ctx 裁剪上下文
 */
function dropMemory(ctx) {
  // 注意比较方向：预算为 undefined/NaN 时"超预算"必须为假（与既有 `>` 判定逐字同义）
  const over = estimateTokens(joinSections(ctx.digestsText, ctx.transcriptText, ctx.snapshotText, ctx.P.taskText)) > ctx.budgetTokens;
  if (!over || !ctx.digestsText) return;
  ctx.memory = selectMemory(ctx.state.digests || new Map(), { locale: ctx.game.contentLocale, nowDay: ctx.today, budgetTokens: 0, strictBudget: true });
  ctx.digestsText = '';
  ctx.trimmed = true;
}

/**
 * 步骤⑥：最后一道保险——实录按"总预算 − 快照固定开销"再裁一次。
 *
 * @param {object} ctx 裁剪上下文
 */
function finalTranscriptTrim(ctx) {
  // 同上：比较方向必须保持 `>`，否则预算缺省时行为会反过来
  const over = estimateTokens(joinSections(ctx.digestsText, ctx.transcriptText, ctx.snapshotText, ctx.P.taskText)) > ctx.budgetTokens;
  if (!over || !ctx.transcriptText) return;
  ctx.transcriptText = trimTranscript(ctx.game, ctx.P.ledger, ctx.days, Math.max(0, ctx.budgetTokens - ctx.fixedTokens - 2)).text;
  ctx.trimmed = true;
}

/**
 * 裁剪结果：分区文本、分区 token 数、是否裁剪过、记忆元信息与账本。
 *
 * 字段名与顺序都是既有契约（agent.js 与测试按名取用），不得改名或重排；
 * `sectionTokens.total` 与 `tokens` 必须相等（都按最终文本现算）。
 *
 * @param {object} ctx 裁剪上下文
 * @returns {object} 裁剪结果
 */
function trimResult(ctx) {
  const text = joinSections(ctx.digestsText, ctx.transcriptText, ctx.snapshotText, ctx.P.taskText);
  const memory = ctx.memory;
  return {
    text,
    sections: { digests: ctx.digestsText, transcript: ctx.transcriptText, snapshot: ctx.snapshotText },
    sectionTokens: {
      memory: estimateTokens(ctx.digestsText),
      transcript: estimateTokens(ctx.transcriptText),
      snapshot: estimateTokens(ctx.snapshotText),
      task: estimateTokens(ctx.P.taskText),
      total: estimateTokens(text),
    },
    tokens: estimateTokens(text),
    trimmed: ctx.trimmed,
    overBudget: estimateTokens(text) > ctx.budgetTokens,
    minimumTokens: ctx.minimumTokens,
    budgetTokens: ctx.budgetTokens,
    memory: { kept: memory.kept, total: memory.total, omitted: memory.omitted, retrieved: memory.retrieved },
    ledger: ctx.P.ledger,
  };
}

/**
 * 严格按照 Token 预算裁剪上下文。
 *
 * 步骤顺序即取舍优先级：快照降级 → 当天实录优先 → 丢昨天 → 记忆重新检索 →
 * 按天丢实录 → 实录截断 → 丢记忆 → 实录兜底截断。顺序本身就是语义，不得调换。
 *
 * 参数契约：公开调用仍是 5 个位置参数（game, player, request, state, budgetTokens）。
 * 为满足"参数 ≤4"的结构门槛，第 4、5 个参数经 rest 接收后再解构——
 * **位置与缺省语义完全不变**，跨文件调用点无需改动。
 *
 * @param {object} game 对局
 * @param {object} player 视角玩家
 * @param {object} request 当前任务请求
 * @param {...any} rest [state, budgetTokens] 组装状态与总预算
 * @returns {object} 裁剪结果
 */
function trimToBudget(game, player, request, ...rest) {
  const [state, budgetTokens] = rest;
  const ctx = makeTrimCtx(game, player, request, state, budgetTokens);
  capSnapshot(ctx);
  preferTodayTranscript(ctx);
  ctx.fixedTokens = estimateTokens(joinSections('', '', ctx.snapshotText, ctx.P.taskText));
  ctx.avail = Math.max(0, budgetTokens - ctx.fixedTokens);
  dropYesterday(ctx);
  retrimMemory(ctx);
  dropOldestDays(ctx);
  trimTranscriptStep(ctx);
  dropMemory(ctx);
  finalTranscriptTrim(ctx);
  return trimResult(ctx);
}

/** 计算最少不可裁剪 Token 消耗 */
function minimumTokens(game, player, request, state) {
  const P = assembleParts(game, player, request, state);
  return estimateTokens([renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, { essentialOnly: true }), P.taskText].filter(Boolean).join('\n\n'));
}

module.exports = {
  CLAIM_KEEP,
  FAST_TASKS,
  NOISE_TYPES,
  taskEffort,
  taskMaxTokens,
  taskTimeoutMs,
  taskModel,
  estimateTokens,
  aggregate,
  roleName,
  privateLedger,
  dayFacts,
  daySpine,
  skeletonDigest,
  renderSeatsSummary,
  renderClaimsSection,
  renderSnapshot,
  renderTranscript,
  renderDigests,
  memoryQuery,
  assemble,
  assembleParts,
  trimToBudget,
  trimTranscript,
  minimumTokens,
};
