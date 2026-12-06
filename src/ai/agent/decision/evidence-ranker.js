/**
 * evidence-ranker.js — 证据相关性排序模块 (EXP01)
 *
 * 职责：
 * 在 AI 决策与发言前，根据当前角色、所处阶段、目标候选人以及时间衰减因子，
 * 对可见事件流中的证据条目进行相关性量化评分与排序，提取高价值事实线索。
 *
 * 遵循单一职责设计：
 * - calculateRecencyWeight: 计算时间衰减权重
 * - selfRelationScore: 计算"与决策主体自身相关"的加分与理由
 * - candidateRelationScore: 计算"与关注候选相关"的加分与理由
 * - eventTypeScore: 按事件类型给出决策权重加分与理由
 * - calculateRelevanceScore: 汇总三段评分（自身 → 候选 → 事件类型，理由按同序覆盖）
 * - formatEvidenceItem: 将事件包装为标准化证据对象
 * - safeEventData: 异常安全地读取事件 data
 * - fallbackEvidenceItem: 构造与正常项同形的降级证据项
 * - rankEvidence: 主协调器，完成全量事件的评分、排序与截断
 */
'use strict';

/**
 * 计算事件的时间衰减权重
 * 越新的事件权重越高，衰减因子 decayFactor 决定历史事件衰减速度。
 *
 * @param {number} eventDay - 事件发生的天数 (0 为初始夜)
 * @param {number} currentDay - 当前天数
 * @param {number} [decayFactor=0.85] - 每日衰减系数 (0 < decayFactor <= 1)
 * @returns {number} 归一化衰减权重值 (0 ~ 1)
 */
function calculateRecencyWeight(eventDay, currentDay, decayFactor = 0.85) {
  if (currentDay <= 0 || eventDay >= currentDay) return 1.0;
  const delta = Math.max(0, currentDay - eventDay);
  return Math.pow(Math.max(0.1, Math.min(1.0, decayFactor)), delta);
}

/**
 * 计算"与决策主体自身直接相关"的加分与评分理由
 * 约定：主体自己的动作记 self_action；动作目标或票型指向主体自己记 target_self，
 * 后者优先级更高（同一事件两者都命中时理由取后者），未命中时理由返回 null 交由上层保留原值。
 *
 * @param {object} event - 游戏可见事件对象
 * @param {object} d - 事件的 data 字段（缺省已归一为空对象）
 * @param {number} seat - 决策主体自身座位
 * @returns {{ delta: number, reason: string|null }} 加分与理由（未命中为 null）
 */
function selfRelationScore(event, d, seat) {
  let delta = 0;
  let reason = null;
  if (event.actor === seat) {
    delta += 30;
    reason = 'self_action';
  }
  // 票型是数组：任一票指向自己即视为"针对我"，与单一 target 同级
  if (d.target === seat || (Array.isArray(d.votes) && d.votes.some((v) => v.target === seat))) {
    delta += 35;
    reason = 'target_self';
  }
  return { delta, reason };
}

/**
 * 计算"与关注候选目标相关"的加分与评分理由
 * 约定：候选自己行动记 candidate_action，候选被别的动作指向记 candidate_targeted，
 * 后者优先级更高；未命中时理由返回 null 交由上层保留原值。
 *
 * @param {object} event - 游戏可见事件对象
 * @param {object} d - 事件的 data 字段（缺省已归一为空对象）
 * @param {Set<number>} candidateSet - 关注目标候选座位集合
 * @returns {{ delta: number, reason: string|null }} 加分与理由（未命中为 null）
 */
function candidateRelationScore(event, d, candidateSet) {
  let delta = 0;
  let reason = null;
  if (event.actor && candidateSet.has(event.actor)) {
    delta += 25;
    reason = 'candidate_action';
  }
  if (d.target && candidateSet.has(d.target)) {
    delta += 25;
    reason = 'candidate_targeted';
  }
  return { delta, reason };
}

/**
 * 按事件类型给出决策权重加分与评分理由
 * 约定：查验类记 inspection_report、死亡与翻牌类记 critical_outcome、投票类记 voting_record；
 * 发言类只给基础信息分、其余事件只给兜底分，两者都不改变评分理由（理由返回 null）。
 *
 * @param {string} type - 事件类型
 * @returns {{ delta: number, reason: string|null }} 加分与理由（不改理由为 null）
 */
function eventTypeScore(type) {
  switch (type) {
    case 'seer_check':
    case 'gargoyle_check':
      return { delta: 40, reason: 'inspection_report' };
    case 'deaths':
    case 'role_reveal':
      return { delta: 35, reason: 'critical_outcome' };
    case 'vote_reveal':
    case 'wolf_kill_vote':
      return { delta: 20, reason: 'voting_record' };
    // 白天发言依长度与上下文适度赋予基础信息分
    case 'speech':
      return { delta: 10, reason: null };
    default:
      return { delta: 5, reason: null };
  }
}

/**
 * 计算单个事件与当前决策上下文的关联度基础分
 *
 * 三段评分按固定次序叠加，评分理由按同一次序被后命中者覆盖：
 * ① 与自身直接相关的动作或结果（查验、被投、被袭、被救等）
 * ② 与关注目标候选人直接相关的证据
 * ③ 高决策权重事件类型（查验结果、死亡公布、投票决议、放逐）
 *
 * @param {object} event - 游戏可见事件对象
 * @param {object} context - 决策上下文
 * @param {number} context.seat - 决策主体自身座位
 * @param {string} [context.role] - 决策主体角色
 * @param {string} [context.faction] - 决策主体阵营 ('good' | 'wolf')
 * @param {Array<number>} [context.targetCandidates=[]] - 当前关注的目标候选座位集合
 * @returns {{ score: number, reason: string }} 关联分与评分依据
 */
function calculateRelevanceScore(event, context) {
  const { seat, targetCandidates = [] } = context;
  const d = event.data || {};
  let baseScore = 0;
  let reason = 'general_event';

  const self = selfRelationScore(event, d, seat);
  baseScore += self.delta;
  if (self.reason) reason = self.reason;

  const candidate = candidateRelationScore(event, d, new Set(targetCandidates));
  baseScore += candidate.delta;
  if (candidate.reason) reason = candidate.reason;

  const typed = eventTypeScore(event.type);
  baseScore += typed.delta;
  if (typed.reason) reason = typed.reason;

  return { score: baseScore, reason };
}

/**
 * 格式化标准化证据项
 *
 * @param {object} event - 原始游戏事件
 * @param {number} baseScore - 基础关联分
 * @param {number} weight - 时间衰减权重
 * @param {string} reason - 评分理由分类
 * @returns {object} 标准化证据对象
 */
function formatEvidenceItem(event, baseScore, weight, reason) {
  const finalScore = Math.round(baseScore * weight * 100) / 100;
  return {
    seq: event.seq || 0,
    day: event.day || 0,
    type: event.type,
    actor: event.actor || null,
    baseScore,
    weight: Math.round(weight * 1000) / 1000,
    finalScore,
    reason,
    data: event.data || {},
  };
}

/**
 * 异常安全地读取事件的 data 字段
 * 约定：事件本身为空、data 缺失或取值抛错时统一退化为空对象，绝不把异常抛给排序主流程。
 *
 * @param {object} event - 原始游戏事件
 * @returns {object} 可安全使用的事件数据
 */
function safeEventData(event) {
  try {
    return (event && event.data) || {};
  } catch (_) {
    return {};
  }
}

/**
 * 构造降级兜底用的证据项
 * 约定：字段形态与正常评分项完全一致（便于下游同构消费），但分数一律归零、权重记为 1，
 * 并用 fallback_degraded 标记"此项未经评分"。
 *
 * @param {object} event - 原始游戏事件
 * @returns {object} 降级证据对象
 */
function fallbackEvidenceItem(event) {
  return {
    seq: (event && event.seq) || 0,
    day: (event && event.day) || 0,
    type: event && event.type,
    actor: (event && event.actor) || null,
    baseScore: 0,
    weight: 1.0,
    finalScore: 0,
    reason: 'fallback_degraded',
    data: safeEventData(event),
  };
}

/**
 * 证据排序主函数
 * 对传入事件列表按加权相关性降序排列，并返回前 N 项高价值证据。
 * 若发生异常或输入为空，优雅降级为按时间倒序返回原始事件。
 *
 * @param {Array<object>} events - 可见事件列表
 * @param {object} context - 决策上下文
 * @param {number} context.seat - 决策主体座位
 * @param {number} [context.day=1] - 当前对局天数
 * @param {string} [context.role] - 自身身份
 * @param {Array<number>} [context.targetCandidates=[]] - 候选目标列表
 * @param {object} [opts={}] - 排序配置
 * @param {number} [opts.maxResults=10] - 最大返回条数
 * @param {number} [opts.decayFactor=0.85] - 衰减系数
 * @returns {{ rankedEvidence: Array<object>, topSeqList: Array<number> }} 排序结果与序号列表
 */
function rankEvidence(events, context, opts = {}) {
  if (!Array.isArray(events) || events.length === 0) {
    return { rankedEvidence: [], topSeqList: [] };
  }

  const currentDay = (context && context.day) || 1;
  const decayFactor = opts.decayFactor !== undefined ? opts.decayFactor : 0.85;
  const maxResults = Math.max(1, opts.maxResults || 10);

  try {
    // 逐事件加权：缺日期的按当前日处理（不衰减），再交给统一格式化
    const scored = events.map((event) => {
      const eventDay = event.day !== undefined ? event.day : currentDay;
      const weight = calculateRecencyWeight(eventDay, currentDay, decayFactor);
      const { score, reason } = calculateRelevanceScore(event, context || {});
      return formatEvidenceItem(event, score, weight, reason);
    });

    // 降序排列，分数相同则序号 seq 较大的（较晚发生的）排前
    scored.sort((a, b) => {
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      return (b.seq || 0) - (a.seq || 0);
    });

    const ranked = scored.slice(0, maxResults);
    // 序号清单与排序结果同序，且只保留可安全表示的安全整数序号
    const topSeqList = ranked.map((item) => item.seq).filter((seq) => Number.isSafeInteger(seq));

    return {
      rankedEvidence: ranked,
      topSeqList,
    };
  } catch (_err) {
    // 降级兜底：按 seq 倒序直接返回前 maxResults 项
    const fallback = events
      .slice()
      .reverse()
      .slice(0, maxResults)
      // 兜底项也走统一构造：形态与正常项一致，只把分数归零并标注降级
      .map(fallbackEvidenceItem);

    return {
      rankedEvidence: fallback,
      // 兜底路径同样导出序号清单，保持与正常路径同形的返回契约
      topSeqList: fallback.map((e) => e.seq),
    };
  }
}

module.exports = {
  calculateRecencyWeight,
  calculateRelevanceScore,
  formatEvidenceItem,
  rankEvidence,
};
