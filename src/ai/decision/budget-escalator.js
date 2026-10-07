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

  // 1. 赛点生死轮判定：进入第 2 天且存活人数 <= 5，或存活人数 <= 4
  if ((day >= 2 && aliveCount <= 5) || aliveCount <= 4) {
    return 'critical';
  }

  // 2. 关键决议轮判定：PK 轮、首日警长关键竞选、或存活 <= 7 人
  if (phase === 'pk' || (day === 1 && phase === 'sheriff') || aliveCount <= 7) {
    return 'tense';
  }

  return 'normal';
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
  scores.sort((a, b) => b - a);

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

  let reason = 'baseline_retained';
  if (escalate) {
    if (tension === 'critical') reason = 'match_point_critical_escalation';
    else if (isControversial) reason = 'controversial_dilemma_escalation';
    else if (tension === 'tense') reason = 'tense_phase_escalation';
  }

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
