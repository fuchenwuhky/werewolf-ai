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
    if (!cur.sawLf || !cur.sawLh) problems.push(`${cur.rel} 的记录缺少 LF/LH 汇总行（报告不完整）`);
    if (cur.lh > cur.lf) problems.push(`${cur.rel} 的 LH(${cur.lh}) > LF(${cur.lf})，计数非法`);
    if (cur.brh > cur.brf) problems.push(`${cur.rel} 的 BRH(${cur.brh}) > BRF(${cur.brf})，计数非法`);
    if (cur.fnh > cur.fnf) problems.push(`${cur.rel} 的 FNH(${cur.fnh}) > FNF(${cur.fnf})，计数非法`);
    // 被截断的报告（写盘中途进程被杀、磁盘满）会缺 end_of_record；不判红就等于把半个报告当完整的用
    if (!closed) problems.push(`${cur.rel} 的记录没有以 end_of_record 结束（报告被截断？）`);
    cur = null;
  };
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('SF:')) {
      finish(false);
      const rel = normalizeSourcePath(line.slice(3));
      if (!rel) {
        problems.push(`SF 路径不可用（绝对路径或含 ..，无法与仓库相对路径对照）：${line.slice(3)}`);
        continue;
      }
      if (files.has(rel)) problems.push(`重复的 SF 记录：${rel}（按 basename 记账会互相覆盖，这里明确判红）`);
      cur = { rel, lf: 0, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0, sawLf: false, sawLh: false };
      files.set(rel, cur);
      continue;
    }
    if (line === 'end_of_record') { finish(true); continue; }
    if (!cur) continue;
    const m = /^(LF|LH|BRF|BRH|FNF|FNH):(\d+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    cur[key] = Number(m[2]);
    if (m[1] === 'LF') cur.sawLf = true;
    if (m[1] === 'LH') cur.sawLh = true;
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
  const familyEntries = all.filter((e) => isApiFamily(e.rel));
  const family = familyEntries.length ? aggregate(familyEntries) : null;

  // "实现未进入报告"：家族里每个实现文件都必须出现在报告中（没测到 ≠ 通过）
  const present = new Set(all.map((e) => e.rel));
  for (const rel of familyFiles) {
    if (!present.has(rel)) problems.push(`API 家族实现未进入覆盖率报告：${rel}（该文件没有任何用例加载到，覆盖率无从谈起）`);
  }

  const rows = [];
  for (const [label, key, value, threshold] of [
    ['全局行覆盖率', 'line', global.line, globalThresholds.line],
    ['全局分支覆盖率', 'branch', global.branch, globalThresholds.branch],
    ['全局函数覆盖率', 'funcs', global.funcs, globalThresholds.funcs],
  ]) {
    rows.push({ scope: 'global', label, key, value, threshold, ok: value + 1e-9 >= threshold });
  }
  if (family) {
    for (const [label, key, value, threshold] of [
      ['API 家族行覆盖率', 'line', family.line, familyThresholds.line],
      ['API 家族分支覆盖率', 'branch', family.branch, familyThresholds.branch],
    ]) {
      rows.push({ scope: 'family', label, key, value, threshold, ok: value + 1e-9 >= threshold });
    }
  } else {
    problems.push('API 家族在报告里一条记录都没有：家族判定前缀或报告范围出了问题');
  }
  for (const r of rows) {
    if (!r.ok) problems.push(`${r.label} ${r.value.toFixed(2)}% 低于阈值 ${r.threshold}%`);
  }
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
  const lines = String(text).split(/\r?\n/).map((l) => l.replace(/^ℹ\s?/, ''));
  const all = lines.find((l) => /^all files\s*\|/.test(l));
  if (!all) return null;
  const nums = [...all.matchAll(/(\d+\.\d+)/g)].map((m) => Number(m[1]));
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
