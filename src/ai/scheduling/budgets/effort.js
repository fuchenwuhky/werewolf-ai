/**
 * effort.js — 按"信息含量"调度思考预算（替换按任务名一刀切的 FAST_TASKS）
 *
 * 为什么这样做（实测依据，1213 次真实 GLM-5.3-Flash 调用）：
 *   low 档（fastEffort）  n=958  p50 3.6s  p90 19.1s  avg  9.1s
 *   high 档（发言类）     n=255  p50 31.1s p90 134.8s avg 54.2s   → 平均慢 5.9×，p90 慢 7.0×
 *   输出 token（含思考）：low p50=75 / p90=709；high p50=1270 / p90=5123 / max=13318
 *
 * 结论：延迟不是"发言"这个动作造成的，而是"思考预算被平均撒在每一次行动上"造成的。
 * 思考预算应该花在**信息多、后果重**的决策上。因此这里用确定性、零成本的特征打分：
 *   1. 决定性事件 decisive：距我上次决策新增的"决定性事件"数（死亡/投票/翻牌/警徽…）
 *      —— 刻意不数发言：12 个人各说一句不等于 6 倍的信息量
 *   2. 存活人数 alive：终局每一次决策的后果都被放大
 *   3. 天数 day：后期信息链更长
 *   4. 关键节点 pivotal：警长竞选 / PK / 开枪 / 移交警徽
 * 全部特征来自局面快照与事件游标，可回放、可测试，不含任何随机性。
 *
 * 发言类需要**两个独立信号**才升到 high：否则"一晚的死亡+投票+翻牌"就能把
 * 每一句白天发言都推到 high，等于没做调度（实测 1213 次调用回放中确认过这一点）。
 *
 * 兼容：cfg.effortPolicy === 'flat' 时退回旧的按任务名分层（便于 A/B 与回滚）。
 */
'use strict';
const { FAST_TASKS } = require('../../context/context');

/** 发言类任务：需要组织语言并权衡他人发言 */
const SPEECH_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);
/** 结构化决策：答案基本由规则 + 局面快照决定，思考收益低 */
const STRUCTURED_TASKS = new Set([...FAST_TASKS].filter((t) => !SPEECH_TASKS.has(t)));
/** 关键节点：一次决策直接改变胜负手 */
const PIVOTAL_TASKS = new Set(['sheriff_run', 'sheriff_vote', 'pk_speech', 'pk_vote', 'shoot', 'badge_pass']);

/**
 * 档位表。
 * - `effort` 是**车道选择**，不是具体强度：'low' → 用 cfg.fastEffort，'high' → 用 cfg.reasoningEffort。
 *   所以把 reasoningEffort 设成 medium 时，"high 档"实际发出去的就是 medium。
 * - `maxTokens` 是本次调用的输出上限（思考模型的 reasoning **计入**输出）。
 * - `hardCap` 是"思考耗尽时降档重试"的预算上限。
 *
 * 2026-09 收紧（依据：6 局真实对局 56 次调用的实测）
 *   高思考档发言：平均输出 3064 tokens、p90 = 12000（顶格）、单次最长 362s ≈ 撞满 6 分钟硬超时；
 *   同一局的微决策（刀/验/守）：1.3~8.8s。解码速率仅 30 tokens/s —— 输出量直接等于等待时间。
 *   因此各档预算整体下调（高/关键档从 12000/16000 降到 5000/6500，hardCap 从 24000/32768 降到
 *   10000/13000），配合 reasoningEffort 默认中档：思考失控最多烧 6500，而不是 32768。
 */
const TIERS = {
  minimal: { effort: 'low', maxTokens: 1500, hardCap: 4000 },
  low: { effort: 'low', maxTokens: 2500, hardCap: 6000 },
  normal: { effort: 'low', maxTokens: 3500, hardCap: 8000 },
  high: { effort: 'high', maxTokens: 5000, hardCap: 10000 },
  critical: { effort: 'high', maxTokens: 6500, hardCap: 13000 },
};

/** 分数 → 档位（按任务族分别映射，读起来就是策略本身） */
const STRUCTURED_TIER = ['minimal', 'low', 'low', 'normal', 'high'];
// 发言类：基础分 2 = 常规（low）。必须"两个独立信号"才升到 high，
// 否则"一晚的死亡+投票+翻牌"就能把每一句白天发言都推到 high，等于没做调度。
const SPEECH_TIER = ['normal', 'normal', 'normal', 'normal', 'high', 'critical'];

/**
 * 个别任务的档位上限：遗言是一次性短内容。
 * 实测：遗言在 low 档 p50 22.1s / p90 95.8s / max 285.9s 已是尾部最差的一类；
 * 历史数据显示升到 high 档曾出现 7k tokens / 286s 的极差体验 → 封顶在 normal。
 */
const TIER_CEILING = { lastwords: 'normal' };

const TIER_ORDER = ['minimal', 'low', 'normal', 'high', 'critical'];

/**
 * 噪音事件：只增篇幅、不增信息。
 * 信息量按"决定性事件"计（互补集），因此新增事件类型默认算决定性——
 * 保守方向是"多给思考"，不会因为漏配而悄悄削弱 AI。
 */
const CHATTER_TYPES = new Set([
  'speech', 'wolf_propose', 'ai_thinking', 'ai_reasoning', 'phase', 'night_step',
  'system', 'direction', 'deal', 'teammates', 'llm_error', 'await_input', 'game_paused',
  'vote_progress', 'ai_status', // 纯 UI 进度反馈，不是信息：不参与"信息量→思考预算"的打分
]);

/** 采集决策特征（全部确定性，零 LLM 成本） */
function collectFeatures(game, player, request, lastSeq) {
  const seat = player.seat;
  const day = game.day || 0;
  let decisive = 0;
  let speechIndex = 0;
  for (const e of game.visibleEvents(seat, 0)) {
    if (e.seq > lastSeq && !CHATTER_TYPES.has(e.type)) decisive++;
    if (e.type === 'speech' && e.day === day && e.actor !== seat) speechIndex++;
  }
  let alive = 0;
  for (const p of game.players) {
    if (p.alive) alive++;
  }
  return {
    task: request.task,
    decisive, // 距我上次决策新增的"决定性事件"数（死亡/投票/翻牌/警徽…）
    day,
    alive,
    speechIndex,
  };
}

/**
 * 结构化任务打分：新增决定性事件、关键裁决、终局人数
 * @param {string} task 任务
 * @param {object} f 特征
 * @param {Array<string>} reasons 原因收集
 * @returns {number}
 */
function structuredScore(task, f, reasons) {
  let score = 0;
  if (f.decisive >= 4) { score += 1; reasons.push(`新增 ${f.decisive} 条决定性事件`); }
  if (PIVOTAL_TASKS.has(task)) { score += 1; reasons.push('关键裁决'); }
  if (f.alive > 0 && f.alive <= 5) { score += 1; reasons.push(`终局仅剩 ${f.alive} 人`); }
  return score;
}

/**
 * 发言任务打分：信息链长度、终局人数、关键节点
 * @param {string} task 任务
 * @param {object} f 特征
 * @param {Array<string>} reasons 原因收集
 * @returns {number}
 */
function speechScore(task, f, reasons) {
  let score = 2;
  if (f.decisive >= 12) { score += 2; reasons.push(`新增 ${f.decisive} 条决定性事件（局势剧变）`); }
  else if (f.decisive >= 5) { score += 1; reasons.push(`新增 ${f.decisive} 条决定性事件`); }
  if (f.alive > 0 && f.alive <= 6) { score += 2; reasons.push(`终局仅剩 ${f.alive} 人（每句话都定胜负）`); }
  if (f.day >= 5) { score += 1; reasons.push(`第 ${f.day} 天（后期信息链长）`); }
  if (PIVOTAL_TASKS.has(task)) { score += 2; reasons.push('关键节点'); }
  return score;
}

/**
 * 应用任务档位上限
 * @param {string} task 任务
 * @param {string} tier 原档位
 * @param {Array<string>} reasons 原因收集
 * @returns {string}
 */
function applyCeiling(task, tier, reasons) {
  const ceil = TIER_CEILING[task];
  if (ceil && TIER_ORDER.indexOf(tier) > TIER_ORDER.indexOf(ceil)) {
    reasons.push(`任务档位封顶于 ${ceil}`);
    return ceil;
  }
  return tier;
}

/**
 * 打分：分数越高 = 这次决策要权衡的信息越多 / 后果越重。
 * 注意用"决定性事件"而不是全部事件计数：12 个人各说一句话不该等于 6 倍的信息量。
 * @returns {{tier:string, score:number, reasons:string[]}}
 */
function planTier(task, f = {}) {
  const structured = STRUCTURED_TASKS.has(task);
  const speech = SPEECH_TASKS.has(task);
  if (!structured && !speech) {
    // 未知任务（含跨天反思等）保守取高：宁可多花思考，也不要因为不认识而削弱
    return { tier: 'high', score: 3, reasons: ['未知任务→保守取高'] };
  }
  const features = { decisive: f.decisive | 0, alive: f.alive | 0, day: f.day | 0 };
  const reasons = [];
  const score = structured ? structuredScore(task, features, reasons) : speechScore(task, features, reasons);
  const table = structured ? STRUCTURED_TIER : SPEECH_TIER;
  const tier = applyCeiling(task, table[Math.max(0, Math.min(table.length - 1, score))], reasons);
  if (!reasons.length) reasons.push('常规决策（无新增决定性事件/非关键节点）');
  return { tier, score, reasons };
}

/** 档位 → 实际调用参数（仍尊重用户配置的 effort 与 token 上限） */
function resolveBudget(tier, cfg = {}) {
  const t = TIERS[tier] || TIERS.normal;
  const hardMax = Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : 16000;
  const fastMax = Number(cfg.fastMaxTokens) > 0 ? Number(cfg.fastMaxTokens) : 8000;
  const cap = t.effort === 'low' ? Math.min(hardMax, fastMax) : hardMax;
  return {
    effort: t.effort === 'high' ? (cfg.reasoningEffort || 'low') : (cfg.fastEffort || 'low'),
    maxTokens: Math.min(t.maxTokens, cap),
    hardCap: Math.min(t.hardCap, hardMax),
  };
}

/** 旧的按任务名分层（effortPolicy='flat'）：保持与历史行为完全一致 */
function flatBudget(task, cfg = {}) {
  return {
    effort: FAST_TASKS.has(task) ? (cfg.fastEffort || 'low') : (cfg.reasoningEffort || 'low'),
    maxTokens: FAST_TASKS.has(task) ? (cfg.fastMaxTokens || 8000) : Math.min(cfg.maxTokens || 16000, 12000),
    hardCap: 32768,
  };
}

/**
 * 对外入口：给出本次决策的思考强度与输出预算。
 * @param {Game} game
 * @param {Player} player
 * @param {{task:string}} request
 * @param {{cfg:object, lastSeq:number}} info
 * @returns {{tier, effort, maxTokens, hardCap, score, reasons, features, policy}}
 */
function planEffort(game, player, request, info = {}) {
  const cfg = info.cfg || {};
  if (cfg.effortPolicy === 'flat') {
    const b = flatBudget(request.task, cfg);
    return { tier: 'flat', ...b, score: 0, reasons: ['effortPolicy=flat（按任务名分层）'], features: null, policy: 'flat' };
  }
  const features = collectFeatures(game, player, request, info.lastSeq || 0);
  const { tier, score, reasons } = planTier(request.task, features);
  return { tier, ...resolveBudget(tier, cfg), score, reasons, features, policy: 'info' };
}

module.exports = {
  planEffort, planTier, collectFeatures, resolveBudget, flatBudget,
  STRUCTURED_TASKS, SPEECH_TASKS, PIVOTAL_TASKS, TIERS, TIER_ORDER, TIER_CEILING, CHATTER_TYPES,
};
