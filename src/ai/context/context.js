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

/** 聚合某玩家视角的全部可见事件 → 结构化账本 */
function aggregate(game, player, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  const events = (visibleEvents || game.visibleEvents(player.seat, 0))
    .filter((e) => e.seq <= visibleUntilSeq && !NOISE_TYPES.has(e.type) && e.day !== 0);
  const byDay = new Map();
  for (const e of events) {
    const d = e.day;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(e);
  }
  return { events, byDay };
}

/** 组装各分区（digests / transcript / snapshot / task） */
function assembleParts(game, player, request, state) {
  const ledger = aggregate(game, player, state);
  const today = game.day || 0;
  const days = state.transcriptDays != null ? state.transcriptDays : [today - 1, today].filter((d) => d >= 1);
  const mem = selectMemory(state.digests || new Map(), {
    locale: game.contentLocale,
    nowDay: today,
    query: state.memoryBudget != null ? memoryQuery(game, player, request, ledger, state.suspicion) : null,
    budgetTokens: state.memoryBudget != null ? state.memoryBudget : Infinity,
  });
  const digestsText = mem.text;
  const transcriptText = renderTranscript(game, ledger, days);
  const snapshotText = renderSnapshot(game, player, ledger, request, state.lastSeq || 0, state.suspicion || null);
  const { taskInstruction } = require('../agent/prompts/prompts');
  const evidence = require('../agent/decision/decision-evidence');
  const contract = state.decisionEvidence || evidence.build(game, player, request, state);
  const isEn = String(game.contentLocale || '').startsWith('en');
  const taskText = isEn
    ? `## Current task (You are Seat ${player.seat})\n${taskInstruction(game, player, request, contract)}`
    : `## 当前任务（你是 ${player.seat}号）\n${taskInstruction(game, player, request, contract)}`;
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

/** 严格按照 Token 预算裁剪上下文 */
function trimToBudget(game, player, request, state, budgetTokens) {
  const P = assembleParts(game, player, request, state);
  const snapshotCap = Math.max(0, Math.floor(budgetTokens * 0.25));
  let snapshotText = P.snapshotText;
  if (estimateTokens(snapshotText) > snapshotCap) {
    snapshotText = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, {
      tokenBudget: snapshotCap,
    });
  }
  const essential = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, { essentialOnly: true });
  const join = (memoryText, transcript, snapshot) => [memoryText, transcript, snapshot, P.taskText].filter(Boolean).join('\n\n');
  const minimumTokensVal = estimateTokens(join('', '', essential));

  if (estimateTokens(join('', '', snapshotText)) > budgetTokens) snapshotText = essential;

  const currentTranscript = renderTranscript(game, P.ledger, [game.day || 0]);
  const preferTranscript = estimateTokens(join('', currentTranscript, snapshotText)) > budgetTokens
    && estimateTokens(join('', currentTranscript, essential)) <= budgetTokens;
  if (preferTranscript) snapshotText = essential;

  const fixedTokens = estimateTokens(join('', '', snapshotText));
  const avail = Math.max(0, budgetTokens - fixedTokens);
  const today = game.day || 0;
  let days = state.transcriptDays != null ? state.transcriptDays.slice() : [today - 1, today].filter((d) => d >= 1);
  let digestsText = P.digestsText;
  let transcriptText = P.transcriptText;
  let memory = P.memory;
  let trimmed = preferTranscript;
  const over = () => estimateTokens(digestsText) + estimateTokens(transcriptText) > avail;

  if (over() && days.includes(today - 1)) {
    days = [today];
    transcriptText = renderTranscript(game, P.ledger, days);
    trimmed = true;
  }
  if (over() && state.digests && state.digests.size) {
    const memoryBudget = Math.max(0, Math.min(Math.floor(avail * 0.4), avail - estimateTokens(transcriptText) - 2));
    memory = selectMemory(state.digests, {
      locale: game.contentLocale,
      nowDay: today,
      query: memoryQuery(game, player, request, P.ledger, state.suspicion),
      budgetTokens: memoryBudget,
      strictBudget: true,
    });
    digestsText = memory.text;
    trimmed = true;
  }
  if (over() && transcriptText && days.length > 1) {
    const blocks = days.map((d) => ({ d, text: renderTranscript(game, P.ledger, [d]) })).filter((b) => b.text);
    const kept = [];
    let used = estimateTokens(digestsText);
    for (let i = blocks.length - 1; i >= 0; i--) {
      const cost = estimateTokens(blocks[i].text);
      if (kept.length && used + cost > avail) break;
      kept.unshift(blocks[i]);
      used += cost;
    }
    const isEn = String(game.contentLocale || '').startsWith('en');
    const droppedDays = blocks.length - kept.length;
    transcriptText = (droppedDays ? (isEn ? `(${droppedDays} earlier days of transcript omitted due to budget)\n` : `（更早的 ${droppedDays} 天实录已因预算省略）\n`) : '') + kept.map((b) => b.text).join('\n');
    days = kept.map((b) => b.d);
    trimmed = true;
  }
  if (over() && transcriptText) {
    const selected = trimTranscript(game, P.ledger, days, Math.max(0, avail - estimateTokens(digestsText)));
    transcriptText = selected.text;
    trimmed = true;
  }

  if (estimateTokens(join(digestsText, transcriptText, snapshotText)) > budgetTokens && digestsText) {
    memory = selectMemory(state.digests || new Map(), { locale: game.contentLocale, nowDay: today, budgetTokens: 0, strictBudget: true });
    digestsText = '';
    trimmed = true;
  }
  if (estimateTokens(join(digestsText, transcriptText, snapshotText)) > budgetTokens && transcriptText) {
    transcriptText = trimTranscript(game, P.ledger, days, Math.max(0, budgetTokens - fixedTokens - 2)).text;
    trimmed = true;
  }

  const text = join(digestsText, transcriptText, snapshotText);
  return {
    text,
    sections: { digests: digestsText, transcript: transcriptText, snapshot: snapshotText },
    sectionTokens: {
      memory: estimateTokens(digestsText),
      transcript: estimateTokens(transcriptText),
      snapshot: estimateTokens(snapshotText),
      task: estimateTokens(P.taskText),
      total: estimateTokens(text),
    },
    tokens: estimateTokens(text),
    trimmed,
    overBudget: estimateTokens(text) > budgetTokens,
    minimumTokens: minimumTokensVal,
    budgetTokens,
    memory: { kept: memory.kept, total: memory.total, omitted: memory.omitted, retrieved: memory.retrieved },
    ledger: P.ledger,
  };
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
