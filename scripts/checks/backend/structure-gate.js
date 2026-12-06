#!/usr/bin/env node
/**
 * structure-gate.js — 结构门槛门禁（含历史债务基线）
 *
 * 判定逻辑在 `structure.js`（纯检查，可被契约用例直接调用）；本文件只负责编排：
 * 跑扫描 → 与基线比对 → 打印「基线内历史债务」与「基线外新增违规」→ 出口码。
 *
 * ## 基线不是合规
 * 存量超标登记在 `scripts/checks/baseline/structure-baseline.json`（键 = 规则 + 路径 + 归一化详情，
 * 行号漂移不影响匹配），与 `scripts/guards-baseline.json` 同一套路。基线项照旧打印出来，
 * 是「看得见的债务」；**范围内的存量超标仍需用户批准的限期 DEC**（PLN §4），不能拿基线当自免。
 * 只有**基线之外的新增违规**才让门禁红。
 *
 * ## 用法
 *   node scripts/checks/backend/structure-gate.js                 # 判定（基线外新增即红）
 *   node scripts/checks/backend/structure-gate.js --list          # 只打印统计与全部违规
 *   node scripts/checks/backend/structure-gate.js --json          # 机器可读
 *   node scripts/checks/backend/structure-gate.js --update-baseline
 *   node scripts/checks/backend/structure-gate.js --root <dir> --baseline <file>   # 夹具
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { LIMITS, OUT_OF_SCOPE, scan, fingerprint, measureOf } = require('./structure');

const DEFAULT_ROOT = path.join(__dirname, '..', '..', '..');
const BASELINE_VERSION = 3;
/**
 * 高基数规则：按「规则 + 路径」记**数量棘轮**，不逐条记指纹。
 * 函数注释这类规则在当前存量上有 1300+ 处，逐条记指纹会把基线文件灌成几 MB；
 * 数量棘轮仍然满足"新代码不得新增债务"（同一文件里的条数不许变多），且基线可读。
 * 其余规则（复杂度／嵌套／参数／文件行数／目录密度／依赖环）详情稳定，逐条记指纹更精确
 * ——它能抓到"同一个函数变得更糟"，而数量棘轮抓不到。
 */
const COUNT_MODE_RULES = Object.freeze(['ast:local/function-comment']);

/** 数量棘轮的键 */
const countKey = (p) => `${p.rule}\u0000${p.rel}`;

/** 解析 `--name value` 形式的参数 */
function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
}

/** 空基线：基线文件不存在时使用，形状与 `--update-baseline` 写出的完全一致 */
function emptyBaseline() {
  return { version: BASELINE_VERSION, violations: [], counts: [] };
}

/**
 * 校验基线整体形状：版本不符、或两段不是数组，一律抛错（绝不当成空基线静默放过）。
 *
 * @param {object} data 解析出的基线对象
 * @param {string} file 基线文件路径（写进报错信息）
 * @returns {void}
 */
function assertBaselineShape(data, file) {
  const bad = !data || data.version !== BASELINE_VERSION
    || !Array.isArray(data.violations) || !Array.isArray(data.counts);
  if (bad) {
    throw new Error(`结构基线格式非法（需要 { version: ${BASELINE_VERSION}, violations: [], counts: [] }）：${file}`);
  }
}

/**
 * 校验一条 violations 条目：rule/rel/fingerprint 三个字段都必须是字符串。
 *
 * @param {object} v 基线条目
 * @returns {void}
 */
function assertViolationEntry(v) {
  const bad = !v || typeof v.rule !== 'string' || typeof v.rel !== 'string' || typeof v.fingerprint !== 'string';
  if (bad) throw new Error(`结构基线条目缺字段（需要 rule/rel/fingerprint）：${JSON.stringify(v)}`);
}

/**
 * 校验一条 counts 条目：rule/rel 是字符串、count 是整数。
 *
 * @param {object} c 计数条目
 * @returns {void}
 */
function assertCountEntry(c) {
  const bad = !c || typeof c.rule !== 'string' || typeof c.rel !== 'string' || !Number.isInteger(c.count);
  if (bad) throw new Error(`结构基线计数条目缺字段（需要 rule/rel/count）：${JSON.stringify(c)}`);
}

/**
 * 读基线。
 *
 * 三种情况必须区分：
 *   · **格式非法**（缺字段／JSON 坏）→ 抛错，绝不当成空基线静默放过；
 *   · **版本过旧**（本文件升级过格式，例如新增 `value` 度量字段）→ 默认**抛错**：
 *     旧基线无法支撑"存量是否恶化"的判定，继续拿它比对只会给出不可信结论；
 *     只有 `--update-baseline` 迁移时才允许 `allowStale`，此时明确告知并按空基线处理。
 *   · 正常 → 返回。
 *
 * @param {string} file 基线文件路径
 * @param {{ allowStale?: boolean }} [opts] `allowStale` 仅供 `--update-baseline` 迁移使用
 * @returns {object} 已校验的基线（或空基线）
 */
function loadBaseline(file, opts = {}) {
  if (!fs.existsSync(file)) return emptyBaseline();
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data && typeof data.version === 'number' && data.version !== BASELINE_VERSION) {
    if (!opts.allowStale) {
      throw new Error(`结构基线版本过旧（文件 v${data.version}，当前需要 v${BASELINE_VERSION}）：${file}`
        + ' —— 旧基线缺少度量字段，无法判定"存量是否恶化"。'
        + '请用 node scripts/checks/backend/structure-gate.js --update-baseline 重新登记。');
    }
    console.error(`⚠ 结构基线版本过旧（文件 v${data.version}，当前需要 v${BASELINE_VERSION}）：${file}`);
    console.error('  迁移模式：按空基线重新登记（不会静默放绿）。');
    return emptyBaseline();
  }
  assertBaselineShape(data, file);
  for (const v of data.violations) assertViolationEntry(v);
  for (const c of data.counts) assertCountEntry(c);
  return data;
}

/** 基线文件内容（排序写入，一眼能看懂） */
function baselineContent(problems) {
  // 只登记阻断项：advisory（目标值提示）不进基线，否则"提示"会变成"债务"
  const blocking = problems.filter((p) => !p.advisory);
  // 高基数规则走数量棘轮，其余规则逐条记指纹
  const counted = blocking.filter((p) => COUNT_MODE_RULES.includes(p.rule));
  const rows = blocking
    // 指纹型条目：规则 + 路径 + 归一化详情（行号漂移不影响匹配）
    .filter((p) => !COUNT_MODE_RULES.includes(p.rule))
    // 落盘形状与基线现有条目一致
    .map((p) => ({ rule: p.rule, rel: p.rel, detail: p.detail, fingerprint: fingerprint(p), value: measureOf(p) }))
    // 排序写入，diff 可读
    .sort((a, b) => a.rule.localeCompare(b.rule) || a.rel.localeCompare(b.rel));
  const tally = new Map();
  for (const p of counted) tally.set(countKey(p), (tally.get(countKey(p)) || 0) + 1);
  const counts = [...tally.entries()]
    // 计数条目：拆回「规则 + 路径」两个字段
    .map(([key, count]) => { const [rule, rel] = key.split('\u0000'); return { rule, rel, count }; })
    // 同样排序写入
    .sort((a, b) => a.rule.localeCompare(b.rule) || a.rel.localeCompare(b.rel));
  return JSON.stringify({
    version: BASELINE_VERSION,
    note: '结构门槛历史债务基线（PLN §4／GOV §9.2）。登记**存量**超标，使新代码不得新增债务；'
      + '键 = 规则 + 路径 + 归一化详情（行号漂移不影响匹配）。'
      + `高基数规则 ${COUNT_MODE_RULES.join('、')} 按「规则 + 路径」记数量棘轮（counts 段），其余逐条记指纹（violations 段）。`
      + '基线**不等于合规**：范围内仍未治理的存量超标需要用户批准的限期 DEC，不能拿基线当自免。'
      + '收拾干净后用 node scripts/checks/backend/structure-gate.js --update-baseline 收缩本文件。',
    limits: LIMITS,
    countRules: COUNT_MODE_RULES,
    generator: 'node scripts/checks/backend/structure-gate.js --update-baseline',
    violations: rows,
    counts,
  }, null, 2) + '\n';
}

/** 按统计分类汇总文件数 */
function countByKind(files) {
  const out = {};
  for (const f of files) out[f.kind] = (out[f.kind] || 0) + 1;
  return out;
}

/**
 * 把数量棘轮规则的实际违规按「规则 + 路径」分组。
 *
 * @param {Array<object>} blocking 全部阻断型问题
 * @returns {Map<string, Array<object>>} 键 = 规则 + 路径，值 = 该键下的问题（保持原顺序）
 */
function groupCountedProblems(blocking) {
  const actualCounts = new Map();
  for (const p of blocking) {
    if (!COUNT_MODE_RULES.includes(p.rule)) continue;
    const key = countKey(p);
    if (!actualCounts.has(key)) actualCounts.set(key, []);
    actualCounts.get(key).push(p);
  }
  return actualCounts;
}

/**
 * 某条计数基线当前命中的实际条数（用于判断基线是否已收缩）。
 *
 * @param {Map<string, Array<object>>} actualCounts 按「规则 + 路径」分组的实际违规
 * @param {{rule: string, rel: string}} entry 基线计数条目
 * @returns {number} 实际条数
 */
function countOf(actualCounts, entry) {
  return (actualCounts.get(countKey(entry)) || []).length;
}

/** 数量棘轮规则不逐条比指纹，统一走数量比对 */
function isCountModeRule(rule) {
  return COUNT_MODE_RULES.includes(rule);
}

/** 指纹命中但度量值比基线登记时更大 = 存量恶化 */
function isWorseThanBaseline(problem, baseValue) {
  const nowValue = measureOf(problem);
  return baseValue !== null && nowValue !== null && nowValue > baseValue;
}

/**
 * 与基线比对，把问题分成「基线内历史」与「基线外新增」。
 *
 * 抽成独立函数（而不是摊在主流程里）：这段既有指纹比对、又有数量棘轮，
 * 是整个门禁唯一需要"仔细看"的地方，单独放一处才读得清。
 *
 * @param {Array<object>} problems 扫描出的全部问题
 * @param {object} baseline 已校验的基线
 * @returns {{blocking: Array<object>, advisory: Array<object>, actualCounts: Map<string, Array<object>>, fresh: Array<object>, historical: Array<object>, overflowCounts: Map<string, number>, obsolete: Array<object>, shrunkCounts: Array<object>}} 比对结果
 */
function classifyProblems(problems, baseline) {
  // advisory（目标值提示）不参与门禁，也不进基线
  const advisory = problems.filter((p) => p.advisory);
  // 阻断型问题：除目标值提示以外的全部
  const blocking = problems.filter((p) => !p.advisory);
  // 基线里的指纹 → 登记时的度量值：命中指纹只能说明"同一处问题"，还要比数值才知道有没有变差
  const known = new Map(baseline.violations.map((v) => [v.fingerprint, typeof v.value === 'number' ? v.value : null]));
  // 基线里的数量棘轮上限：键与 countKey() 同一口径
  const knownCounts = new Map(baseline.counts.map((c) => [countKey(c), c.count]));
  // 数量棘轮：同一「规则 + 路径」的实际条数超过基线即算新增（超出部分逐条列出）
  const actualCounts = groupCountedProblems(blocking);
  const fresh = [];
  const historical = [];
  for (const p of blocking) {
    if (isCountModeRule(p.rule)) continue;
    const fp = fingerprint(p);
    if (!known.has(fp)) { fresh.push(p); continue; }
    // 指纹命中，但度量值比基线登记时**更大**＝存量恶化。指纹会归一化数字，只比指纹会漏掉这种变差。
    const baseValue = known.get(fp);
    if (isWorseThanBaseline(p, baseValue)) {
      fresh.push({ ...p, detail: `${p.detail}（基线登记时为 ${baseValue}，现为 ${measureOf(p)}：存量不得恶化）` });
      continue;
    }
    historical.push(p);
  }
  const overflowCounts = new Map();
  for (const [key, list] of actualCounts) {
    const allowed = knownCounts.get(key) || 0;
    historical.push(...list.slice(0, allowed));
    for (const p of list.slice(allowed)) fresh.push({ ...p, detail: `${p.detail}（该文件此类基线 ${allowed} 处，实际 ${list.length} 处）` });
    if (list.length > allowed) overflowCounts.set(key, list.length - allowed);
  }
  // 基线收缩判定：本次实际出现过的指纹 / 条数，与基线逐条对账
  const present = new Set(blocking
    // 数量棘轮规则不走指纹，先排除
    .filter((p) => !COUNT_MODE_RULES.includes(p.rule))
    .map(fingerprint));
  // 指纹已不再命中：条目可以删了
  const obsolete = baseline.violations.filter((v) => !present.has(v.fingerprint));
  // 计数已低于基线：棘轮可以收紧
  const shrunkCounts = baseline.counts.filter((c) => countOf(actualCounts, c) < c.count);
  return { blocking, advisory, actualCounts, fresh, historical, overflowCounts, obsolete, shrunkCounts };
}

/**
 * 打印 `--json` 结果（字段名与语义保持不变）。
 *
 * @param {string} root 扫描根
 * @param {{files: Array<object>, problems: Array<object>}} result 扫描结果
 * @param {object} report 比对结果
 * @returns {void}
 */
function printJsonReport(root, result, report) {
  console.log(JSON.stringify({
    root, limits: LIMITS, byKind: countByKind(result.files), files: result.files.length,
    problems: result.problems.length, historical: report.historical.length, fresh: report.fresh.length, advisory: report.advisory.length,
    freshItems: report.fresh, historicalItems: report.historical, advisoryItems: report.advisory, obsolete: report.obsolete.length,
  }, null, 2));
}

/**
 * 打印一节统计：扫描根、文件分类计数、范围外目录归属、违规总数。
 *
 * @param {string} root 扫描根
 * @param {{files: Array<object>, problems: Array<object>}} result 扫描结果
 * @param {object} report 比对结果
 * @returns {void}
 */
function printSummary(root, result, report) {
  console.log(`▶ 结构门槛检查：root=${root}`);
  const kinds = Object.entries(countByKind(result.files))
    // 拼成「production 120，test 300」这种一行摘要
    .map(([k, v]) => `${k} ${v}`)
    .join('，');
  console.log(`  · 文件：共 ${result.files.length} 个（${kinds}）`);
  const scope = OUT_OF_SCOPE
    // 拼成「web（前端范围…）；scripts（…）」这种一行摘要
    .map(([d, why]) => `${d}（${why}）`)
    .join('；');
  console.log(`  · 不在本检查范围（逐条归属）：${scope}`);
  console.log(`  · 违规：共 ${result.problems.length} 处（基线内历史 ${report.historical.length}、基线外新增 ${report.fresh.length}、目标值提示 ${report.advisory.length}）`);
}

/**
 * 打印基线内历史债务（`--list` 全看，否则最多 20 条）。
 *
 * @param {Array<object>} historical 历史债务条目
 * @param {boolean} list 是否 `--list`
 * @returns {void}
 */
function printHistorical(historical, list) {
  if (!historical.length) return;
  console.log('  ℹ 基线内历史债务（不阻断，但仍是待治理的债，最终需限期 DEC）：');
  const shown = list ? historical : historical.slice(0, 20);
  for (const p of shown) console.log(`      · [${p.rule}] ${p.rel} — ${p.detail}`);
  if (shown.length < historical.length) console.log(`      …（另有 ${historical.length - shown.length} 处，用 --list 全看）`);
}

/**
 * 打印目标值提示（未超硬上限，仅提示；只在 `--list` 时展开）。
 *
 * @param {Array<object>} advisory 提示条目
 * @param {boolean} list 是否 `--list`
 * @returns {void}
 */
function printAdvisory(advisory, list) {
  if (!advisory.length || !list) return;
  console.log('  ℹ 目标值提示（未超硬上限，仅提示）：');
  for (const p of advisory) console.log(`      · [${p.rule}] ${p.rel} — ${p.detail}`);
}

/**
 * 打印基线外新增违规（写 stderr，并附上"不要直接改基线"的处置指引）。
 *
 * @param {Array<object>} fresh 新增条目
 * @returns {void}
 */
function printFresh(fresh) {
  for (const p of fresh) {
    console.error(`  ✖ [${p.rule}] ${p.rel} — ${p.detail}`);
    console.error('      → 新代码不得新增结构债务；确需例外请先走 DEC／CHG，不要直接改基线');
  }
}

/**
 * 打印基线里已不再命中的条目（修好了／文件改了），提示可以收缩基线。
 *
 * @param {Array<object>} obsolete 不再命中的指纹条目
 * @param {Array<object>} shrunkCounts 已收缩的计数条目
 * @param {Map<string, Array<object>>} actualCounts 按「规则 + 路径」分组的实际违规
 * @returns {void}
 */
function printObsolete(obsolete, shrunkCounts, actualCounts) {
  if (!obsolete.length && !shrunkCounts.length) return;
  console.log(`  ℹ 基线里 ${obsolete.length} 条指纹 + ${shrunkCounts.length} 条计数已不再命中（修好了/文件改了）——可跑 --update-baseline 收缩：`);
  for (const o of obsolete.slice(0, 20)) console.log(`      · [${o.rule}] ${o.rel} — ${o.detail}`);
  for (const c of shrunkCounts.slice(0, 20)) console.log(`      · [${c.rule}] ${c.rel} — 基线 ${c.count} 处，现为 ${countOf(actualCounts, c)} 处`);
}

/**
 * 打印人类可读报告（统计 → 历史债务/目标值提示 → 新增违规 → 过期基线）。
 *
 * @param {string} root 扫描根
 * @param {{files: Array<object>, problems: Array<object>}} result 扫描结果
 * @param {object} report 比对结果
 * @param {boolean} list 是否 `--list`
 * @returns {void}
 */
function printTextReport(root, result, report, list) {
  printSummary(root, result, report);
  // 历史债务与提示只在 `--list` 或确有新增违规时展开（与既有输出语义一致）
  if (list || report.fresh.length) {
    printHistorical(report.historical, list);
    printAdvisory(report.advisory, list);
  }
  printFresh(report.fresh);
  printObsolete(report.obsolete, report.shrunkCounts, report.actualCounts);
}

/**
 * 重写基线文件（`--update-baseline`）。
 *
 * @param {string} baselinePath 基线文件路径
 * @param {Array<object>} problems 全部问题（由 baselineContent 自行剔除 advisory）
 * @returns {number} 退出码（恒为 0）
 */
function updateBaselineFile(baselinePath, problems) {
  // 只登记阻断项：目标值提示不进基线
  const blocking = problems.filter((p) => !p.advisory);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, baselineContent(problems), 'utf8');
  console.log(`\n✓ 已重写结构基线：${baselinePath}（登记 ${blocking.length} 处存量超标，其中高基数规则按文件计数量棘轮）`);
  return 0;
}

/** 主流程；返回进程退出码 */
function main(argv = process.argv.slice(2)) {
  const root = argValue(argv, '--root') ? path.resolve(argValue(argv, '--root')) : DEFAULT_ROOT;
  const baselinePath = argValue(argv, '--baseline')
    ? path.resolve(argValue(argv, '--baseline'))
    : path.join(root, 'scripts', 'checks', 'baseline', 'structure-baseline.json');
  const json = argv.includes('--json');
  const list = argv.includes('--list');
  const updateBaseline = argv.includes('--update-baseline');

  const result = scan(root);
  // 迁移模式（--update-baseline）允许旧版本基线：它本来就要被重写，不该因此卡住
  const report = classifyProblems(result.problems, loadBaseline(baselinePath, { allowStale: updateBaseline }));
  if (json) printJsonReport(root, result, report);
  else printTextReport(root, result, report, list);

  if (updateBaseline) return updateBaselineFile(baselinePath, result.problems);
  if (report.fresh.length) {
    if (!json) console.error(`\n✖ 结构门禁不通过：基线外新增 ${report.fresh.length} 处`);
    return 1;
  }
  if (!json) console.log('\n✓ 结构门禁通过（基线外无新增；基线内历史债务见上）');
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = {
  BASELINE_VERSION, DEFAULT_ROOT, loadBaseline, baselineContent, countByKind, main };
