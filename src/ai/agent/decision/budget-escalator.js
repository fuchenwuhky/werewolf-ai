/**
 * budget-escalator.js — 预算升级推荐器 (EXP01)
 *
 * 职责：
 * 在 AI 智能体进入思考前，评估当前局势紧迫度、生死轮关键状态与怀疑度分歧，
 * 量化判断是否值得将思考预算（effort / maxTokens）从低档升级到高档，
 * 兼顾深度博弈决策质量与 API Token 消耗经济性。
 *
 * 遵循单一职责设计：
 * - assessTensionLevel: 评估场上存活人数与赛点紧迫度
 * - assessSuspicionControversy: 评估候选人之间的怀疑度分歧程度
 * - calculateRecommendedEffort: 计算推荐的 effort 等级
 * - recommendBudgetEscalation: 主协调器，整合指标并返回升级建议与 Token 增量
 */
'use strict';

/** 默认的 effort 档位与 Token 上限基线对照表 */
const EFFORT_TOKEN_BASELINES = {
  minimal: 120,
  low: 260,
  medium: 520,
  high: 960,
  max: 1600,
};

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'max'];

/**
 * 是否赛点生死轮：第 2 天起存活 ≤5，或存活 ≤4
 * @param {number} day 当前天数
 * @param {number} aliveCount 存活人数
 * @returns {boolean}
 */
function isCriticalMoment(day, aliveCount) {
  return (day >= 2 && aliveCount <= 5) || aliveCount <= 4;
}

/**
 * 是否关键决议轮：PK、首日警长竞选，或存活 ≤7
 * @param {number} day 当前天数
 * @param {string} phase 当前阶段
 * @param {number} aliveCount 存活人数
 * @returns {boolean}
 */
function isTenseMoment(day, phase, aliveCount) {
  return phase === 'pk' || (day === 1 && phase === 'sheriff') || aliveCount <= 7;
}

/**
 * 评估对局局势紧迫等级
 *
 * @param {object} snapshot - 局面快照
 * @param {number} snapshot.day - 当前天数
 * @param {string} snapshot.phase - 当前阶段 ('day', 'night', 'vote', 'pk', 'sheriff')
 * @param {number} snapshot.aliveCount - 当前存活玩家数
 * @param {number} [snapshot.wolfCount] - 存活狼人数
 * @returns {'normal'|'tense'|'critical'} 紧迫等级
 */
function assessTensionLevel(snapshot) {
  const { day = 1, phase = 'day', aliveCount = 12 } = snapshot || {};
  if (isCriticalMoment(day, aliveCount)) return 'critical';
  if (isTenseMoment(day, phase, aliveCount)) return 'tense';
  return 'normal';
}

/** 分数降序比较 */
function descending(a, b) {
  return b - a;
}

/**
 * 评估候选目标之间的怀疑度争议程度
 * 当最高怀疑度前两名的分值差距极小（<= 0.15）时，判定为处于关键两难分歧状态。
 *
 * @param {Map<number, number>|object} suspicionMap - 怀疑度分值表 (0 ~ 1)
 * @param {Array<number>} candidates - 候选人列表
 * @returns {boolean} 是否存在高度争议
 */
function assessSuspicionControversy(suspicionMap, candidates) {
  if (!suspicionMap || !Array.isArray(candidates) || candidates.length < 2) {
    return false;
  }

  const scores = [];
  for (const c of candidates) {
    const val = typeof suspicionMap.get === 'function' ? suspicionMap.get(c) : suspicionMap[c];
    if (typeof val === 'number' && Number.isFinite(val)) {
      scores.push(val);
    }
  }

  if (scores.length < 2) return false;
  scores.sort(descending);

  // 两个最高嫌疑者的分差在 0.15 以内表明势均力敌、判定困难
  return (scores[0] - scores[1]) <= 0.15;
}

/**
 * 计算推荐的 effort 档位
 *
 * @param {string} currentEffort - 当前配置的 effort 等级
 * @param {'normal'|'tense'|'critical'} tension - 紧迫等级
 * @param {boolean} isControversial - 是否存在争议
 * @returns {string} 推荐档位
 */
function calculateRecommendedEffort(currentEffort, tension, isControversial) {
  const curIdx = Math.max(0, EFFORT_ORDER.indexOf(currentEffort));
  let stepUp = 0;

  if (tension === 'critical') {
    stepUp = 2; // 赛点轮大幅提档
  } else if (tension === 'tense' || isControversial) {
    stepUp = 1; // 紧张局势或存在两难争议微调提档
  }

  const targetIdx = Math.min(EFFORT_ORDER.length - 1, curIdx + stepUp);
  return EFFORT_ORDER[targetIdx];
}

/**
 * 生成预算升级原因
 * @param {boolean} escalate 是否升级
 * @param {string} tension 紧迫等级
 * @param {boolean} isControversial 是否存在争议
 * @returns {string}
 */
function escalationReason(escalate, tension, isControversial) {
  if (!escalate) return 'baseline_retained';
  if (tension === 'critical') return 'match_point_critical_escalation';
  if (isControversial) return 'controversial_dilemma_escalation';
  if (tension === 'tense') return 'tense_phase_escalation';
  return 'baseline_retained';
}

/**
 * 预算升级推荐主函数
 *
 * @param {object} params
 * @param {string} params.task - 当前决策任务
 * @param {string} [params.currentEffort='medium'] - 当前 effort
 * @param {object} params.gameSnapshot - 局面快照 ({ day, phase, aliveCount })
 * @param {Array<number>} [params.candidates=[]] - 候选目标列表
 * @param {Map<number, number>|object} [params.suspicionMap={}] - 怀疑度表
 * @returns {{
 *   escalate: boolean,
 *   currentEffort: string,
 *   recommendedEffort: string,
 *   recommendedTokenBudget: number,
 *   tension: string,
 *   isControversial: boolean,
 *   reason: string
 * }}
 */
function recommendBudgetEscalation(params) {
  const {
    currentEffort = 'medium',
    gameSnapshot = {},
    candidates = [],
    suspicionMap = {},
  } = params || {};

  const tension = assessTensionLevel(gameSnapshot);
  const isControversial = assessSuspicionControversy(suspicionMap, candidates);
  const recommendedEffort = calculateRecommendedEffort(currentEffort, tension, isControversial);
  const escalate = recommendedEffort !== currentEffort;

  const curTokens = EFFORT_TOKEN_BASELINES[currentEffort] || 520;
  const recTokens = EFFORT_TOKEN_BASELINES[recommendedEffort] || curTokens;
  const reason = escalationReason(escalate, tension, isControversial);

  return {
    escalate,
    currentEffort,
    recommendedEffort,
    recommendedTokenBudget: recTokens,
    tension,
    isControversial,
    reason,
  };
}

module.exports = {
  EFFORT_TOKEN_BASELINES,
  EFFORT_ORDER,
  assessTensionLevel,
  assessSuspicionControversy,
  calculateRecommendedEffort,
  recommendBudgetEscalation,
};
