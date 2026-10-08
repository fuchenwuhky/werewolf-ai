/**
 * coverage-report.js — 覆盖率报告的**按仓库相对路径**解析与阈值判定（零依赖）
 *
 * ## 为什么不再按 basename 识别文件（BE-D04）
 * 旧门禁用 `/^\s*([\w.-]+\.js)\s*\|/` 从 `--experimental-test-coverage` 的文本表格里抓**文件名**，
 * 于是：`test/api/x.test.js` 与 `test/ai/x.test.js` 这类同名文件会互相覆盖（后一条静默赢），
 * 而"某个实现根本没进报告"完全看不出来。
 *
 * 本模块改为解析 Node 内建的 **LCOV** 报告（`--test-reporter=lcov`）：
 *   · `SF:` 给出的是**仓库相对路径**（Windows 上是 `src\api.js` 这种反斜杠形态，本模块统一归一为 `/`）；
 *   · 每条记录带 `LF/LH`（行）、`BRF/BRH`（分支）、`FNF/FNH`（函数）**原始计数**，
 *     因此可以按真实规模**加权聚合**一个"家族"的覆盖率 —— 这正是"API 家族"需要的口径，
 *     而不是把各文件百分比做算术平均（那会让小文件和大文件等权）。
 *
 * ## 判定口径（与 PLN §5.1 第 5、6 条一致）
 * - 全局行／分支／函数阈值 **92／84／86** 不降低；
 * - **API 家族**（门面 `src/api.js` ＋ 实现模块 `src/api/**`）行 ≥85、分支 ≥75；
 * - 覆盖率**缺失**（报告文件不存在）、**空报告**、**解析失败**、**家族实现未进入报告**
 *   一律非零退出 —— 不允许"没测到"被当成"通过"。
 *
 * ## 不做的事
 * - 不自己跑测试（由 `scripts/coverage-gate.js` 负责编排），本模块只解析与判定，便于用夹具单测。
 * - 不读玩家数据、不写盘、不访问网络。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

/** API 家族门面（仓库相对路径） */
const API_FACADE = 'src/api.js';
/** API 家族实现模块前缀 */
const API_PREFIX = 'src/api/';

/**
 * 判定一个仓库相对路径是否属于 API 家族。
 * 家族 = 门面 `src/api.js` ＋ 实现模块 `src/api/**`（迁移后仍在同一前缀下，所以搬文件不会掉出家族）。
 * 与 `scripts/lint.js` 的 `isApiDomain` 同一语义（含裸 `src/api`，那是 `require('../api')` 的解析结果）。
 *
 * @param {string} rel 仓库相对路径（`/` 分隔）
 * @returns {boolean} 是否属于 API 家族
 */
function isApiFamily(rel) {
  return rel === API_FACADE || rel === 'src/api' || rel.startsWith(API_PREFIX);
}

/**
 * 归一化 LCOV 的 `SF:` 路径。只接受仓库相对路径：
 * Windows 反斜杠统一为 `/`、去掉 `./` 前缀；绝对路径（`C:/…`、`/…`）与含 `..` 的路径返回 null
 * —— 它们无法与仓库相对路径对照，宁可判红也不猜。
 *
 * @param {string} raw `SF:` 后面的原文
 * @returns {string|null} 归一化路径；不可用时为 null
 */
function normalizeSourcePath(raw) {
  const p = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  if (!p) return null;
  if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) return null;
  if (p.split('/').includes('..')) return null;
  return p.replace(/^\.\//, '');
}

/** 覆盖率百分比（分母为 0 时按 Node 的惯例记 100：没有可覆盖项就没有未覆盖项） */
const pct = (hit, found) => (found > 0 ? (hit / found) * 100 : 100);

/**
 * 校验一条已经收尾的记录：缺汇总行、计数非法、报告被截断都要记问题。
 *
 * 从 `parseLcov` 里抽出来（而不是写在收尾闭包里）：这段判定本身有 6 个条件分支，
 * 留在主循环里会把圈复杂度顶过门槛，而它其实是一条独立职责——「一条记录合不合法」。
 *
 * @param {object} rec 已解析出的记录（含 lf/lh/brf/brh/fnf/fnh 与 sawLf/sawLh）
 * @param {boolean} closed 是否由 `end_of_record` 正常收尾；false 表示遇到新 `SF:` 或文件已结束
 * @param {string[]} problems 问题收集数组（就地追加，顺序与既有实现一致）
 * @returns {void}
 */
function checkRecord(rec, closed, problems) {
  if (!rec.sawLf || !rec.sawLh) problems.push(`${rec.rel} 的记录缺少 LF/LH 汇总行（报告不完整）`);
  if (rec.lh > rec.lf) problems.push(`${rec.rel} 的 LH(${rec.lh}) > LF(${rec.lf})，计数非法`);
  if (rec.brh > rec.brf) problems.push(`${rec.rel} 的 BRH(${rec.brh}) > BRF(${rec.brf})，计数非法`);
  if (rec.fnh > rec.fnf) problems.push(`${rec.rel} 的 FNH(${rec.fnh}) > FNF(${rec.fnf})，计数非法`);
  // 被截断的报告（写盘中途进程被杀、磁盘满）会缺 end_of_record；不判红就等于把半个报告当完整的用
  if (!closed) problems.push(`${rec.rel} 的记录没有以 end_of_record 结束（报告被截断？）`);
}

/**
 * 开一条新记录：校验 `SF:` 路径、登记进 files，并返回新记录。
 *
 * @param {string} line 整行原文（形如 `SF:src/api.js`）
 * @param {Map<string, object>} files 已解析记录（仓库相对路径为键）
 * @param {string[]} problems 问题收集数组
 * @returns {object|null} 新记录；路径不可用时为 null（此时已记问题，不登记）
 */
function beginRecord(line, files, problems) {
  const rel = normalizeSourcePath(line.slice(3));
  if (!rel) {
    problems.push(`SF 路径不可用（绝对路径或含 ..，无法与仓库相对路径对照）：${line.slice(3)}`);
    return null;
  }
  if (files.has(rel)) problems.push(`重复的 SF 记录：${rel}（按 basename 记账会互相覆盖，这里明确判红）`);
  const rec = { rel, lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0, sawLf: false, sawLh: false };
  files.set(rel, rec);
  return rec;
}

/**
 * 把一条计数行（LF/LH/BRF/BRH/FNF/FNH）写进当前记录；不是计数行就原样返回。
 *
 * @param {string} line 整行原文
 * @param {object} cur 当前记录
 * @returns {void}
 */
function applyCounter(line, cur) {
  const m = /^(LF|LH|BRF|BRH|FNF|FNH):(\d+)$/.exec(line);
  if (!m) return;
  const key = m[1].toLowerCase();
  cur[key] = Number(m[2]);
  if (m[1] === 'LF') cur.sawLf = true;
  if (m[1] === 'LH') cur.sawLh = true;
}

/**
 * 解析 LCOV 文本。
 *
 * @param {string} text LCOV 内容
 * @returns {{ files: Map<string, object>, problems: string[] }} 按仓库相对路径索引的记录与结构问题
 */
function parseLcov(text) {
  const files = new Map();
  const problems = [];
  let cur = null;
  /**
   * 结束当前记录并做结构校验。
   * @param {boolean} closed 是否由 `end_of_record` 正常收尾；false 表示遇到新 `SF:` 或文件已结束
   */
  const finish = (closed) => {
    if (!cur) return;
    checkRecord(cur, closed, problems);
    cur = null;
  };
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('SF:')) {
      finish(false);
      cur = beginRecord(line, files, problems);
      continue;
    }
    if (line === 'end_of_record') { finish(true); continue; }
    if (cur) applyCounter(line, cur);
  }
  finish(false);
  return { files, problems };
}

/**
 * 加权聚合一组覆盖率记录（按原始计数求和，不是百分比平均）。
 *
 * @param {Iterable<object>} entries 记录集合
 * @returns {{ lf: number, lh: number, brf: number, brh: number, fnf: number, fnh: number, line: number, branch: number, funcs: number, files: number }}
 */
function aggregate(entries) {
  const t = { lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0, files: 0 };
  for (const e of entries) {
    t.lf += e.lf; t.lh += e.lh;
    t.brf += e.brf; t.brh += e.brh;
    t.fnf += e.fnf; t.fnh += e.fnh;
    t.files++;
  }
  return { ...t, line: pct(t.lh, t.lf), branch: pct(t.brh, t.brf), funcs: pct(t.fnh, t.fnf) };
}

/** 递归列出目录下所有 .js（跳过 node_modules/.git），返回仓库相对路径（`/` 分隔，已排序） */
function listJsFiles(root, relDir) {
  const out = [];
  // 递归助手：逐层下探目录，跳过 node_modules/.git，只收 .js
  const walk = (absDir, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(absDir, e.name), rel);
      else if (e.name.endsWith('.js')) out.push(rel);
    }
  };
  walk(path.join(root, relDir), relDir);
  return out.sort();
}

/**
 * 造一行阈值判定结果（`ok` 带 1e-9 容差：恰好达标不得被浮点误差判成不达标）。
 * `scope` 由调用方补齐（全局／家族各一行），保证最终行的字段与顺序与既有实现一致。
 *
 * @param {string} label 人类可读标签（如「全局行覆盖率」）
 * @param {string} key 指标键（line／branch／funcs）
 * @param {number} value 实际百分比
 * @param {number} threshold 阈值百分比
 * @returns {{label: string, key: string, value: number, threshold: number, ok: boolean}} 判定行（不含 scope）
 */
function row(label, key, value, threshold) {
  return { label, key, value, threshold, ok: value + 1e-9 >= threshold };
}

/**
 * 全局三行判定（行／分支／函数）。
 *
 * @param {object} global 全局聚合结果
 * @param {{line: number, branch: number, funcs: number}} thresholds 全局阈值
 * @returns {Array<object>} 判定行（顺序：行、分支、函数）
 */
function globalRows(global, thresholds) {
  return [
    { scope: 'global', ...row('全局行覆盖率', 'line', global.line, thresholds.line) },
    { scope: 'global', ...row('全局分支覆盖率', 'branch', global.branch, thresholds.branch) },
    { scope: 'global', ...row('全局函数覆盖率', 'funcs', global.funcs, thresholds.funcs) },
  ];
}

/**
 * 家族两行判定（行／分支）。
 *
 * @param {object} family 家族聚合结果
 * @param {{line: number, branch: number}} thresholds 家族阈值
 * @returns {Array<object>} 判定行（顺序：行、分支）
 */
function familyRows(family, thresholds) {
  return [
    { scope: 'family', ...row('API 家族行覆盖率', 'line', family.line, thresholds.line) },
    { scope: 'family', ...row('API 家族分支覆盖率', 'branch', family.branch, thresholds.branch) },
  ];
}

/**
 * 「家族实现未进入报告」的问题清单：家族里每个实现文件都必须出现在报告中（没测到 ≠ 通过）。
 *
 * @param {Array<object>} entries 报告里的全部记录
 * @param {string[]} familyFiles 家族实现文件清单
 * @returns {string[]} 问题描述（按 familyFiles 的顺序）
 */
function missingFamilyProblems(entries, familyFiles) {
  // 报告里出现过的路径集合（用于"这个实现到底测到没有"的判定）
  const present = new Set(entries.map((e) => e.rel));
  const problems = [];
  for (const rel of familyFiles) {
    if (!present.has(rel)) problems.push(`API 家族实现未进入覆盖率报告：${rel}（该文件没有任何用例加载到，覆盖率无从谈起）`);
  }
  return problems;
}

/**
 * 把未达阈值的判定行转成问题描述。
 *
 * @param {Array<object>} rows 判定行
 * @returns {string[]} 问题描述（顺序与 rows 一致）
 */
function failedRowProblems(rows) {
  const problems = [];
  for (const r of rows) {
    if (!r.ok) problems.push(`${r.label} ${r.value.toFixed(2)}% 低于阈值 ${r.threshold}%`);
  }
  return problems;
}

/**
 * 判定阈值并汇总问题。
 *
 * @param {object} opts 判定输入
 * @param {Map<string, object>} opts.files 解析出的记录（仓库相对路径为键）
 * @param {string[]} [opts.familyFiles] 家族实现文件清单（用于"实现未进入报告"判定）
 * @param {{line:number,branch:number,funcs:number}} opts.globalThresholds 全局阈值
 * @param {{line:number,branch:number}} opts.familyThresholds 家族阈值
 * @param {string[]} [opts.extraProblems] 上游已发现的问题（如子进程测试失败）
 * @returns {{ global: object, family: object|null, rows: Array<object>, problems: string[] }}
 */
function evaluateCoverage({ files, familyFiles = [], globalThresholds, familyThresholds, extraProblems = [] }) {
  const problems = [...extraProblems];
  const all = [...files.values()];
  const global = aggregate(all);
  // 家族记录：门面 src/api.js 与实现模块 src/api/**（前缀判定，搬文件不会掉出家族）
  const familyEntries = all.filter((e) => isApiFamily(e.rel));
  const family = familyEntries.length ? aggregate(familyEntries) : null;

  // "实现未进入报告"：家族里每个实现文件都必须出现在报告中（没测到 ≠ 通过）
  problems.push(...missingFamilyProblems(all, familyFiles));

  const rows = family
    ? [...globalRows(global, globalThresholds), ...familyRows(family, familyThresholds)]
    : globalRows(global, globalThresholds);
  if (!family) problems.push('API 家族在报告里一条记录都没有：家族判定前缀或报告范围出了问题');
  problems.push(...failedRowProblems(rows));
  return { global, family, rows, problems };
}

/**
 * 从 `--experimental-test-coverage` 的**文本表格**里取 `all files` 行（旧口径，仅用于对照）。
 * 该表格是树形：目录行没有百分号，文件行有；本函数只认 `all files` 汇总行，不做路径还原。
 *
 * @param {string} text 子进程输出（spec reporter + 覆盖率表格）
 * @returns {{ line: number, branch: number, funcs: number }|null} 旧口径汇总；解析不出为 null
 */
function parseSpecAllFiles(text) {
  const lines = String(text).split(/\r?\n/)
    // 去掉 spec reporter 的行首 ℹ 标记，便于按行首匹配
    .map((l) => l.replace(/^ℹ\s?/, ''));
  // 只认 `all files` 汇总行：目录行没有百分号，不做路径还原
  const all = lines.find((l) => /^all files\s*\|/.test(l));
  if (!all) return null;
  const nums = [...all.matchAll(/(\d+\.\d+)/g)]
    // 表格里的百分比按出现顺序是：行、分支、函数
    .map((m) => Number(m[1]));
  if (nums.length < 3) return null;
  return { line: nums[0], branch: nums[1], funcs: nums[2] };
}

module.exports = {
  API_FACADE,
  API_PREFIX,
  isApiFamily,
  normalizeSourcePath,
  pct,
  parseLcov,
  aggregate,
  listJsFiles,
  evaluateCoverage,
  parseSpecAllFiles,
};
