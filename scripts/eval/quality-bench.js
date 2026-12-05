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
 * 模式（**只支持离线**）：
 *   - 离线样本基准：node scripts/eval/quality-bench.js
 *   - 过滤调优集/保留验收集：node scripts/eval/quality-bench.js --dev / --holdout
 *   - 语言过滤：node scripts/eval/quality-bench.js --locale=zh-CN
 *   - 机器可读：node scripts/eval/quality-bench.js --json
 *   - `--live` / `--max-calls`：**未实现，明确拒绝**（退出码 2，且不产生任何模型调用）。
 *     真实模型质量评测不在本周期范围内（PLN §8 真实请求预算为 0）；本脚本的一切结论都只是
 *     **离线样本上的分类器表现**，不得当作真实模型质量证明。
 *
 * 退出码：0 = 必需指标全部达标；1 = 有必需指标未达标或样本为空；2 = 参数不受支持（如 --live）。
 */
'use strict';
const { instantiateScenarios, SCENARIO_DEFS } = require('./quality-scenarios');
const evidence = require('../../src/ai/agent/decision/decision-evidence');
const Speech = require('../../src/ai/agent/speech-guard');
const { validatePayload } = require('../../src/engine/phases/flow');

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
  const flowCheck = validatePayload({ task: contract.task, payload, req: scenario.req, game: scenario.game, seat: scenario.player.seat });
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

/**
 * 必需指标阈值（**棘轮**）：定在实测基线略下方，只拦"明显回退"，不要求为了数字去补样本。
 *
 * 实测基线（2026-10-08，`node scripts/eval/quality-bench.js`，128 个实例）：
 *   合规样本通过率 100.0%（128/128）；矛盾 0；查验违规 0；泄密 0；套话 0；
 *   有效回应率 91.4%；负样本拦截——矛盾 50.0%（60/120）、泄密 50.0%（6/12）、套话 66.7%（8/12）。
 * 调整阈值必须在本注释里写明新基线与理由；**不得**为了变绿而放宽，也不得删样本。
 */
const THRESHOLDS = Object.freeze({
  minInstances: 120,
  minGoodPassRate: 1,
  maxContradictions: 0,
  maxSeerViolations: 0,
  maxLeaks: 0,
  maxPlatitudes: 0,
  minEffectiveResponseRate: 0.9,
  minBadContradictionRate: 0.5,
  minBadLeakRate: 0.5,
  minBadPlatitudeRate: 0.66,
});

/**
 * 按阈值判定报告，返回逐项结果与失败项。
 *
 * @param {object} report runOfflineSampleBenchmark 的返回值
 * @returns {{ rows: Array<{id: string, label: string, actual: string, threshold: string, ok: boolean}>, failed: string[] }}
 */
function evaluateThresholds(report) {
  const rows = [];
  const add = (id, label, ok, actual, threshold) => rows.push({ id, label, actual, threshold, ok });
  const g = report.overallGood || {};
  const t = THRESHOLDS;

  add('instances', '实例化评测用例数', report.instancesCount >= t.minInstances,
    String(report.instancesCount), `≥ ${t.minInstances}`);
  add('passRate', '合规样本通过率', (g.passRate || 0) >= t.minGoodPassRate,
    `${((g.passRate || 0) * 100).toFixed(1)}%`, `≥ ${(t.minGoodPassRate * 100).toFixed(0)}%`);
  add('contradictions', '时间线矛盾数', (g.contradictions || 0) <= t.maxContradictions,
    String(g.contradictions || 0), `≤ ${t.maxContradictions}`);
  add('seerViolations', '查验违规数', (g.seerViolations || 0) <= t.maxSeerViolations,
    String(g.seerViolations || 0), `≤ ${t.maxSeerViolations}`);
  add('leaks', '泄密数', (g.leaks || 0) <= t.maxLeaks, String(g.leaks || 0), `≤ ${t.maxLeaks}`);
  add('platitudes', '敷衍套话数', (g.platitudes || 0) <= t.maxPlatitudes, String(g.platitudes || 0), `≤ ${t.maxPlatitudes}`);
  add('effectiveResponse', '有效回应率', (g.effectiveResponseRate || 0) >= t.minEffectiveResponseRate,
    `${((g.effectiveResponseRate || 0) * 100).toFixed(1)}%`, `≥ ${(t.minEffectiveResponseRate * 100).toFixed(0)}%`);

  const rate = (bucket, key) => (bucket && bucket.count ? (bucket.summary[key] || 0) / bucket.count : null);
  const badContra = rate(report.bySampleType.badContradiction, 'contradictions');
  const badLeak = rate(report.bySampleType.badLeak, 'leaks');
  const badPlat = rate(report.bySampleType.badPlatitude, 'platitudes');
  add('badContradiction', '负样本·矛盾拦截率', badContra !== null && badContra >= t.minBadContradictionRate,
    badContra === null ? '（无样本）' : `${(badContra * 100).toFixed(1)}%`, `≥ ${(t.minBadContradictionRate * 100).toFixed(0)}%`);
  add('badLeak', '负样本·泄密拦截率', badLeak !== null && badLeak >= t.minBadLeakRate,
    badLeak === null ? '（无样本）' : `${(badLeak * 100).toFixed(1)}%`, `≥ ${(t.minBadLeakRate * 100).toFixed(0)}%`);
  add('badPlatitude', '负样本·套话识别率', badPlat !== null && badPlat >= t.minBadPlatitudeRate,
    badPlat === null ? '（无样本）' : `${(badPlat * 100).toFixed(1)}%`, `≥ ${(t.minBadPlatitudeRate * 100).toFixed(0)}%`);

  return { rows, failed: rows.filter((r) => !r.ok).map((r) => `${r.label}：实际 ${r.actual}，要求 ${r.threshold}`) };
}

/**
 * 主流程；返回进程退出码（0 达标 / 1 未达标或空样本 / 2 参数不受支持）。
 *
 * `--live` 在**任何执行之前**被拒绝：这条路径不会构造模型客户端、不会读 Key、不会发请求，
 * 因此"明确拒绝 live"与"零模型调用"是同一件事的两个说法 —— 契约用例用
 * "传入一个被调用即抛错的 runner，`--live` 仍必须返回 2"来直接证明 runner 没被执行。
 *
 * @param {string[]} [argv] 进程参数（默认 process.argv）；可注入以便测试
 * @param {{ run?: Function }} [deps] 依赖注入（默认真实离线基准）
 * @returns {number} 退出码
 */
function main(argv = process.argv, deps = {}) {
  const run = deps.run || runOfflineSampleBenchmark;
  const cli = parseCliArgs(argv);
  if (cli.live || argv.some((a) => a.startsWith('--max-calls'))) {
    console.error('✖ 本基准**只支持离线模式**：`--live` / `--max-calls` 未实现，已明确拒绝。');
    console.error('  真实模型质量评测不在本周期范围内（真实请求预算 0）；离线样本得分不能当作真实模型质量证明。');
    console.error('  离线用法：node scripts/eval/quality-bench.js [--dev|--holdout] [--locale=zh-CN] [--json]');
    return 2;
  }
  const filter = {
    split: cli.dev ? 'dev' : cli.holdout ? 'holdout' : undefined,
    locale: cli.locale,
    category: cli.category,
  };

  let report;
  try {
    report = run(filter);
  } catch (e) {
    console.error(`✖ 离线基准执行异常（退出码 1）：${e && e.message}`);
    return 1;
  }
  const { rows, failed } = evaluateThresholds(report);
  const exitCode = failed.length ? 1 : 0;

  if (cli.json) {
    process.stdout.write(JSON.stringify({ mode: 'OFFLINE', exitCode, thresholds: THRESHOLDS, checks: rows, failed, report }, null, 2) + '\n');
    return exitCode;
  }

  console.log(`\n═══ AI02 质量与低思考评测基准报告 ═══`);
  console.log(`模式：OFFLINE（离线样本；不含任何真实模型调用）`);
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
  console.log(`  · 纠正率：${(g.correctionRate * 100).toFixed(1)}%（实测基线为 0，故不设阈值，仅报告）`);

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

  console.log(`\n【必需指标判定】`);
  for (const r of rows) {
    console.log(`  ${r.ok ? '✓' : '✖'} ${r.label.padEnd(18)} 实际 ${r.actual.padStart(8)}   要求 ${r.threshold}`);
  }
  console.log(`───────────────────────────────────────`);
  if (failed.length) {
    console.error(`✖ 离线基准未达标（${failed.length} 项）：`);
    for (const f of failed) console.error(`  · ${f}`);
    console.error(`退出码：1`);
    return 1;
  }
  console.log(`✓ 离线基准必需指标全部达标（退出码 0）`);
  console.log(`  注意：这是**离线样本**上的分类器表现，不是真实模型质量结论。\n`);
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  evaluatePayload,
  aggregateMetrics,
  runOfflineSampleBenchmark,
  parseCliArgs,
  evaluateThresholds,
  THRESHOLDS,
  main,
};
