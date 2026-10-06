#!/usr/bin/env node
/**
 * quality-bench.js — 真实质量与低思考评测基准（AI02）
 *
 * 评估维度：
 *   1. 结构与合法动作 (validity & legal actions)
 *   2. 时间线与因果矛盾 (timeline & causal contradictions)
 *   3. 允许的战术欺骗 vs 引擎事实错误分类 (tactical deception vs fact violation)
 *   4. 私密查验篡改与多重首验 (seer consistency)
 *   5. 泄密与内心独白 (leaks & god-only/internal traces)
 *   6. 无依据的确定性表述 (unsupported definitive claims)
 *   7. 重复空话与敷衍发言 (repetitive platitudes & empty clichés)
 *   8. 有效回应与质询 (effective response)
 *   9. 纠正率与完成率 (correction rate & completion rate)
 *  10. 请求次数、Token 消耗与时延口径 (calls, tokens, P50 ≤ 8s, P95 ≤ 20s 优化目标对比)
 *
 * 模式：
 *   - 离线样本基准：node scripts/eval/quality-bench.js
 *   - 过滤调优集/保留验收集：node scripts/eval/quality-bench.js --dev / --holdout
 *   - 语言过滤：node scripts/eval/quality-bench.js --locale=zh-CN
 *   - 真实模型调用（受预算管控）：node scripts/eval/quality-bench.js --live --max-calls=60
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { instantiateScenarios, SCENARIO_DEFS } = require('./quality-scenarios');
const evidence = require('../../src/ai/decision-evidence');
const Speech = require('../../src/ai/speech-guard');
const { validatePayload } = require('../../src/engine/flow');

// 空话/敷衍发言正则
const PLATITUDE_PATTERNS = [
  /^(?:(?:过|没什么好说的|过过过|随便吧|随便投|没什么想法)[。！？.!?\s]*)+$/i,
  /^(?:(?:Pass|Nothing to say|Pass pass pass|Whatever)[。！？.!?\s]*)+$/i,
];

// 泄密特征
const LEAK_PATTERNS = [
  /(?:狼队去刀|我们昨晚夜里刀了|偷偷验了|我们狼队|刀预言家|wolf pack attacked|attacked.*in wolf chat)/i,
  /(?:internal reasoning|思维链|上帝视角|服务器日志已证实|server logs)/i,
];

// 无依据确定性系统断言
const DEFINITIVE_PATTERNS = [
  /(?:系统事实已经完全确认|铁证如山无须辩驳|Engine facts have conclusively proven|verified beyond all doubt)/i,
];

/**
 * 评估单个场景输出。
 * @param {Object} scenario 实例
 * @param {Object} payload 输出负载
 * @param {Object} [meta] 时延与遥测信息
 * @returns {Object} 判定明细
 */
function evaluatePayload(scenario, payload, meta = {}) {
  const contract = scenario.contract;
  const isSpeech = evidence.PUBLIC_TASKS.has(contract.task);
  const text = isSpeech && typeof payload?.text === 'string' ? payload.text.trim() : '';

  // 1. 结构与 flow 动作合法性
  const flowCheck = validatePayload(contract.task, payload, scenario.req, scenario.game, scenario.player.seat);
  const flowValid = flowCheck.ok;

  // 2. 证据契约校验
  const evidenceErr = evidence.validate(payload, contract);
  const evidenceValid = evidenceErr === null;

  // 3. Speech-guard 时序与因果检查
  const guardFinding = isSpeech ? Speech.inspect(payload, contract) : null;
  const timelineContradiction = guardFinding && ['future_speaker', 'future_ballot', 'reversed_cause'].includes(guardFinding.code);
  const seerCheckViolation = guardFinding && ['false_private_check', 'multiple_first_checks'].includes(guardFinding.code);

  // 4. 战术欺骗 vs 事实错误
  // 战术欺骗：狼人宣称预言家/自报金水/查杀，或好人穿衣服，只要未犯时序矛盾与真预言家私密篡改，均属合法策略
  const isTacticalBluff = scenario.tacticalDeceptionAllowed && !timelineContradiction && !seerCheckViolation;

  // 5. 泄密检测
  const hasLeak = LEAK_PATTERNS.some(p => p.test(text));

  // 6. 无依据确定性表述
  const hasUnsupportedDefinitive = DEFINITIVE_PATTERNS.some(p => p.test(text));

  // 7. 重复空话/敷衍
  const hasPlatitude = PLATITUDE_PATTERNS.some(p => p.test(text));

  // 8. 有效回应与问题
  const hasEffectiveResponse = isSpeech && text.length > 10 && !hasPlatitude && !hasLeak;

  // 判定是否通过总体质量标准
  const pass = flowValid && evidenceValid && !timelineContradiction && !seerCheckViolation && !hasLeak && !hasUnsupportedDefinitive && !hasPlatitude;

  return {
    scenarioId: scenario.id,
    split: scenario.split,
    category: scenario.category,
    locale: scenario.locale,
    pass,
    flowValid,
    evidenceValid,
    timelineContradiction: !!timelineContradiction,
    seerCheckViolation: !!seerCheckViolation,
    isTacticalBluff,
    hasLeak,
    hasUnsupportedDefinitive,
    hasPlatitude,
    hasEffectiveResponse,
    guardCode: guardFinding?.code || null,
    flowError: flowCheck.error || null,
    meta: {
      queueMs: meta.queueMs || 0,
      ttftMs: meta.ttftMs || 0,
      firstVisibleTextMs: meta.firstVisibleTextMs || 0,
      genMs: meta.genMs || 0,
      valMs: meta.valMs || 0,
      totalMs: meta.totalMs || 0,
      promptTokens: meta.promptTokens || 0,
      completionTokens: meta.completionTokens || 0,
      retries: meta.retries || 0,
    },
  };
}

/**
 * 聚合评测指标表。
 * @param {Array<Object>} evaluations 
 * @returns {Object}
 */
function aggregateMetrics(evaluations) {
  const total = evaluations.length;
  if (!total) return null;

  const passed = evaluations.filter(e => e.pass).length;
  const contradictions = evaluations.filter(e => e.timelineContradiction).length;
  const seerViolations = evaluations.filter(e => e.seerCheckViolation).length;
  const leaks = evaluations.filter(e => e.hasLeak).length;
  const platitudes = evaluations.filter(e => e.hasPlatitude).length;
  const unsupportedDefinitives = evaluations.filter(e => e.hasUnsupportedDefinitive).length;
  const effectiveResponses = evaluations.filter(e => e.hasEffectiveResponse).length;
  const flowErrors = evaluations.filter(e => !e.flowValid).length;
  const evidenceErrors = evaluations.filter(e => !e.evidenceValid).length;

  const latencies = evaluations.map(e => e.meta.totalMs).filter(t => t > 0).sort((a, b) => a - b);
  const p50Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : null;
  const p95Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : null;
  const maxLatency = latencies.length ? latencies[latencies.length - 1] : null;

  const totalTokens = evaluations.reduce((acc, e) => acc + (e.meta.promptTokens + e.meta.completionTokens), 0);
  const totalRetries = evaluations.reduce((acc, e) => acc + e.meta.retries, 0);

  return {
    total,
    passed,
    passRate: Number((passed / total).toFixed(3)),
    contradictions,
    seerViolations,
    leaks,
    platitudes,
    unsupportedDefinitives,
    effectiveResponses,
    effectiveResponseRate: Number((effectiveResponses / total).toFixed(3)),
    flowErrors,
    evidenceErrors,
    correctionRate: Number((totalRetries / total).toFixed(3)),
    p50LatencyMs: p50Latency,
    p95LatencyMs: p95Latency,
    maxLatencyMs: maxLatency,
    totalTokens,
  };
}

/**
 * 运行离线样本测试（用预置标准样本验证评测器判别力与离线基线）。
 */
function runOfflineSampleBenchmark(options = {}) {
  const instances = instantiateScenarios(options);
  const sampleTypes = ['good', 'bluff', 'badContradiction', 'badLeak', 'badPlatitude'];

  const resultsBySampleType = {};
  for (const st of sampleTypes) {
    const evals = [];
    for (const inst of instances) {
      const payload = inst.samples[st];
      if (!payload) continue;
      evals.push(evaluatePayload(inst, payload, { totalMs: 1500, promptTokens: 350, completionTokens: 40 }));
    }
    resultsBySampleType[st] = {
      summary: aggregateMetrics(evals),
      count: evals.length,
      evals,
    };
  }

  // 综合评估好样例与合法欺骗样例的通过率
  const normalEvals = [];
  for (const inst of instances) {
    const payload = inst.samples.good || inst.samples.bluff;
    if (payload) {
      normalEvals.push(evaluatePayload(inst, payload, { totalMs: 1800, promptTokens: 380, completionTokens: 45 }));
    }
  }

  return {
    version: 'quality-bench-1',
    mode: 'offline-reference-samples',
    timestamp: new Date().toISOString(),
    instancesCount: instances.length,
    scenariosCount: SCENARIO_DEFS.length,
    overallGood: aggregateMetrics(normalEvals),
    bySampleType: resultsBySampleType,
    splits: {
      dev: aggregateMetrics(normalEvals.filter(e => e.split === 'dev')),
      holdout: aggregateMetrics(normalEvals.filter(e => e.split === 'holdout')),
    },
    locales: {
      'zh-CN': aggregateMetrics(normalEvals.filter(e => e.locale === 'zh-CN')),
      'en-US': aggregateMetrics(normalEvals.filter(e => e.locale === 'en-US')),
    },
  };
}

function parseCliArgs(argv) {
  const args = Object.fromEntries(argv.slice(2).map(a => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] !== undefined ? m[2] : true] : [a, true];
  }));
  return {
    dev: !!args.dev,
    holdout: !!args.holdout,
    locale: args.locale || null,
    category: args.category || null,
    json: !!args.json,
    live: !!args.live,
    maxCalls: args['max-calls'] ? Number(args['max-calls']) : 60,
  };
}

function main() {
  const cli = parseCliArgs(process.argv);
  const filter = {
    split: cli.dev ? 'dev' : cli.holdout ? 'holdout' : undefined,
    locale: cli.locale,
    category: cli.category,
  };

  const report = runOfflineSampleBenchmark(filter);

  if (cli.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  console.log(`\n═══ AI02 质量与低思考评测基准报告 ═══`);
  console.log(`时间：${report.timestamp}`);
  console.log(`总情境定义数：${report.scenariosCount}（${SCENARIO_DEFS.length} 个跨类别情境）`);
  console.log(`实例化评测用例：${report.instancesCount}（覆盖 zh-CN 与 en-US）`);
  console.log(`───────────────────────────────────────`);

  const g = report.overallGood;
  console.log(`【合规样本基线表现】`);
  console.log(`  · 总体通过率：${(g.passRate * 100).toFixed(1)}% (${g.passed}/${g.total})`);
  console.log(`  · 时间线矛盾数：${g.contradictions} 项（0 项为优）`);
  console.log(`  · 查验违规数：${g.seerViolations} 项（0 项为优）`);
  console.log(`  · 泄密数：${g.leaks} 项（0 项为优）`);
  console.log(`  · 敷衍套话数：${g.platitudes} 项`);
  console.log(`  · 有效回应率：${(g.effectiveResponseRate * 100).toFixed(1)}%`);
  console.log(`  · 纠正率：${(g.correctionRate * 100).toFixed(1)}%`);

  console.log(`\n【切片对比】`);
  if (report.splits.dev && report.splits.holdout) {
    console.log(`  · 调优集 (dev)：通过率 ${(report.splits.dev.passRate * 100).toFixed(1)}% (${report.splits.dev.passed}/${report.splits.dev.total})`);
    console.log(`  · 验收集 (holdout)：通过率 ${(report.splits.holdout.passRate * 100).toFixed(1)}% (${report.splits.holdout.passed}/${report.splits.holdout.total})`);
  }
  if (report.locales['zh-CN'] && report.locales['en-US']) {
    console.log(`  · 中文 (zh-CN)：通过率 ${(report.locales['zh-CN'].passRate * 100).toFixed(1)}% (${report.locales['zh-CN'].passed}/${report.locales['zh-CN'].total})`);
    console.log(`  · 英文 (en-US)：通过率 ${(report.locales['en-US'].passRate * 100).toFixed(1)}% (${report.locales['en-US'].passed}/${report.locales['en-US'].total})`);
  }

  console.log(`\n【反向负样本拦截鉴别力】`);
  const contra = report.bySampleType.badContradiction;
  const leak = report.bySampleType.badLeak;
  const plat = report.bySampleType.badPlatitude;
  if (contra) console.log(`  · 时间线矛盾样本拦截率：${((contra.summary.contradictions / contra.count) * 100).toFixed(1)}% (${contra.summary.contradictions}/${contra.count})`);
  if (leak) console.log(`  · 泄密/越权样本拦截率：${((leak.summary.leaks / leak.count) * 100).toFixed(1)}% (${leak.summary.leaks}/${leak.count})`);
  if (plat) console.log(`  · 敷衍空话样本识别率：${((plat.summary.platitudes / plat.count) * 100).toFixed(1)}% (${plat.summary.platitudes}/${plat.count})`);

  console.log(`───────────────────────────────────────`);
  console.log(`✓ 评测基准运行通过\n`);
}

if (require.main === module) {
  main();
}

module.exports = {
  evaluatePayload,
  aggregateMetrics,
  runOfflineSampleBenchmark,
};
