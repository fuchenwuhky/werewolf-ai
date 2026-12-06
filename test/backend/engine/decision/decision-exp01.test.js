/**
 * decision-exp01.test.js — 类型化决策与影子实验模块全面单元测试 (EXP01)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  calculateRecencyWeight,
  calculateRelevanceScore,
  formatEvidenceItem,
  rankEvidence,
} = require('../../../../src/ai/agent/decision/evidence-ranker');

const {
  validateCandidateLegal,
  scoreCandidateByPreferences,
  filterAndRankCandidates,
  selectLegalCandidate,
} = require('../../../../src/ai/agent/decision/candidate-selector');

const {
  assessTensionLevel,
  assessSuspicionControversy,
  calculateRecommendedEffort,
  recommendBudgetEscalation,
  EFFORT_TOKEN_BASELINES,
} = require('../../../../src/ai/agent/decision/budget-escalator');

const {
  createShadowSession,
  evaluateShadowDecision,
  computeShadowMetrics,
  formatShadowReport,
} = require('../../../../src/ai/agent/decision/shadow-adapter');

const decisionIndex = require('../../../../src/ai/agent/decision/index');

test('EXP01 index: 正确暴露子模块与所有核心方法', () => {
  assert.equal(typeof decisionIndex.rankEvidence, 'function');
  assert.equal(typeof decisionIndex.selectLegalCandidate, 'function');
  assert.equal(typeof decisionIndex.recommendBudgetEscalation, 'function');
  assert.equal(typeof decisionIndex.createShadowSession, 'function');
  assert.ok(decisionIndex.evidenceRanker);
  assert.ok(decisionIndex.candidateSelector);
  assert.ok(decisionIndex.budgetEscalator);
  assert.ok(decisionIndex.shadowAdapter);
});

// ==========================================
// 1. Evidence Ranker Tests
// ==========================================
test('evidence-ranker: calculateRecencyWeight 时间衰减权重计算', () => {
  assert.equal(calculateRecencyWeight(2, 2), 1.0);
  assert.equal(calculateRecencyWeight(3, 2), 1.0); // 未来或同天不衰减
  assert.equal(calculateRecencyWeight(0, 0), 1.0);

  const w1 = calculateRecencyWeight(1, 2, 0.8);
  assert.equal(Math.round(w1 * 100) / 100, 0.8);

  const w2 = calculateRecencyWeight(0, 2, 0.8);
  assert.equal(Math.round(w2 * 100) / 100, 0.64);
});

test('evidence-ranker: calculateRelevanceScore 事件相关度评分', () => {
  const ctx = { seat: 1, role: 'seer', targetCandidates: [3, 4] };

  // 自身发言
  const selfSpeech = { actor: 1, type: 'speech', data: {} };
  const rSelf = calculateRelevanceScore(selfSpeech, ctx);
  assert.ok(rSelf.score >= 40);
  assert.equal(rSelf.reason, 'self_action');

  // 被投票
  const votedMe = { actor: 2, type: 'vote_cast', data: { target: 1 } };
  const rVoted = calculateRelevanceScore(votedMe, ctx);
  assert.ok(rVoted.score >= 35);
  assert.equal(rVoted.reason, 'target_self');

  // 候选人动作
  const candAct = { actor: 3, type: 'speech', data: {} };
  const rCand = calculateRelevanceScore(candAct, ctx);
  assert.ok(rCand.score >= 35);
  assert.equal(rCand.reason, 'candidate_action');

  // 关键结果事件
  const deathsEv = { actor: 0, type: 'deaths', data: {} };
  const rDeaths = calculateRelevanceScore(deathsEv, ctx);
  assert.ok(rDeaths.score >= 35);

  // 查验事件
  const seerEv = { actor: 2, type: 'seer_check', data: {} };
  const rSeer = calculateRelevanceScore(seerEv, ctx);
  assert.ok(rSeer.score >= 40);
});

test('evidence-ranker: formatEvidenceItem 格式化', () => {
  const ev = { seq: 42, day: 2, type: 'speech', actor: 3, data: { text: 'hello' } };
  const item = formatEvidenceItem(ev, 50, 0.8, 'test_reason');
  assert.equal(item.seq, 42);
  assert.equal(item.day, 2);
  assert.equal(item.type, 'speech');
  assert.equal(item.actor, 3);
  assert.equal(item.baseScore, 50);
  assert.equal(item.weight, 0.8);
  assert.equal(item.finalScore, 40);
  assert.equal(item.reason, 'test_reason');
});

test('evidence-ranker: rankEvidence 主排序与空值/异常降级', () => {
  // 空列表
  const emptyRes = rankEvidence([], { seat: 1 });
  assert.deepEqual(emptyRes.rankedEvidence, []);
  assert.deepEqual(emptyRes.topSeqList, []);

  // 正常事件排序
  const events = [
    { seq: 1, day: 1, type: 'speech', actor: 2, data: {} },
    { seq: 2, day: 2, type: 'seer_check', actor: 1, data: { target: 3 } },
    { seq: 3, day: 2, type: 'vote_reveal', actor: 0, data: { votes: [{ seat: 2, target: 1 }] } },
  ];

  const res = rankEvidence(events, { seat: 1, day: 2, targetCandidates: [3] }, { maxResults: 2 });
  assert.equal(res.rankedEvidence.length, 2);
  assert.equal(res.topSeqList.length, 2);
  assert.ok(res.rankedEvidence[0].finalScore >= res.rankedEvidence[1].finalScore);

  // 触发内部异常降级保护
  const corruptEvents = [{ seq: 10, day: 1, get data() { throw new Error('boom'); } }];
  const degraded = rankEvidence(corruptEvents, { seat: 1 });
  assert.equal(degraded.rankedEvidence.length, 1);
  assert.equal(degraded.rankedEvidence[0].reason, 'fallback_degraded');
});

// ==========================================
// 2. Candidate Selector Tests
// ==========================================
test('candidate-selector: validateCandidateLegal 合法性校验', () => {
  assert.equal(validateCandidateLegal(1, [1, 2, 3]), true);
  assert.equal(validateCandidateLegal('2', [1, 2, 3]), true);
  assert.equal(validateCandidateLegal(4, [1, 2, 3]), false);
  assert.equal(validateCandidateLegal(0, [1, 2, 3], false), false);
  assert.equal(validateCandidateLegal(0, [1, 2, 3], true), true);
  assert.equal(validateCandidateLegal(-1, [1, 2, 3]), false);
  assert.equal(validateCandidateLegal(null, [1, 2, 3]), false);
  assert.equal(validateCandidateLegal(1, null), false);
});

test('candidate-selector: scoreCandidateByPreferences 偏好打分', () => {
  const prefs = {
    preferredTargets: [2],
    avoidedTargets: [3],
    suspicionMap: { 2: 0.8, 4: 0.5 },
  };

  const s2 = scoreCandidateByPreferences(2, prefs);
  const s3 = scoreCandidateByPreferences(3, prefs);
  const s4 = scoreCandidateByPreferences(4, prefs);
  const s5 = scoreCandidateByPreferences(5, prefs);

  assert.ok(s2 > s4);
  assert.ok(s4 > s5);
  assert.ok(s5 > s3);

  // Map 格式 suspicionMap
  const mapPrefs = { suspicionMap: new Map([[1, 0.9]]) };
  assert.equal(scoreCandidateByPreferences(1, mapPrefs), 9);
});

test('candidate-selector: filterAndRankCandidates 排序与清洗', () => {
  const empty = filterAndRankCandidates([]);
  assert.deepEqual(empty, []);

  const candidates = [4, 2, 3, 1];
  const prefs = { preferredTargets: [3], avoidedTargets: [1] };
  const ranked = filterAndRankCandidates(candidates, prefs);
  assert.equal(ranked[0], 3); // 偏好第一
  assert.equal(ranked[ranked.length - 1], 1); // 回避最后
});

test('candidate-selector: selectLegalCandidate 主选择与保底', () => {
  // 1. 提议合法直接采纳
  const r1 = selectLegalCandidate({
    task: 'vote',
    candidates: [1, 2, 3],
    proposedTarget: 2,
  });
  assert.equal(r1.target, 2);
  assert.equal(r1.isLegal, true);
  assert.equal(r1.fallbackUsed, false);
  assert.equal(r1.reason, 'proposed_accepted');

  // 2. 提议非法回退偏好合法目标
  const r2 = selectLegalCandidate({
    task: 'vote',
    candidates: [1, 2, 3],
    proposedTarget: 99,
    preferences: { preferredTargets: [3] },
  });
  assert.equal(r2.target, 3);
  assert.equal(r2.isLegal, true);
  assert.equal(r2.fallbackUsed, true);
  assert.equal(r2.reason, 'illegal_proposed_fallback');

  // 3. 未给提议直接依据偏好确定性选择
  const r3 = selectLegalCandidate({
    task: 'vote',
    candidates: [2, 5],
  });
  assert.equal(r3.target, 2); // 升序保底
  assert.equal(r3.isLegal, true);
  assert.equal(r3.fallbackUsed, true);

  // 4. 空候选但允许弃操作
  const r4 = selectLegalCandidate({
    task: 'witch_poison',
    candidates: [],
    allowNone: true,
  });
  assert.equal(r4.target, 0);
  assert.equal(r4.isLegal, true);
  assert.equal(r4.reason, 'allow_none_fallback');

  // 5. 无合法目标且不允许 0
  const r5 = selectLegalCandidate({
    task: 'wolf_kill',
    candidates: [],
    allowNone: false,
  });
  assert.equal(r5.isLegal, false);
});

// ==========================================
// 3. Budget Escalator Tests
// ==========================================
test('budget-escalator: assessTensionLevel 局势紧迫度评估', () => {
  // 生死轮
  assert.equal(assessTensionLevel({ day: 2, aliveCount: 5 }), 'critical');
  assert.equal(assessTensionLevel({ day: 1, aliveCount: 4 }), 'critical');

  // 紧张轮
  assert.equal(assessTensionLevel({ day: 1, phase: 'pk', aliveCount: 8 }), 'tense');
  assert.equal(assessTensionLevel({ day: 1, phase: 'sheriff', aliveCount: 12 }), 'tense');
  assert.equal(assessTensionLevel({ day: 1, aliveCount: 7 }), 'tense');

  // 普通轮
  assert.equal(assessTensionLevel({ day: 1, phase: 'day', aliveCount: 12 }), 'normal');
});

test('budget-escalator: assessSuspicionControversy 争议两难判断', () => {
  assert.equal(assessSuspicionControversy(null, [1, 2]), false);
  assert.equal(assessSuspicionControversy({}, [1]), false);

  // 势均力敌分差 <= 0.15
  const closeSusp = { 1: 0.85, 2: 0.80 };
  assert.equal(assessSuspicionControversy(closeSusp, [1, 2]), true);

  // 悬殊分差 > 0.15
  const wideSusp = { 1: 0.90, 2: 0.50 };
  assert.equal(assessSuspicionControversy(wideSusp, [1, 2]), false);

  // Map 结构支持
  const mapSusp = new Map([[1, 0.72], [2, 0.70]]);
  assert.equal(assessSuspicionControversy(mapSusp, [1, 2]), true);
});

test('budget-escalator: calculateRecommendedEffort 档位计算', () => {
  assert.equal(calculateRecommendedEffort('low', 'critical', false), 'high'); // 升 2 档
  assert.equal(calculateRecommendedEffort('low', 'tense', false), 'medium'); // 升 1 档
  assert.equal(calculateRecommendedEffort('low', 'normal', true), 'medium'); // 争议升 1 档
  assert.equal(calculateRecommendedEffort('low', 'normal', false), 'low'); // 保持
  assert.equal(calculateRecommendedEffort('high', 'critical', false), 'max'); // 封顶 max
});

test('budget-escalator: recommendBudgetEscalation 综合升级推荐', () => {
  const rNormal = recommendBudgetEscalation({
    task: 'speech',
    currentEffort: 'low',
    gameSnapshot: { day: 1, phase: 'day', aliveCount: 10 },
  });
  assert.equal(rNormal.escalate, false);
  assert.equal(rNormal.recommendedEffort, 'low');
  assert.equal(rNormal.recommendedTokenBudget, EFFORT_TOKEN_BASELINES.low);

  const rCritical = recommendBudgetEscalation({
    task: 'vote',
    currentEffort: 'low',
    gameSnapshot: { day: 3, phase: 'vote', aliveCount: 4 },
  });
  assert.equal(rCritical.escalate, true);
  assert.equal(rCritical.recommendedEffort, 'high');
  assert.equal(rCritical.recommendedTokenBudget, EFFORT_TOKEN_BASELINES.high);
  assert.equal(rCritical.reason, 'match_point_critical_escalation');
});

// ==========================================
// 4. Shadow Adapter Tests
// ==========================================
test('shadow-adapter: createShadowSession 初始化', () => {
  const sDefault = createShadowSession();
  assert.ok(sDefault.sessionId.startsWith('shadow_'));
  assert.equal(sDefault.modelTag, 'shadow_evaluator');
  assert.equal(sDefault.enabled, true);
  assert.deepEqual(sDefault.records, []);

  const sCustom = createShadowSession({ sessionId: 'test_123', modelTag: 'jev_shadow', timeoutMs: 1000, enabled: false });
  assert.equal(sCustom.sessionId, 'test_123');
  assert.equal(sCustom.modelTag, 'jev_shadow');
  assert.equal(sCustom.timeoutMs, 1000);
  assert.equal(sCustom.enabled, false);
});

test('shadow-adapter: evaluateShadowDecision 决策比对与指标录入', async () => {
  const session = createShadowSession({ timeoutMs: 2000 });
  const liveDecision = { target: 3, latencyMs: 300, tokens: 400 };
  const context = { task: 'vote', candidates: [1, 2, 3], allowNone: false, contentLocale: 'zh-CN' };

  // 1. 成功且与 live 一致
  const r1 = await evaluateShadowDecision(
    session,
    liveDecision,
    async () => ({ target: 3, tokens: 380 }),
    context,
  );
  assert.ok(r1);
  assert.equal(r1.isLegal, true);
  assert.equal(r1.matchesLive, true);
  assert.equal(r1.shadowTarget, 3);
  assert.equal(r1.error, null);

  // 2. 成功但与 live 不一致（选择分歧）
  const r2 = await evaluateShadowDecision(
    session,
    liveDecision,
    async () => ({ target: 1, tokens: 390 }),
    context,
  );
  assert.equal(r2.isLegal, true);
  assert.equal(r2.matchesLive, false);
  assert.equal(r2.shadowTarget, 1);

  // 3. 输出非法目标
  const r3 = await evaluateShadowDecision(
    session,
    liveDecision,
    async () => ({ target: 99, tokens: 100 }),
    context,
  );
  assert.equal(r3.isLegal, false);
  assert.equal(r3.matchesLive, false);

  // 4. 影子调用异常崩溃不影响流程
  const r4 = await evaluateShadowDecision(
    session,
    liveDecision,
    async () => { throw new Error('API failure'); },
    context,
  );
  assert.equal(r4.isLegal, false);
  assert.ok(r4.error.includes('API failure'));

  // 5. 禁用时静默返回 null
  session.enabled = false;
  const r5 = await evaluateShadowDecision(session, liveDecision, async () => ({ target: 3 }), context);
  assert.equal(r5, null);
});

test('shadow-adapter: evaluateShadowDecision 超时熔断', async () => {
  const session = createShadowSession({ timeoutMs: 50 });
  const liveDecision = { target: 1 };
  const context = { task: 'vote', candidates: [1, 2] };

  const rTimeout = await evaluateShadowDecision(
    session,
    liveDecision,
    () => new Promise((resolve) => setTimeout(() => resolve({ target: 1 }), 200)),
    context,
  );

  assert.ok(rTimeout);
  assert.equal(rTimeout.isLegal, false);
  assert.ok(rTimeout.error.includes('timed out'));
});

test('shadow-adapter: computeShadowMetrics 与 formatShadowReport 统计聚合', () => {
  const session = createShadowSession();
  session.records = [
    { isLegal: true, matchesLive: true, error: null, liveLatencyMs: 200, shadowLatencyMs: 250, liveTokens: 100, shadowTokens: 110 },
    { isLegal: true, matchesLive: false, error: null, liveLatencyMs: 300, shadowLatencyMs: 350, liveTokens: 150, shadowTokens: 140 },
    { isLegal: false, matchesLive: false, error: 'failed', liveLatencyMs: 250, shadowLatencyMs: 50, liveTokens: 120, shadowTokens: 0 },
  ];

  const metrics = computeShadowMetrics(session);
  assert.equal(metrics.totalDecisions, 3);
  assert.equal(metrics.legalDecisions, 2);
  assert.equal(metrics.legalityRate, 0.667);
  assert.equal(metrics.choiceParityRate, 0.333);
  assert.equal(metrics.errorCount, 1);
  assert.equal(metrics.totalLiveTokens, 370);
  assert.equal(metrics.totalShadowTokens, 250);

  const report = formatShadowReport(session);
  assert.equal(report.sessionId, session.sessionId);
  assert.equal(report.metrics.totalDecisions, 3);
  assert.equal(report.recordsSummary.length, 3);

  // 空记录统计
  const emptyMetrics = computeShadowMetrics({ records: [] });
  assert.equal(emptyMetrics.totalDecisions, 0);
  assert.equal(emptyMetrics.legalityRate, 1.0);
});

test('EXP01: 分支覆盖补强 (budget-escalator, evidence-ranker, shadow-adapter)', async () => {
  // 1. budget-escalator: controversial & tense reasons
  const rControversial = recommendBudgetEscalation({
    task: 'vote',
    currentEffort: 'low',
    gameSnapshot: { day: 1, phase: 'day', aliveCount: 10 },
    candidates: [1, 2],
    suspicionMap: { 1: 0.82, 2: 0.80 },
  });
  assert.equal(rControversial.escalate, true);
  assert.equal(rControversial.reason, 'controversial_dilemma_escalation');

  const rTense = recommendBudgetEscalation({
    task: 'vote',
    currentEffort: 'low',
    gameSnapshot: { day: 1, phase: 'pk', aliveCount: 10 },
    candidates: [1, 2],
    suspicionMap: { 1: 0.90, 2: 0.20 },
  });
  assert.equal(rTense.escalate, true);
  assert.equal(rTense.reason, 'tense_phase_escalation');

  // 2. evidence-ranker: gargoyle_check, role_reveal, wolf_kill_vote, speech, default event, decay limits
  assert.ok(calculateRecencyWeight(0, 2, 0.05) > 0);
  assert.ok(calculateRecencyWeight(0, 2, 1.5) <= 1.0);
  assert.equal(calculateRecencyWeight(1, 0), 1.0); // currentDay <= 0

  const evSpeech = { actor: 2, type: 'speech', data: {} };
  assert.equal(calculateRelevanceScore(evSpeech, { seat: 1 }).reason, 'general_event');

  const evGargoyle = { actor: 2, type: 'gargoyle_check', data: {} };
  assert.equal(calculateRelevanceScore(evGargoyle, { seat: 1 }).reason, 'inspection_report');

  const evReveal = { actor: 2, type: 'role_reveal', data: {} };
  assert.equal(calculateRelevanceScore(evReveal, { seat: 1 }).reason, 'critical_outcome');

  const evWolfVote = { actor: 2, type: 'wolf_kill_vote', data: {} };
  assert.equal(calculateRelevanceScore(evWolfVote, { seat: 1 }).reason, 'voting_record');

  const evUnknown = { actor: 2, type: 'custom_ping', data: {} };
  assert.equal(calculateRelevanceScore(evUnknown, { seat: 1 }).reason, 'general_event');

  // null events / null context / opts defaults
  assert.deepEqual(rankEvidence(null).rankedEvidence, []);
  assert.equal(rankEvidence([evSpeech], null).rankedEvidence.length, 1);
  assert.equal(rankEvidence([evSpeech], { seat: 1 }, { decayFactor: 0.9, maxResults: 5 }).rankedEvidence.length, 1);

  // 相同分数不同 seq 排序
  const tie1 = { seq: 5, day: 1, type: 'speech', actor: 2, data: {} };
  const tie2 = { seq: 9, day: 1, type: 'speech', actor: 2, data: {} };
  const rankedTie = rankEvidence([tie1, tie2], { seat: 1 });
  assert.equal(rankedTie.rankedEvidence[0].seq, 9);

  // 3. shadow-adapter: liveDecision 缺失、timeoutMs 缺省
  const sDef = createShadowSession({ timeoutMs: undefined });
  assert.equal(sDef.timeoutMs, 5000);

  const rNoLive = await evaluateShadowDecision(
    sDef,
    null,
    async () => ({ target: 2 }),
    { task: 'vote', candidates: [2] },
  );
  assert.ok(rNoLive);
  assert.equal(rNoLive.liveTarget, null);
  assert.equal(rNoLive.liveTokens, 0);
  assert.equal(rNoLive.matchesLive, false);
});

