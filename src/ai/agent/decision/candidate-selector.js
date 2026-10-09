/**
 * candidate-selector.js — 合法行动候选选择器 (EXP01)
 *
 * 职责：
 * 在 AI 提交行动目标或引擎进行保底决策时，严格根据任务类型、合法候选集合以及空操作许可，
 * 进行类型化校验、策略偏好过滤与确定性保底选择，防止越界目标进入对局状态机。
 *
 * 遵循单一职责设计：
 * - validateCandidateLegal: 严格校验目标是否处于合法候选集内
 * - scoreCandidateByPreferences: 计算单个候选人在特定策略偏好下的优先级分
 * - filterAndRankCandidates: 根据偏好对候选人进行加权排序
 * - selectLegalCandidate: 主协调器，评估候选选择并生成合规决议与理由
 */
'use strict';

/**
 * 严格校验指定目标是否属于合法行动选项
 *
 * @param {*} target - 待校验的目标座位号
 * @param {Array<number>} candidates - 引擎下发的合法候选座位集合
 * @param {boolean} [allowNone=false] - 是否允许 0（弃票 / 空刀 / 不使用技能）
 * @returns {boolean} 是否合法
 */
function validateCandidateLegal(target, candidates, allowNone = false) {
  if (target === 0 || target === '0') {
    return !!allowNone;
  }
  const num = Number(target);
  if (!Number.isSafeInteger(num) || num <= 0) return false;
  return Array.isArray(candidates) && candidates.includes(num);
}

/**
 * 根据策略偏好为候选座位计算倾向性得分
 *
 * @param {number} seat - 候选人座位号
 * @param {object} [preferences={}] - 策略偏好配置
 * @param {Array<number>} [preferences.preferredTargets=[]] - 优先倾向的目标列表
 * @param {Array<number>} [preferences.avoidedTargets=[]] - 尽量回避的目标列表
 * @param {Map<number, number>|object} [preferences.suspicionMap={}] - 怀疑度评分表 (座位 -> 分值)
 * @returns {number} 综合偏好分
 */
function scoreCandidateByPreferences(seat, preferences = {}) {
  let score = 0;
  const preferred = preferences.preferredTargets || [];
  const avoided = preferences.avoidedTargets || [];
  const suspicions = preferences.suspicionMap || {};

  if (Array.isArray(preferred) && preferred.includes(seat)) {
    score += 50;
  }
  if (Array.isArray(avoided) && avoided.includes(seat)) {
    score -= 50;
  }

  // 怀疑度加权
  const suspVal = typeof suspicions.get === 'function' ? suspicions.get(seat) : suspicions[seat];
  if (typeof suspVal === 'number' && Number.isFinite(suspVal)) {
    score += suspVal * 10;
  }

  return score;
}

/**
 * 对合法候选座位按策略偏好进行排序
 *
 * @param {Array<number>} candidates - 合法候选列表
 * @param {object} [preferences={}] - 偏好配置
 * @returns {Array<number>} 排序后的候选座位列表
 */
function filterAndRankCandidates(candidates, preferences = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const list = candidates.slice().filter((c) => Number.isSafeInteger(c) && c > 0);
  list.sort((a, b) => {
    const scoreA = scoreCandidateByPreferences(a, preferences);
    const scoreB = scoreCandidateByPreferences(b, preferences);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a - b; // 同分按座位号升序确定性排序
  });
  return list;
}

/**
 * 确定性选择合法行动目标
 * 优先采用 AI 提议目标（若合法）；若不合法或未提供，则依偏好自动选择最优合法目标或回退安全值。
 *
 * @param {object} params
 * @param {string} params.task - 动作任务标识 (如 'wolf_kill', 'vote', 'seer_check')
 * @param {Array<number>} params.candidates - 合法候选座位列表
 * @param {boolean} [params.allowNone=false] - 是否允许放弃操作
 * @param {number} [params.proposedTarget] - AI 模型提出的原始目标
 * @param {object} [params.preferences={}] - 候选人偏好设置
 * @returns {{ target: number, isLegal: boolean, fallbackUsed: boolean, reason: string }}
 */
function selectLegalCandidate(params) {
  const {
    task,
    candidates = [],
    allowNone = false,
    proposedTarget = null,
    preferences = {},
  } = params || {};

  const cleanCandidates = Array.isArray(candidates)
    ? candidates.filter((c) => Number.isSafeInteger(c) && c > 0)
    : [];

  // 1. 若原始提议合法，直接采纳
  if (proposedTarget !== null && proposedTarget !== undefined) {
    if (validateCandidateLegal(proposedTarget, cleanCandidates, allowNone)) {
      return {
        target: Number(proposedTarget),
        isLegal: true,
        fallbackUsed: false,
        reason: 'proposed_accepted',
      };
    }
  }

  // 2. 原始提议缺失或不合法，进行保底推导
  const ranked = filterAndRankCandidates(cleanCandidates, preferences);
  if (ranked.length > 0) {
    const fallbackTarget = ranked[0];
    return {
      target: fallbackTarget,
      isLegal: true,
      fallbackUsed: true,
      reason: proposedTarget != null ? 'illegal_proposed_fallback' : 'deterministic_preference_selected',
    };
  }

  // 3. 候选集为空但允许放弃操作
  if (allowNone) {
    return {
      target: 0,
      isLegal: true,
      fallbackUsed: true,
      reason: 'allow_none_fallback',
    };
  }

  // 4. 彻底无合法目标，记录非法警告
  return {
    target: 0,
    isLegal: false,
    fallbackUsed: true,
    reason: `no_legal_candidates_available_for_${task || 'unknown'}`,
  };
}

module.exports = {
  validateCandidateLegal,
  scoreCandidateByPreferences,
  filterAndRankCandidates,
  selectLegalCandidate,
};
