/**
 * test-discovery.js — 测试发现契约检查（零依赖）
 *
 * ## 为什么需要它
 * `node --test`（不带路径）的默认发现规则是：**`test/` 目录下的每一个 `.js` 都会被加载**，
 * 再加上仓库里任何 `*.test.js` / `*-test.js` / `*_test.js`。2026-10-08 用一次性探针实测确认：
 * 在 `test/` 下放一个既不叫 `*.test.js`、也没有任何 `test()` 调用的文件，它照样被加载并执行了
 * 顶层副作用（探针写出的标记文件确实出现）。
 *
 * 这个"全目录加载"语义有两个后果，本检查就是为了钉住它们：
 *   1. **移动测试文件到两层目录不会漏跑**（只要还在 `test/` 下）——这是 BE-B2/B3 敢搬文件的前提；
 *   2. 反过来，任何放进 `test/` 的文件都会被当成用例加载，所以**非用例文件必须显式登记**
 *      （见 HELPERS），否则"丢了一个用例文件"和"多了一个没人管的文件"都看不出来。
 *
 * 另外三条真实风险一并覆盖：
 *   · **同名 basename**：迁移到多级目录后，`test/api/x.test.js` 与 `test/ai/x.test.js` 会同名。
 *     任何按 basename 记账的工具（覆盖率报告、清单、CI 分组）都会互相覆盖 —— 这里直接禁止。
 *   · **test/ 之外的 `*test.js`**：会被 `*.test.js` 规则单独发现，脱离本清单的统计范围。
 *   · **空文件**：0 字节或只剩空白，说明用例被误删。
 *
 * ## 出口码
 * `node scripts/checks/backend/test-discovery.js` → 有问题时非零退出；`--json` 打印机器可读清单。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
// 复用 check-guards 的代码骨架剥离器（去注释、清空字符串/正则字面量但保留 require 的模块名）：
// 它已被 test/guards.test.js 双向钉住，比在本文件里再写一个"差不多"的正则可靠。
const { stripForScan } = require('../../check-guards');

/** 测试目录（相对仓库根）：默认发现规则里"整个目录都被加载"的那一个 */
const TEST_DIR = 'test';

/**
 * 非用例文件登记表：这些文件会被 `node --test` 加载，但**故意**不注册用例。
 * 值必须写清"它是什么、为什么不该有用例"。新增此类文件必须在此登记，否则检查判红。
 */
const HELPERS = Object.freeze({
  'test/helpers/helpers-tmpdir.js': '测试夹具：独占 dataDir 的建/删与 Api 构造，零副作用、可重复加载（不注册用例）',
  'test/helpers/helpers-desktop-notes.js': '测试夹具：桌面端笔记场景的共享构造代码',
  'test/helpers/helpers-mobile-notes.js': '测试夹具：手机端笔记场景的共享构造代码',
  'test/helpers/helpers-png.js': '测试夹具：PNG 字节构造与解析辅助',
  'test/helpers/helpers-review-worker.js': '测试夹具：点评 worker 的子进程入口，由用例 spawn，不自己注册用例',
  'test/helpers/helpers-sw-module.js': '测试夹具：Service Worker 模块在 Node 下的加载包装',
});

/** 递归列出目录下所有 .js（跳过 node_modules/.git），返回绝对路径 */
function walkJs(dir) {
  const out = [];
  // 递归助手：逐层下探目录，跳过 node_modules/.git，只收 .js
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 仓库相对路径（统一用 `/`，跨平台一致） */
const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

/**
 * 递归列出 `test/` 下所有 `*.test.js`（仓库相对路径，`/` 分隔，已排序）。
 *
 * 这是"测试文件清单"的**唯一实现**：`test/tmp-isolation-guard.test.js` 的静态检查也用它。
 * 之所以要单独抽出来（BE-D03）：那边原来是 `fs.readdirSync(__dirname)` —— **平铺**。
 * 测试一旦按领域移进子目录，守卫会继续报"通过"但已经什么都不检查。搬文件不能逃过检查。
 *
 * @param {string} root 仓库根（或夹具根）
 * @returns {string[]} 仓库相对路径清单
 */
function listTestFiles(root) {
  return walkJs(path.join(root, TEST_DIR))
    // 只认 *.test.js：夹具（helpers-*.js）不进清单
    .filter((abs) => abs.endsWith('.test.js'))
    // 统一成仓库相对路径（`/` 分隔），跨平台一致
    .map((abs) => toRel(root, abs))
    .sort();
}

/**
 * 静态统计一份源码里**顶层** `test()` 调用数（含 `test.skip(` / `test.only(`）。
 * 有意排除 `t.test(`：那是套件内的子用例，重复计数会让"用例数"失去对照意义。
 *
 * @param {string} src 源码
 * @returns {number} 顶层用例注册数
 */
function countCases(src) {
  const code = stripForScan(src, { keepRequireStrings: true });
  return (code.match(/(?:^|[^\w$.])test\s*(?:\.\s*\w+\s*)?\(/gm) || []).length;
}

/**
 * 扫描 `test/` 下的测试文件清单与用例映射。
 *
 * @param {string} root 仓库根（或夹具根）
 * @returns {{ files: Array<{ rel: string, cases: number, bytes: number }>, totalCases: number, totalFiles: number }}
 */
function scanTests(root) {
  const dir = path.join(root, TEST_DIR);
  const files = [];
  for (const abs of walkJs(dir).sort()) {
    const src = fs.readFileSync(abs, 'utf8');
    files.push({ rel: toRel(root, abs), cases: countCases(src), bytes: Buffer.byteLength(src) });
  }
  return {
    files,
    // 顶层用例数汇总（套件内的子用例已在 countCases 里排除）
    totalCases: files.reduce((s, f) => s + f.cases, 0),
    totalFiles: files.length,
  };
}

/** ④ 的扫描跳过项：这些目录里的 *test.js 不属于后端测试清单（依赖／版本库／测试目录本身／构建与打包产物） */
const STRAY_SKIP_DIRS = Object.freeze(['node_modules', '.git', TEST_DIR, 'app', 'desktop', 'release']);

/** 会被 `node --test` 自动发现、却位于 `test/` 之外的测试文件命名 */
const STRAY_TEST_RE = /(?:\.test|-test|_test)\.js$/;

/**
 * ① 非用例文件必须显式登记：`test/` 下的每一个 .js 都会被 `node --test` 加载，
 * 有 0 个 `test()` 调用又不登记，就是"丢了一个用例文件"或"多了一个没人管的文件"。
 *
 * @param {{ files: Array<{ rel: string, cases: number }> }} scan 扫描结果
 * @param {Record<string, string>} helpers 夹具登记表
 * @returns {string[]} 问题描述（顺序与 scan.files 一致）
 */
function unregisteredProblems(scan, helpers) {
  const problems = [];
  for (const f of scan.files) {
    if (f.cases !== 0) continue;
    if (!Object.prototype.hasOwnProperty.call(helpers, f.rel)) {
      problems.push(`${f.rel} 在 ${TEST_DIR}/ 下会被 node --test 加载，却没有任何 test() 调用，也未登记为夹具（见 HELPERS）`);
    }
  }
  return problems;
}

/**
 * ① 登记表本身也要对账：理由不能为空、登记的文件必须真的存在、且真的没有 `test()` 调用
 * （登记过期／错位与"没登记"同样危险，都要响亮地失败）。
 *
 * @param {{ files: Array<{ rel: string, cases: number }> }} scan 扫描结果
 * @param {Record<string, string>} helpers 夹具登记表
 * @returns {string[]} 问题描述（顺序与登记表一致）
 */
function helperRegistryProblems(scan, helpers) {
  const problems = [];
  for (const [rel, why] of Object.entries(helpers)) {
    if (!why || !String(why).trim()) problems.push(`HELPERS 里 ${rel} 没写理由`);
    // 登记项必须在本次扫描结果里找得到（找不到说明登记过期或路径写错）
    const found = scan.files.find((f) => f.rel === rel);
    if (!found) problems.push(`HELPERS 登记的 ${rel} 不存在（登记过期？）`);
    else if (found.cases !== 0) problems.push(`HELPERS 登记的 ${rel} 实际有 ${found.cases} 个 test() 调用，不该按夹具登记`);
  }
  return problems;
}

/**
 * ② 空文件：0 字节（或只剩空白）是用例被误删的典型形态。
 *
 * @param {{ files: Array<{ rel: string, bytes: number }> }} scan 扫描结果
 * @returns {string[]} 问题描述
 */
function emptyFileProblems(scan) {
  const problems = [];
  for (const f of scan.files) {
    if (f.bytes === 0) problems.push(`${f.rel} 是空文件（0 字节）`);
  }
  return problems;
}

/**
 * ③ 同名 basename：迁移到多级目录后，按 basename 记账的工具会互相覆盖。
 *
 * @param {{ files: Array<{ rel: string }> }} scan 扫描结果
 * @returns {string[]} 问题描述
 */
function duplicateBasenameProblems(scan) {
  const byBase = new Map();
  for (const f of scan.files) {
    const b = path.basename(f.rel);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(f.rel);
  }
  const problems = [];
  for (const [b, list] of byBase) {
    if (list.length > 1) problems.push(`同名 basename「${b}」出现 ${list.length} 次：${list.join('、')}（按 basename 记账会互相覆盖）`);
  }
  return problems;
}

/**
 * ④ `test/` 之外的 `*test.js`：会被 `node --test` 单独发现，脱离本清单的统计与对照。
 *
 * @param {string} root 仓库根（或夹具根）
 * @returns {string[]} 问题描述
 */
function strayTestFileProblems(root) {
  const problems = [];
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    if (STRAY_SKIP_DIRS.includes(dir.name)) continue;
    for (const abs of walkJs(path.join(root, dir.name))) {
      const rel = toRel(root, abs);
      if (STRAY_TEST_RE.test(rel)) {
        problems.push(`${rel} 位于 ${TEST_DIR}/ 之外却匹配测试文件命名，会脱离本清单的发现统计`);
      }
    }
  }
  return problems;
}

/**
 * 检查发现契约，返回问题清单（空数组 = 通过）。
 *
 * 四条判据各自独立成函数（见上面 ①～④）：这样每条判据都能单独读懂与单测，
 * 主函数只负责按固定顺序拼装结果。
 *
 * @param {string} root 仓库根（或夹具根）
 * @param {{ helpers?: Record<string, string>, scan?: object }} [opts={}] 夹具可注入自己的登记表与扫描结果
 * @returns {string[]} 人类可读的问题描述
 */
function findProblems(root, opts = {}) {
  const helpers = opts.helpers || HELPERS;
  const scan = opts.scan || scanTests(root);
  return [
    ...unregisteredProblems(scan, helpers),
    ...helperRegistryProblems(scan, helpers),
    ...emptyFileProblems(scan),
    ...duplicateBasenameProblems(scan),
    ...strayTestFileProblems(root),
  ];
}

/** CLI 主流程：打印映射与问题，有问题返回 1 */
function main(argv = process.argv.slice(2)) {
  const root = path.join(__dirname, '..', '..', '..');
  const scan = scanTests(root);
  const problems = findProblems(root, { scan });
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ...scan, helpers: HELPERS, problems }, null, 2));
    return problems.length ? 1 : 0;
  }
  console.log(`▶ 测试发现契约：${TEST_DIR}/ 下 ${scan.totalFiles} 个 .js，静态用例 ${scan.totalCases} 项，夹具 ${Object.keys(HELPERS).length} 个`);
  console.log(`  · 发现语义：node --test 默认加载 ${TEST_DIR}/ 下**每一个** .js（2026-10-08 探针实测），因此移入两层目录不会漏跑`);
  if (problems.length) {
    console.error(`✖ 发现契约有 ${problems.length} 个问题：`);
    for (const p of problems) console.error(`  · ${p}`);
    return 1;
  }
  console.log('✓ 发现契约通过（无未登记文件、无空文件、无同名 basename、无越界的 *test.js）');
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { TEST_DIR, HELPERS, walkJs, toRel, listTestFiles, countCases, scanTests, findProblems, main };
