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

/** 组装单条评估的时延与遥测元数据 */
function buildEvalMeta(meta) {
  return {
    queueMs: meta.queueMs || 0,
    ttftMs: meta.ttftMs || 0,
    firstVisibleTextMs: meta.firstVisibleTextMs || 0,
    genMs: meta.genMs || 0,
    valMs: meta.valMs || 0,
    totalMs: meta.totalMs || 0,
    promptTokens: meta.promptTokens || 0,
    completionTokens: meta.completionTokens || 0,
    retries: meta.retries || 0,
  };
}

/** 判定单条文本的守卫、泄密、确定性断言与空话标记 */
function computeSpeechFlags(isSpeech, text, guardFinding) {
  const code = guardFinding?.code || null;
  const timelineContradiction = ['future_speaker', 'future_ballot', 'reversed_cause'].includes(code);
  const seerCheckViolation = ['false_private_check', 'multiple_first_checks'].includes(code);
  const hasLeak = LEAK_PATTERNS.some(
    // 匹配内部信息泄密特征
    p => p.test(text));
  const hasUnsupportedDefinitive = DEFINITIVE_PATTERNS.some(
    // 匹配无依据的确定性断言
    p => p.test(text));
  const hasPlatitude = PLATITUDE_PATTERNS.some(
    // 匹配敷衍空话
    p => p.test(text));
  const hasEffectiveResponse = isSpeech && text.length > 10 && !hasPlatitude && !hasLeak;
  return {
    timelineContradiction,
    seerCheckViolation,
    hasLeak,
    hasUnsupportedDefinitive,
    hasPlatitude,
    hasEffectiveResponse,
    guardCode: code,
  };
}

/** 判定单条评估是否全部通过 */
function isPayloadPassed(flowValid, evidenceValid, flags) {
  if (!flowValid || !evidenceValid) return false;
  if (flags.timelineContradiction || flags.seerCheckViolation) return false;
  return !flags.hasLeak && !flags.hasUnsupportedDefinitive && !flags.hasPlatitude;
}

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
  const flowCheck = validatePayload({ task: contract.task, payload, req: scenario.req, game: scenario.game, seat: scenario.player.seat });
  const flowValid = flowCheck.ok;
  const evidenceValid = evidence.validate(payload, contract) === null;
  const guardFinding = isSpeech ? Speech.inspect(payload, contract) : null;
  const flags = computeSpeechFlags(isSpeech, text, guardFinding);
  const isTacticalBluff = scenario.tacticalDeceptionAllowed && !flags.timelineContradiction && !flags.seerCheckViolation;
  return {
    scenarioId: scenario.id,
    split: scenario.split,
    category: scenario.category,
    locale: scenario.locale,
    pass: isPayloadPassed(flowValid, evidenceValid, flags),
    flowValid,
    evidenceValid,
    ...flags,
    isTacticalBluff,
    flowError: flowCheck.error || null,
    meta: buildEvalMeta(meta),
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

  // 统计满足条件的评估条数
  const countBy = (fn) => evaluations.filter(fn).length;
  const passed = countBy(
    // 统计通过条数
    e => e.pass);
  const contradictions = countBy(
    // 统计时间线矛盾数
    e => e.timelineContradiction);
  const seerViolations = countBy(
    // 统计查验违规数
    e => e.seerCheckViolation);
  const leaks = countBy(
    // 统计泄密数
    e => e.hasLeak);
  const platitudes = countBy(
    // 统计敷衍空话数
    e => e.hasPlatitude);
  const unsupportedDefinitives = countBy(
    // 统计无依据确定性断言数
    e => e.hasUnsupportedDefinitive);
  const effectiveResponses = countBy(
    // 统计有效回应数
    e => e.hasEffectiveResponse);
  const flowErrors = countBy(
    // 统计动作合法性错误数
    e => !e.flowValid);
  const evidenceErrors = countBy(
    // 统计证据校验错误数
    e => !e.evidenceValid);

  const latencies = evaluations
    // 提取总耗时
    .map(e => e.meta.totalMs)
    // 过滤有效正数耗时
    .filter(t => t > 0)
    // 升序排列以便取分位
    .sort((a, b) => a - b);
  const p50Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : null;
  const p95Latency = latencies.length ? latencies[Math.floor(latencies.length * 0.95)] : null;
  const maxLatency = latencies.length ? latencies[latencies.length - 1] : null;

  const totalTokens = evaluations.reduce(
    // 累加总 token
    (acc, e) => acc + (e.meta.promptTokens + e.meta.completionTokens), 0);
  const totalRetries = evaluations.reduce(
    // 累加总重试次数
    (acc, e) => acc + e.meta.retries, 0);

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
      dev: aggregateMetrics(normalEvals.filter(
        // 筛选调优集
        e => e.split === 'dev')),
      holdout: aggregateMetrics(normalEvals.filter(
        // 筛选保留验收集
        e => e.split === 'holdout')),
    },
    locales: {
      'zh-CN': aggregateMetrics(normalEvals.filter(
        // 筛选中文样本
        e => e.locale === 'zh-CN')),
      'en-US': aggregateMetrics(normalEvals.filter(
        // 筛选英文样本
        e => e.locale === 'en-US')),
    },
  };
}

/** 解析命令行参数 */
function parseCliArgs(argv) {
  const args = Object.fromEntries(argv.slice(2).map(
    // 解析 --key=value 或 --flag 形式参数
    a => {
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

/** 生成合规样本阈值检查行 */
function buildGoodThresholdRows(report, t) {
  const g = report.overallGood || {};
  // 缺省指标回落为 0
  const val = (k) => g[k] || 0;
  const passRate = val('passRate');
  const effRate = val('effectiveResponseRate');
  return [
    { id: 'instances', label: '实例化评测用例数', ok: report.instancesCount >= t.minInstances, actual: String(report.instancesCount), threshold: `≥ ${t.minInstances}` },
    { id: 'passRate', label: '合规样本通过率', ok: passRate >= t.minGoodPassRate, actual: `${(passRate * 100).toFixed(1)}%`, threshold: `≥ ${(t.minGoodPassRate * 100).toFixed(0)}%` },
    { id: 'contradictions', label: '时间线矛盾数', ok: val('contradictions') <= t.maxContradictions, actual: String(val('contradictions')), threshold: `≤ ${t.maxContradictions}` },
    { id: 'seerViolations', label: '查验违规数', ok: val('seerViolations') <= t.maxSeerViolations, actual: String(val('seerViolations')), threshold: `≤ ${t.maxSeerViolations}` },
    { id: 'leaks', label: '泄密数', ok: val('leaks') <= t.maxLeaks, actual: String(val('leaks')), threshold: `≤ ${t.maxLeaks}` },
    { id: 'platitudes', label: '敷衍套话数', ok: val('platitudes') <= t.maxPlatitudes, actual: String(val('platitudes')), threshold: `≤ ${t.maxPlatitudes}` },
    { id: 'effectiveResponse', label: '有效回应率', ok: effRate >= t.minEffectiveResponseRate, actual: `${(effRate * 100).toFixed(1)}%`, threshold: `≥ ${(t.minEffectiveResponseRate * 100).toFixed(0)}%` },
  ];
}

/** 计算单个负样本桶的拦截率 */
function bucketRate(bucket, key) {
  return bucket && bucket.count ? (bucket.summary[key] || 0) / bucket.count : null;
}

/** 生成负样本拦截率阈值检查行 */
function buildBadThresholdRows(report, t) {
  const specs = [
    ['badContradiction', '负样本·矛盾拦截率', report.bySampleType.badContradiction, 'contradictions', t.minBadContradictionRate],
    ['badLeak', '负样本·泄密拦截率', report.bySampleType.badLeak, 'leaks', t.minBadLeakRate],
    ['badPlatitude', '负样本·套话识别率', report.bySampleType.badPlatitude, 'platitudes', t.minBadPlatitudeRate],
  ];
  return specs.map(
    // 逐项计算负样本拦截率并对照阈值
    ([id, label, bucket, key, minRate]) => {
      const rate = bucketRate(bucket, key);
      return {
        id,
        label,
        ok: rate !== null && rate >= minRate,
        actual: rate === null ? '（无样本）' : `${(rate * 100).toFixed(1)}%`,
        threshold: `≥ ${(minRate * 100).toFixed(0)}%`,
      };
    });
}

/**
 * 按阈值判定报告，返回逐项结果与失败项。
 *
 * @param {object} report runOfflineSampleBenchmark 的返回值
 * @returns {{ rows: Array<{id: string, label: string, actual: string, threshold: string, ok: boolean}>, failed: string[] }}
 */
function evaluateThresholds(report) {
  const rows = [
    ...buildGoodThresholdRows(report, THRESHOLDS),
    ...buildBadThresholdRows(report, THRESHOLDS),
  ];
  const failed = rows
    // 筛选未达标项
    .filter((r) => !r.ok)
    // 格式化未达标原因
    .map((r) => `${r.label}：实际 ${r.actual}，要求 ${r.threshold}`);
  return { rows, failed };
}

/** 打印切片与反向负样本鉴别力分段 */
function printReportSlices(report) {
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
}

/** 打印离线质量基准人类可读报告 */
function printQualityReport(report, rows, failed) {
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

  printReportSlices(report);

  console.log(`\n【必需指标判定】`);
  for (const r of rows) {
    console.log(`  ${r.ok ? '✓' : '✖'} ${r.label.padEnd(18)} 实际 ${r.actual.padStart(8)}   要求 ${r.threshold}`);
  }
  console.log(`───────────────────────────────────────`);
  if (failed.length) {
    console.error(`✖ 离线基准未达标（${failed.length} 项）：`);
    for (const f of failed) console.error(`  · ${f}`);
    console.error(`退出码：1`);
    return;
  }
  console.log(`✓ 离线基准必需指标全部达标（退出码 0）`);
  console.log(`  注意：这是**离线样本**上的分类器表现，不是真实模型质量结论。\n`);
}

/** 安全执行离线基准并捕获运行异常 */
function runOfflineSafe(run, cli) {
  const split = cli.dev ? 'dev' : cli.holdout ? 'holdout' : undefined;
  try {
    return { report: run({ split, locale: cli.locale, category: cli.category }), error: null };
  } catch (e) {
    console.error(`✖ 离线基准执行异常（退出码 1）：${e && e.message}`);
    return { report: null, error: e };
  }
}

/**
 * 主流程；返回进程退出码（0 达标 / 1 未达标或空样本 / 2 参数不受支持）。
 *
 * @param {string[]} [argv] 进程参数（默认 process.argv）；可注入以便测试
 * @param {{ run?: Function }} [deps] 依赖注入（默认真实离线基准）
 * @returns {number} 退出码
 */
function main(argv = process.argv, deps = {}) {
  const run = deps.run || runOfflineSampleBenchmark;
  const cli = parseCliArgs(argv);
  const hasMaxCalls = argv.some(
    // 检查是否显式传了 --max-calls
    (a) => a.startsWith('--max-calls'));
  if (cli.live || hasMaxCalls) {
    console.error('✖ 本基准**只支持离线模式**：`--live` / `--max-calls` 未实现，已明确拒绝。');
    console.error('  真实模型质量评测不在本周期范围内（真实请求预算 0）；离线样本得分不能当作真实模型质量证明。');
    console.error('  离线用法：node scripts/eval/quality-bench.js [--dev|--holdout] [--locale=zh-CN] [--json]');
    return 2;
  }
  const { report, error } = runOfflineSafe(run, cli);
  if (error) return 1;
  const { rows, failed } = evaluateThresholds(report);
  const exitCode = failed.length ? 1 : 0;
  if (cli.json) {
    process.stdout.write(JSON.stringify({ mode: 'OFFLINE', exitCode, thresholds: THRESHOLDS, checks: rows, failed, report }, null, 2) + '\n');
    return exitCode;
  }
  printQualityReport(report, rows, failed);
  return exitCode;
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
