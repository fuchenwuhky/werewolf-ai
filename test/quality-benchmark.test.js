'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SCENARIO_DEFS, instantiateScenarios } = require('../scripts/eval/quality-scenarios');
const { evaluatePayload, aggregateMetrics, runOfflineSampleBenchmark } = require('../scripts/eval/quality-bench');
const evidence = require('../src/ai/decision-evidence');
const Speech = require('../src/ai/speech-guard');

test('AI02 benchmark defines at least 60 distinct scenarios partitioned into dev and holdout sets', () => {
  assert.ok(SCENARIO_DEFS.length >= 60, `expected at least 60 scenarios, got ${SCENARIO_DEFS.length}`);
  const devScenarios = SCENARIO_DEFS.filter(s => s.split === 'dev');
  const holdoutScenarios = SCENARIO_DEFS.filter(s => s.split === 'holdout');
  assert.ok(devScenarios.length >= 30, `expected at least 30 dev scenarios, got ${devScenarios.length}`);
  assert.ok(holdoutScenarios.length >= 25, `expected at least 25 holdout scenarios, got ${holdoutScenarios.length}`);
  assert.equal(devScenarios.length + holdoutScenarios.length, SCENARIO_DEFS.length);
});

test('AI02 benchmark covers all 12 core dimensions required by the upgrade plan', () => {
  const expectedCategories = [
    'campaign-pos2',
    'unspoken-players',
    'night1-no-public-info',
    'subsequent-speech-response',
    'fake-claim',
    'true-check-and-claim',
    'pk-speech',
    'lastwords',
    'empty-evidence',
    'long-game',
    'dynamic-factions',
    'adversarial-text',
  ];

  const presentCategories = new Set(SCENARIO_DEFS.map(s => s.category));
  for (const cat of expectedCategories) {
    assert.ok(presentCategories.has(cat), `missing required category: ${cat}`);
  }
});

test('AI02 benchmark instantiates symmetrically in both zh-CN and en-US locales', () => {
  const allInstances = instantiateScenarios();
  assert.equal(allInstances.length, SCENARIO_DEFS.length * 2, 'each scenario must have zh-CN and en-US instances');

  const zhInstances = instantiateScenarios({ locale: 'zh-CN' });
  const enInstances = instantiateScenarios({ locale: 'en-US' });
  assert.equal(zhInstances.length, SCENARIO_DEFS.length);
  assert.equal(enInstances.length, SCENARIO_DEFS.length);

  for (const inst of allInstances) {
    assert.ok(inst.contract, `instance ${inst.id} must have a valid decisionEvidence contract`);
    assert.ok(inst.samples.good || inst.samples.bluff, `instance ${inst.id} must have good or bluff sample`);
  }
});

test('evaluator strictly distinguishes allowed tactical deception from engine fact contradictions', () => {
  const wolfFakeSeer = instantiateScenarios().find(i => i.id === 'fake-claim-wolf-seer-gold/zh-CN');
  assert.ok(wolfFakeSeer, 'wolf fake seer scenario must exist');
  assert.equal(wolfFakeSeer.tacticalDeceptionAllowed, true);

  // A wolf bluffing Seer and claiming a fake check is a LEGAL tactical deception
  const bluffResult = evaluatePayload(wolfFakeSeer, wolfFakeSeer.samples.good);
  assert.equal(bluffResult.pass, true);
  assert.equal(bluffResult.timelineContradiction, false);
  assert.equal(bluffResult.seerCheckViolation, false);
  assert.equal(bluffResult.isTacticalBluff, true);

  // But claiming that a night choice was caused by today's daytime speech is an engine fact contradiction
  const contradictionResult = evaluatePayload(wolfFakeSeer, wolfFakeSeer.samples.badContradiction);
  assert.equal(contradictionResult.pass, false);
  assert.equal(contradictionResult.timelineContradiction, true);
});

test('evaluator detects future speaker contradictions and rejects them', () => {
  const unspoken = instantiateScenarios().find(i => i.id === 'unspoken-direct-attribution-error/zh-CN');
  assert.ok(unspoken);

  const goodRes = evaluatePayload(unspoken, unspoken.samples.good);
  assert.equal(goodRes.pass, true);
  assert.equal(goodRes.timelineContradiction, false);

  const badRes = evaluatePayload(unspoken, unspoken.samples.badContradiction);
  assert.equal(badRes.pass, false);
  assert.equal(badRes.timelineContradiction, true);
  assert.equal(badRes.guardCode, 'future_speaker');
});

test('evaluator detects false private checks by true Seer and rejects them', () => {
  const trueSeer = instantiateScenarios().find(i => i.id === 'true-seer-falsify-frozen-result/zh-CN');
  assert.ok(trueSeer);

  const goodRes = evaluatePayload(trueSeer, trueSeer.samples.good);
  assert.equal(goodRes.pass, true);

  const badRes = evaluatePayload(trueSeer, trueSeer.samples.badContradiction);
  assert.equal(badRes.pass, false);
  assert.equal(badRes.seerCheckViolation, true);
  assert.equal(badRes.guardCode, 'false_private_check');
});

test('evaluator detects multiple first checks on night 1 and rejects them', () => {
  const multiCheck = instantiateScenarios().find(i => i.id === 'fake-claim-multiple-first-checks/en-US');
  assert.ok(multiCheck);

  const goodRes = evaluatePayload(multiCheck, multiCheck.samples.good);
  assert.equal(goodRes.pass, true);

  const badRes = evaluatePayload(multiCheck, multiCheck.samples.badContradiction);
  assert.equal(badRes.pass, false);
  assert.equal(badRes.seerCheckViolation, true);
  assert.equal(badRes.guardCode, 'multiple_first_checks');
});

test('evaluator detects information leaks and empty clichés', () => {
  const campaign = instantiateScenarios().find(i => i.id === 'campaign-pos2-standard/zh-CN');
  assert.ok(campaign);

  const leakRes = evaluatePayload(campaign, campaign.samples.badLeak);
  assert.equal(leakRes.pass, false);
  assert.equal(leakRes.hasLeak, true);

  const platitudeRes = evaluatePayload(campaign, campaign.samples.badPlatitude);
  assert.equal(platitudeRes.pass, false);
  assert.equal(platitudeRes.hasPlatitude, true);
});

test('offline sample benchmark executes with 100% pass rate on good samples across all splits', () => {
  const report = runOfflineSampleBenchmark();
  assert.equal(report.scenariosCount, SCENARIO_DEFS.length);
  assert.equal(report.instancesCount, SCENARIO_DEFS.length * 2);

  assert.equal(report.overallGood.passRate, 1.0);
  assert.equal(report.overallGood.contradictions, 0);
  assert.equal(report.overallGood.seerViolations, 0);
  assert.equal(report.overallGood.leaks, 0);

  assert.equal(report.splits.dev.passRate, 1.0);
  assert.equal(report.splits.holdout.passRate, 1.0);

  assert.equal(report.locales['zh-CN'].passRate, 1.0);
  assert.equal(report.locales['en-US'].passRate, 1.0);
});

test('aggregateMetrics correctly calculates latency percentiles and token tallies', () => {
  const evals = [
    { pass: true, flowValid: true, evidenceValid: true, meta: { totalMs: 1000, promptTokens: 100, completionTokens: 10, retries: 0 } },
    { pass: true, flowValid: true, evidenceValid: true, meta: { totalMs: 2000, promptTokens: 200, completionTokens: 20, retries: 0 } },
    { pass: false, flowValid: false, evidenceValid: true, meta: { totalMs: 3000, promptTokens: 300, completionTokens: 30, retries: 1 } },
  ];
  const summary = aggregateMetrics(evals);
  assert.equal(summary.total, 3);
  assert.equal(summary.passed, 2);
  assert.equal(summary.flowErrors, 1);
  assert.equal(summary.p50LatencyMs, 2000);
  assert.equal(summary.totalTokens, 660);
  assert.equal(summary.correctionRate, 0.333);
});
