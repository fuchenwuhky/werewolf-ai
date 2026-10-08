#!/usr/bin/env node
/**
 * coverage-gate.js — 覆盖率门禁（零依赖）
 *
 * ## 口径（BE-D04 改造后）
 * 跑一次全量测试并同时产出两种报告：
 *   1. **LCOV**（`--test-reporter=lcov`）→ 交给 `scripts/checks/backend/coverage-report.js` 解析。
 *      它以**仓库相对路径**为键、带 `LF/LH/BRF/BRH/FNF/FNH` **原始计数**，因此可以按真实规模
 *      **加权聚合**一个家族，也能判"某个实现根本没进报告"。
 *   2. **文本表格**（spec reporter）→ 只用来取 `all files` 汇总行做**旧口径对照**与一致性交叉校验。
 *
 * 旧实现按 basename（`/^\s*([\w.-]+\.js)\s*\|/`）识别文件：同名文件互相覆盖、"实现没进报告"
 * 看不出来、家族覆盖率只能拿门面单文件冒充。这里全部改掉。
 *
 * ## 阈值（不降低）
 * - 全局：行 **92** / 分支 **84** / 函数 **86**
 * - API 家族（门面 `src/api.js` ＋ 实现模块 `src/api/**`）：行 **85** / 分支 **75**
 *
 * ## 非零退出的情形
 * 子进程测试失败、报告文件缺失、报告为空、解析结构非法（缺汇总行／计数非法／重复 SF／路径不可用）、
 * 家族实现未进入报告、任一项低于阈值、两种口径互相矛盾。
 *
 * ## 用法
 *   node scripts/coverage-gate.js                     # 跑全量测试并判定（npm run coverage）
 *   node scripts/coverage-gate.js --report            # 额外列出覆盖率偏低的文件
 *   node scripts/coverage-gate.js --lcov=<file>       # 只判定已有报告，不跑测试（夹具／人工核查用）
 *   node scripts/coverage-gate.js --json              # 机器可读结果
 *   --line=92 --branch=84 --funcs=86                  # 覆盖全局阈值（家族阈值不提供覆盖入口）
 */
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  API_FACADE, parseLcov, listJsFiles, evaluateCoverage, parseSpecAllFiles,
} = require('./checks/backend/coverage-report');

const ROOT = path.join(__dirname, '..');
const DEFAULT_THRESHOLDS = { line: 92, branch: 84, funcs: 86 };
const API_THRESHOLDS = { line: 85, branch: 75 };
/** 两种口径允许的最大差值（百分点）：同一份报告算出来的，差多了说明键或解析出了问题 */
const CROSS_CHECK_TOLERANCE = 0.05;
/** 本脚本自己创建的临时目录前缀：只有自己产出的报告才做"文本表格 vs LCOV"交叉校验 */
const SANDBOX_PREFIX = 'ww-coverage-';

/** 取 `--name=value` 形式的数值参数 */
function argOf(name, dflt) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : dflt;
}

/** API 家族的实现文件清单（门面 + `src/api/**`，从磁盘现取，不写死） */
function familyFiles() {
  return [API_FACADE, ...listJsFiles(ROOT, 'src/api')];
}

/** 在隔离临时目录里跑全量测试并产出 LCOV；返回 { status, out, lcovPath, sandbox } */
function runCoverage() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX));
  const lcovPath = path.join(sandbox, 'lcov.info');
  const res = spawnSync(process.execPath, [
    '--test', '--experimental-test-coverage',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=lcov', `--test-reporter-destination=${lcovPath}`,
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: res.status, out: `${res.stdout || ''}\n${res.stderr || ''}`, lcovPath, sandbox };
}

/** 读报告文件：缺失／空／读不动都返回 problem（调用方据此非零退出） */
function readReport(lcovPath) {
  if (!fs.existsSync(lcovPath)) return { text: null, problem: `覆盖率报告不存在：${lcovPath}` };
  let text;
  try {
    text = fs.readFileSync(lcovPath, 'utf8');
  } catch (e) {
    return { text: null, problem: `覆盖率报告读不动（${(e && e.code) || e.message}）：${lcovPath}` };
  }
  if (!text.trim()) return { text: null, problem: `覆盖率报告是空的：${lcovPath}（"没测到"不等于"通过"）` };
  return { text, problem: null };
}

/** 主流程；返回进程退出码 */
function main() {
  const thresholds = {
    line: argOf('line', DEFAULT_THRESHOLDS.line),
    branch: argOf('branch', DEFAULT_THRESHOLDS.branch),
    funcs: argOf('funcs', DEFAULT_THRESHOLDS.funcs),
  };
  const explicitLcov = process.argv.find((a) => a.startsWith('--lcov='));
  let out = '';
  let lcovPath = explicitLcov ? explicitLcov.split('=')[1] : null;
  let sandbox = null;
  const extraProblems = [];

  if (lcovPath) {
    console.log(`▶ 只判定已有报告（不跑测试）：${lcovPath}`);
  } else {
    console.log('运行测试并收集覆盖率（LCOV + 文本表格）…');
    const run = runCoverage();
    out = run.out;
    lcovPath = run.lcovPath;
    sandbox = run.sandbox;
    const fail = /^ℹ fail (\d+)/m.exec(out);
    if (fail && Number(fail[1]) > 0) {
      extraProblems.push(`有 ${fail[1]} 项测试失败，覆盖率再高也没有意义`);
      const names = out.split(/\r?\n/).filter((line) => /^✖ .*\(\d|^not ok \d+ - /.test(line));
      if (names.length) console.error(names.join('\n').slice(0, 5000));
    }
  }

  try {
    const { text, problem } = readReport(lcovPath);
    if (problem) {
      console.error(`✖ ${problem}`);
      return 1;
    }
    const { files, problems: parseProblems } = parseLcov(text);
    if (!files.size) {
      console.error('✖ 覆盖率报告里一条文件记录都没有（解析失败或报告范围为空）');
      return 1;
    }

    const family = familyFiles();
    const { global, family: familyAgg, rows, problems } = evaluateCoverage({
      files,
      familyFiles: family,
      globalThresholds: thresholds,
      familyThresholds: API_THRESHOLDS,
      extraProblems: [...extraProblems, ...parseProblems],
    });

    // 旧口径对照 + 交叉校验：同一份报告算出来的两个数字必须一致，否则说明键或解析出了问题。
    // 只在"报告由本脚本自己跑出来"时才校验（--lcov 指向外部报告时没有对应的文本表格）。
    const spec = parseSpecAllFiles(out);
    if (spec && Math.abs(spec.line - global.line) > CROSS_CHECK_TOLERANCE) {
      problems.push(`两种口径不一致：文本表格 all files 行 ${spec.line}% vs LCOV 聚合 ${global.line.toFixed(2)}%（键或解析有问题）`);
    }

    const fmt = (v) => `${v.toFixed(2)}%`;
    console.log('');
    for (const r of rows) {
      console.log(`  ${r.ok ? '✓' : '✖'} ${r.label.padEnd(14)} ${fmt(r.value).padStart(8)}  阈值 ${String(r.threshold).padStart(3)}%`);
    }
    console.log(`  · 覆盖率分母：全局 ${global.lf} 行 / ${global.brf} 分支 / ${global.fnf} 函数（${global.files} 个文件）`);
    if (familyAgg) {
      console.log(`  · API 家族分母：${familyAgg.lf} 行 / ${familyAgg.brf} 分支（${familyAgg.files} 个文件，家族实现共 ${family.length} 个）`);
    }
    if (spec) {
      console.log(`  · 旧口径对照（文本表格 all files 行）：行 ${spec.line}% / 分支 ${spec.branch}% / 函数 ${spec.funcs}%`);
    }

    if (process.argv.includes('--report')) {
      const weak = [...files.values()]
        .map((e) => ({ rel: e.rel, line: e.lf ? (e.lh / e.lf) * 100 : 100 }))
        .filter((e) => e.line < 80)
        .sort((a, b) => a.line - b.line)
        .slice(0, 10);
      if (weak.length) {
        console.log('\n  覆盖率偏低的文件（仅供参考，不参与门禁）：');
        for (const w of weak) console.log(`    ${w.rel.padEnd(44)} 行 ${fmt(w.line).padStart(8)}`);
      }
    }

    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ thresholds, familyThresholds: API_THRESHOLDS, global, family: familyAgg, rows, problems, spec }, null, 2));
    }

    if (problems.length) {
      console.error(`\n✖ 覆盖率门禁不通过（${problems.length} 项）：`);
      for (const p of problems) console.error(`  · ${p}`);
      console.error('  阈值是棘轮：若确为有意引入大量未测代码，请在本文件顶部说明理由后调整阈值——不要删断言或缩小报告范围。');
      return 1;
    }
    console.log('\n✓ 覆盖率门禁通过（全局 92/84/86 与 API 家族 85/75 均达标）');
    return 0;
  } finally {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

if (require.main === module) process.exit(main());
module.exports = { DEFAULT_THRESHOLDS, API_THRESHOLDS, CROSS_CHECK_TOLERANCE, familyFiles, readReport };
