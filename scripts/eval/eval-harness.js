#!/usr/bin/env node
/**
 * eval-harness.js — 评测 harness（P1-6）
 *
 * 做什么：按「固定种子 × 配置矩阵」批量跑对局，产出可比较的指标表，并跟基线对比做回归门禁。
 *
 * 两种模式，用途完全不同（**不要混着看**）：
 *   · 默认 mock：脚本化随机智能体，零成本、**完全确定性**。
 *     它测的是**引擎流程与规则平衡**，以及"改动有没有把流程弄坏"。
 *     指标里的投票命中率/查验命中率此时是**随机基线**，不是 AI 强弱。
 *   · --live：真实 LLM。此时投票命中率、查验命中率、悍跳存活率、token 成本、p90 延迟才反映 AI 真实水平。
 *     单 API Key = 1 并发 → 天然串行；用 --max-calls 兜住花费。
 *
 * 用法：
 *   node scripts/eval/eval-harness.js                          # mock，2 个引擎配置 × 8 局
 *   node scripts/eval/eval-harness.js --games=20 --json        # 只看机器可读结果
 *   node scripts/eval/eval-harness.js --live --games=2 --max-calls=200
 *     ⚠️ --games=N 是**每个配置** N 局！默认跑 2 个配置（base + nosheriff）→
 *        --games=2 实际会打 **4 局真局**（实测踩到：批准"2 局"却会跑到 4 局，成本翻倍）。
 *        只想跑两局就配合 --configs=base，或跑完 N 局后手动收手。
 *   node scripts/eval/eval-harness.js --update-baseline        # 把本次结果写成新基线（改引擎后要看懂差异再用）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { Game } = require('../../src/engine/game/game');
const { runGame } = require('../../src/engine/phases/flow');
const { BOARDS } = require('../../src/engine/rules/roles');
const { mergeRules } = require('../../src/engine/rules/rules');
const { makeRng } = require('../../src/engine/game/rng');
const { makeMockAgentFactory, auditIsolation } = require('../mock-agent');
const metrics = require('./metrics');

/** 空日志函数 */
const noop = () => {};
const silent = { debug: noop, info: noop, warn: noop, error: noop };

/**
 * 配置矩阵。`affects` 说明这条配置在哪个模式下才有意义：
 *  - engine：改规则/流程 → mock 与 live 都能测
 *  - ai：只改 AI 层行为 → mock 局绕过了 AI 层，跑它等于重复劳动
 */
const CONFIGS = {
  base: { affects: 'engine', desc: '默认规则' },
  nosheriff: { affects: 'engine', rules: { sheriff: false }, desc: '关闭警长竞选' },
  noexplode: { affects: 'engine', rules: { allowSelfExplode: false }, desc: '禁止自爆' },
  fast: { affects: 'ai', llm: { effortPolicy: 'flat', fastEffort: 'low' }, desc: '统一低思考档' },
  noreflect: { affects: 'ai', llm: { digestMinEvents: 999 }, desc: '关闭日切反思' },
  nostruct: { affects: 'ai', llm: { structuredOutput: 'off' }, desc: '关闭结构化输出' },
};

/** 解析命令行参数 */
function parseArgs(argv) {
  const args = Object.fromEntries(argv.slice(2).map(
    // 解析 --key=value 或 --flag 形式参数
    (a) => {
      const m = a.match(/^--([^=]+)(?:=(.*))?$/);
      return m ? [m[1], m[2] !== undefined ? m[2] : true] : [a, true];
    }));
  return {
    games: Number(args.games || 8),
    seed: Number(args.seed || 1000),
    board: args.board || 'adv12',
    live: !!args.live,
    maxCalls: args['max-calls'] ? Number(args['max-calls']) : Infinity,
    json: !!args.json,
    updateBaseline: !!args['update-baseline'],
    baseline: args.baseline || path.join(__dirname, '..', '..', 'eval', 'baseline.json'),
    report: args.report || null,
    configs: args.configs ? String(args.configs).split(',') : null,
  };
}

/** 每局一个独立种子：同一次运行内可复现，不同局之间不相关 */
const seedFor = (base, i) => (base + i * 7919) >>> 0;

/**
 * 跑一局。**依赖注入**式设计：agentFactory 可由调用方给（测试用），
 * 也可以在 live 模式下由 harness 自己按配置构造。
 */
async function runOneGame(opts) {
  const {
    id, seed, board, rules, agentFactory, stepPauseMs = 1, logger = silent,
  } = opts;
  const boardDef = BOARDS[board] || BOARDS.adv12;
  const seatCount = Object.values(boardDef.roles).reduce(
    // 累加板子总座位数
    (a, b) => a + b, 0);
  const players = Array.from(
    { length: seatCount },
    // 生成默认评测玩家占位
    (_, k) => ({ name: `P${k + 1}`, isHuman: false }));
  const game = new Game({
    id, board: boardDef.roles, rules: mergeRules(rules || {}), players,
    agentFactory, stepPauseMs, logger, seed,
  });
  await runGame(game);
  const audit = auditIsolation(game);
  return { game, audit };
}

/** 在 live 模式下读取 config.json 并校验 apiKey */
function loadLiveConfig(mode) {
  if (mode !== 'live') return null;
  const { createConfig } = require('../../src/platform/config/config');
  const cfgFile = path.join(__dirname, '..', '..', 'config.json');
  if (!fs.existsSync(cfgFile)) {
    console.error('--live 需要 config.json（含 API Key）。先启动一次服务并在设置页填好。');
    process.exit(1);
  }
  const llmCfg = createConfig(cfgFile).load().config;
  if (!llmCfg.apiKey) {
    console.error('config.json 里没有 apiKey，无法跑 --live。');
    process.exit(1);
  }
  return llmCfg;
}

/** 按模式构造单局智能体工厂 */
function createHarnessAgentFactory(mode, conf, llmCfg, rng) {
  if (mode === 'live') {
    const { makeAgentFactory } = require('../../src/ai/agent/agent');
    return makeAgentFactory({ ...llmCfg, ...(conf.llm || {}), journal: false }, silent, null, null);
  }
  const explodeRate = conf.rules && conf.rules.allowSelfExplode === false ? 0 : 0.02;
  return makeMockAgentFactory(rng, { explodeRate });
}

/** 执行单个配置下的单局并采集指标 */
async function runSingleHarnessGame(ctx) {
  const { name, conf, i, args, mode, llmCfg, runTag } = ctx;
  const seed = seedFor(args.seed, i);
  const id = `eval-${name}-${args.seed}-${i}-${runTag}`;
  const agentFactory = createHarnessAgentFactory(mode, conf, llmCfg, makeRng(seed));
  const { game, audit } = await runOneGame({ id, seed, board: args.board, rules: conf.rules, agentFactory });
  if (!game.finished || !['good', 'wolf', 'draw'].includes(game.winner)) throw new Error('未正常产生胜负');
  const m = metrics.extractGameMetrics(game, { seed, board: args.board, config: name, audit });
  if (!args.json) {
    const winLabel = game.winner === 'good' ? '好人胜' : game.winner === 'wolf' ? '狼人胜' : '平局';
    const callText = m.llm.calls ? ` · 调用${m.llm.calls}` : '';
    process.stdout.write(`  ${name} #${i + 1}: ${winLabel} · ${game.day}天 · 事件${m.events}${callText}\n`);
  }
  return m;
}

/** 批量运行配置矩阵 */
async function runConfigMatrix(configNames, args, mode, llmCfg) {
  const runTag = mode === 'live' ? `L${Date.now().toString(36)}` : 'M';
  const errors = [];
  const perConfig = {};
  let callsSoFar = 0;
  let aborted = false;
  const t0 = Date.now();
  for (const name of configNames) {
    const conf = CONFIGS[name];
    perConfig[name] = [];
    for (let i = 0; i < args.games && !aborted; i++) {
      if (callsSoFar >= args.maxCalls) { aborted = true; break; }
      try {
        const m = await runSingleHarnessGame({ name, conf, i, args, mode, llmCfg, runTag });
        perConfig[name].push(m);
        callsSoFar += m.llm.calls;
      } catch (e) {
        console.error(`  ✗ ${name} #${i + 1} 异常：${e.message}`);
        errors.push({ config: name, seed: seedFor(args.seed, i), error: e.message });
      }
    }
    if (aborted) break;
  }
  return { perConfig, errors, aborted, elapsedSec: ((Date.now() - t0) / 1000).toFixed(1) };
}

/** 格式化百分比指标 */
const pct = (v) => (v == null ? '  -  ' : `${(v * 100).toFixed(1)}%`);

/** 打印可读评测汇总表 */
function printSummaryReport(ctx) {
  const { mode, boardDef, args, aggregates, overall, aborted, elapsedSec } = ctx;
  console.log('');
  console.log(`═══ 评测结果（模式 ${mode}，板子 ${boardDef.name}，每配置 ${args.games} 局，种子基准 ${args.seed}）═══`);
  console.log('配置'.padEnd(12) + '局数'.padStart(5) + '好人胜'.padStart(9) + '狼人胜'.padStart(9) + '均天数'.padStart(8) + '投票命中'.padStart(10) + '查验命中'.padStart(10) + '悍跳/局'.padStart(9) + '调用/局'.padStart(9) + 'p90延迟'.padStart(9));
  for (const [name, a] of Object.entries(aggregates)) {
    const p90 = a.latency.p90 == null ? '-' : `${a.latency.p90}ms`;
    console.log(
      name.padEnd(12) + String(a.games).padStart(5) + pct(a.winRate.good).padStart(9) + pct(a.winRate.wolf).padStart(9)
      + String(a.avgDays).padStart(8) + pct(a.vote.hitWolfRate).padStart(10) + pct(a.seer.hitRate).padStart(10)
      + String(a.fakeClaim.perGame).padStart(9) + String(a.cost.callsPerGame).padStart(9) + String(p90).padStart(9));
  }
  console.log('');
  console.log(`隔离审计：${overall.isolationProblems === 0 ? '全部通过 ✓' : `发现 ${overall.isolationProblems} 处泄漏 ✗`}`);
  const causes = Object.entries(overall.deathCauses).map(
    // 格式化死因计数
    ([k, v]) => `${k}:${v}`).join('  ') || '(无)';
  console.log(`死亡原因分布：${causes}`);
  console.log(`耗时 ${elapsedSec}s${aborted ? `（已按 --max-calls=${args.maxCalls} 提前停止）` : ''}`);
  if (mode === 'mock') {
    console.log('提示：mock 局是随机策略，投票/查验命中率反映的是**随机基线**；要看 AI 真实水平请加 --live。');
  }
}

/** 格式化基线对比数值 */
const fmtDiffVal = (v) => (typeof v === 'number' ? (Math.abs(v) < 1 ? v.toFixed(3) : String(v)) : String(v));

/** 读取并校验与当前模式匹配的基线文件 */
function readValidBaseline(baselinePath, mode) {
  if (!fs.existsSync(baselinePath)) {
    console.log(`\n（还没有基线文件：${path.relative(process.cwd(), baselinePath)}，可用 --update-baseline 生成）`);
    return null;
  }
  let base;
  try { base = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); } catch (_) { base = null; }
  if (!base || !base.overall || base.mode !== mode) {
    if (base) console.log(`\n（基线是 ${base.mode} 模式生成的，本次是 ${mode} 模式，跳过对比）`);
    return null;
  }
  return base;
}

/** 执行基线对比与写入 */
function compareWithBaseline(args, mode, overall, aggregates) {
  const base = readValidBaseline(args.baseline, mode);
  if (!base) return;
  const cmp = metrics.compareBaseline(overall, base.overall);
  if (args.json) console.log(JSON.stringify({ mode, overall, configs: aggregates, baseline: cmp }, null, 2));
  console.log(`\n基线对比（${path.relative(process.cwd(), args.baseline)} @ ${base.generatedAt}）：`);
  for (const d of cmp.diffs) {
    console.log(`  ${d.ok ? '✓' : '✗'} ${d.path.padEnd(24)} 基线 ${fmtDiffVal(d.baseline).padStart(8)} → 本次 ${fmtDiffVal(d.current).padStart(8)}  Δ${d.delta > 0 ? '+' : ''}${fmtDiffVal(d.delta)}`);
  }
  if (!cmp.ok) {
    console.error('\n✗ 指标超出容差 —— 若这是有意的改动，请确认原因后用 --update-baseline 更新基线。');
    process.exitCode = 1;
  } else {
    console.log('\n✓ 全部指标在容差内');
  }
}

/** 保存基线与报告文件 */
function handleOutputs(args, mode, baselinePayload, extras) {
  const { aggregates, perConfig, errors } = extras;
  if (args.updateBaseline) {
    fs.mkdirSync(path.dirname(args.baseline), { recursive: true });
    fs.writeFileSync(args.baseline, JSON.stringify(baselinePayload, null, 2));
    console.log(`\n✓ 基线已更新：${path.relative(process.cwd(), args.baseline)}`);
  } else {
    compareWithBaseline(args, mode, baselinePayload.overall, aggregates);
  }
  if (args.report) {
    fs.mkdirSync(path.dirname(args.report), { recursive: true });
    fs.writeFileSync(args.report, JSON.stringify({ ...baselinePayload, raw: perConfig, errors }, null, 2));
    console.log(`报告已写入：${args.report}`);
  }
  if (args.json && !fs.existsSync(args.baseline)) console.log(JSON.stringify({ mode, overall: baselinePayload.overall, configs: aggregates }, null, 2));
}

/** 评测 harness 主入口 */
async function main() {
  const args = parseArgs(process.argv);
  const mode = args.live ? 'live' : 'mock';
  const boardDef = BOARDS[args.board] || BOARDS.adv12;
  const wanted = args.configs || Object.keys(CONFIGS);
  const configNames = wanted.filter(
    // 过滤当前模式下有效且支持的配置名
    (c) => CONFIGS[c] && (mode === 'live' || CONFIGS[c].affects === 'engine'));
  if (!configNames.length) {
    console.error(`没有可跑的配置（模式 ${mode}）。可选：${Object.keys(CONFIGS).join(', ')}`);
    process.exit(1);
  }
  const llmCfg = loadLiveConfig(mode);
  const { perConfig, errors, aborted, elapsedSec } = await runConfigMatrix(configNames, args, mode, llmCfg);
  const aggregates = {};
  for (const name of Object.keys(perConfig)) {
    if (perConfig[name].length) aggregates[name] = metrics.aggregate(perConfig[name]);
  }
  const overall = metrics.aggregate(Object.values(perConfig).flat());
  if (!args.json) printSummaryReport({ mode, boardDef, args, aggregates, overall, aborted, elapsedSec });
  const baselinePayload = {
    generatedAt: new Date().toISOString(), mode, board: args.board, games: args.games, seed: args.seed, overall, configs: aggregates,
  };
  handleOutputs(args, mode, baselinePayload, { aggregates, perConfig, errors });
}

if (require.main === module) {
  main().catch(
    // 顶层未捕获异常按非零退出
    (e) => { console.error(e.stack || e.message); process.exit(1); });
}

module.exports = { runOneGame, parseArgs, seedFor, CONFIGS, metrics };
