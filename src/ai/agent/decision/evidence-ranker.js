/**
 * evidence-ranker.js — 证据相关性排序模块 (EXP01)
 *
 * 职责：
 * 在 AI 决策与发言前，根据当前角色、所处阶段、目标候选人以及时间衰减因子，
 * 对可见事件流中的证据条目进行相关性量化评分与排序，提取高价值事实线索。
 *
 * 遵循单一职责设计：
 * - calculateRecencyWeight: 计算时间衰减权重
 * - calculateRelevanceScore: 计算事件与目标上下文的语义关联分
 * - formatEvidenceItem: 将事件包装为标准化证据对象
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
 * 计算单个事件与当前决策上下文的关联度基础分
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

  // 1. 与自身直接相关的动作或结果（查验、被投、被袭、被救等）
  if (event.actor === seat) {
    baseScore += 30;
    reason = 'self_action';
  }
  if (d.target === seat || (Array.isArray(d.votes) && d.votes.some((v) => v.target === seat))) {
    baseScore += 35;
    reason = 'target_self';
  }

  // 2. 与关注目标候选人直接相关的证据
  const candidateSet = new Set(targetCandidates);
  if (event.actor && candidateSet.has(event.actor)) {
    baseScore += 25;
    reason = 'candidate_action';
  }
  if (d.target && candidateSet.has(d.target)) {
    baseScore += 25;
    reason = 'candidate_targeted';
  }

  // 3. 高决策权重事件类型（查验结果、死亡公布、投票决议、放逐）
  switch (event.type) {
    case 'seer_check':
    case 'gargoyle_check':
      baseScore += 40;
      reason = 'inspection_report';
      break;
    case 'deaths':
    case 'role_reveal':
      baseScore += 35;
      reason = 'critical_outcome';
      break;
    case 'vote_reveal':
    case 'wolf_kill_vote':
      baseScore += 20;
      reason = 'voting_record';
      break;
    case 'speech':
      // 白天发言依长度与上下文适度赋予基础信息分
      baseScore += 10;
      break;
    default:
      baseScore += 5;
      break;
  }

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
      .map((e) => {
        let safeData = {};
        try {
          safeData = (e && e.data) || {};
        } catch (_) {}
        return {
          seq: (e && e.seq) || 0,
          day: (e && e.day) || 0,
          type: e && e.type,
          actor: (e && e.actor) || null,
          baseScore: 0,
          weight: 1.0,
          finalScore: 0,
          reason: 'fallback_degraded',
          data: safeData,
        };
      });

    return {
      rankedEvidence: fallback,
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
