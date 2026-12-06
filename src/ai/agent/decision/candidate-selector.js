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
 * 读取怀疑度分值；Map 或普通对象都支持，非法值按 0。
 * @param {Map<number, number>|object} suspicions 怀疑度表
 * @param {number} seat 座位号
 * @returns {number}
 */
function suspicionScore(suspicions, seat) {
  if (!suspicions) return 0;
  const val = typeof suspicions.get === 'function' ? suspicions.get(seat) : suspicions[seat];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/**
 * 偏好加减分：优先目标 +50，回避目标 -50。
 * @param {number} seat 座位号
 * @param {object} preferences 偏好配置
 * @returns {number}
 */
function preferenceBonus(seat, preferences) {
  let score = 0;
  if (Array.isArray(preferences.preferredTargets) && preferences.preferredTargets.includes(seat)) score += 50;
  if (Array.isArray(preferences.avoidedTargets) && preferences.avoidedTargets.includes(seat)) score -= 50;
  return score;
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
  return preferenceBonus(seat, preferences) + suspicionScore(preferences.suspicionMap, seat) * 10;
}

/**
 * 只保留安全的正整数候选座位
 * @param {Array<any>} candidates 原始候选
 * @returns {Array<number>}
 */
function validSeats(candidates) {
  const list = [];
  if (!Array.isArray(candidates)) return list;
  for (const c of candidates) {
    if (Number.isSafeInteger(c) && c > 0) list.push(c);
  }
  return list;
}

/**
 * 比较两个已打分候选：分高在前，同分座位号小在前
 * @param {{seat:number, score:number}} a 左
 * @param {{seat:number, score:number}} b 右
 * @returns {number}
 */
function compareScored(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  return a.seat - b.seat;
}

/**
 * 对合法候选座位按策略偏好进行排序
 *
 * @param {Array<number>} candidates - 合法候选列表
 * @param {object} [preferences={}] - 偏好配置
 * @returns {Array<number>} 排序后的候选座位列表
 */
function filterAndRankCandidates(candidates, preferences = {}) {
  const list = validSeats(candidates);
  if (!list.length) return [];
  const scored = [];
  for (const seat of list) scored.push({ seat, score: scoreCandidateByPreferences(seat, preferences) });
  scored.sort(compareScored);
  const ranked = [];
  for (const item of scored) ranked.push(item.seat);
  return ranked;
}

/**
 * 提议合法则返回采纳结果，否则返回 null
 * @param {number|null} proposedTarget 原始提议
 * @param {Array<number>} candidates 合法候选
 * @param {boolean} allowNone 是否允许放弃
 * @returns {object|null}
 */
function acceptedProposal(proposedTarget, candidates, allowNone) {
  if (proposedTarget === null || proposedTarget === undefined) return null;
  if (!validateCandidateLegal(proposedTarget, candidates, allowNone)) return null;
  return { target: Number(proposedTarget), isLegal: true, fallbackUsed: false, reason: 'proposed_accepted' };
}

/**
 * 生成保底选择结果
 * @param {Array<number>} ranked 排序后的候选
 * @param {boolean} allowNone 是否允许放弃
 * @param {number|null} proposedTarget 原始提议
 * @param {string} task 动作任务
 * @returns {object}
 */
function fallbackSelection(ranked, allowNone, proposedTarget, task) {
  if (ranked.length > 0) {
    return {
      target: ranked[0],
      isLegal: true,
      fallbackUsed: true,
      reason: proposedTarget != null ? 'illegal_proposed_fallback' : 'deterministic_preference_selected',
    };
  }
  if (allowNone) {
    return { target: 0, isLegal: true, fallbackUsed: true, reason: 'allow_none_fallback' };
  }
  return {
    target: 0,
    isLegal: false,
    fallbackUsed: true,
    reason: `no_legal_candidates_available_for_${task || 'unknown'}`,
  };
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

  const cleanCandidates = validSeats(candidates);
  const accepted = acceptedProposal(proposedTarget, cleanCandidates, allowNone);
  if (accepted) return accepted;
  return fallbackSelection(filterAndRankCandidates(cleanCandidates, preferences), allowNone, proposedTarget, task);
}

module.exports = {
  validateCandidateLegal,
  scoreCandidateByPreferences,
  filterAndRankCandidates,
  selectLegalCandidate,
};
