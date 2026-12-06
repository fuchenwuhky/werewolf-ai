/**
 * structure-contract.test.js — BE-B2 STEP-009：结构门槛检查的正负夹具
 *
 * ## 钉住什么
 * `scripts/checks/backend/structure.js` 的每条判据都要"合法通过、违规必抓"，否则门槛要么形同虚设、
 * 要么把合规代码拦住。覆盖：目录密度（非叶 ≤3／叶 ≤8）、目录 README、文件有效行（生产 ≤500，
 * >300 只提示）、函数有效行 ≤60／复杂度 ≤10／嵌套 ≤3／参数 ≤4、函数注释（含短回调）、依赖环。
 *
 * ## 为什么用合成输入而不是临时目录
 * 这些判据都是**纯函数**（吃文件清单／AST 源码／依赖图），用合成输入更精确、更快，也不会
 * 因为夹具目录结构本身影响判定。只有 `readmeProblems` 需要真实文件系统，用独占临时目录。
 *
 * ## 与 ESLint 的关系
 * 复杂度／嵌套／参数／函数行数复用 ESLint 核心规则，函数注释用内联插件规则——都通过已声明的
 * devDependency `eslint` 的 `Linter` 公共 API 跑，不 require `espree` 等传递依赖（PLN §5.1 第 3 条）。
 */
'use strict';
const test = require('node:test');
const { Linter } = require('eslint');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  LIMITS, effectiveLines, densityProblems, readmeProblems, fileSizeProblems,
  lintFile, resolveRequire, cycleProblems, scan,
} = require('../../../../scripts/checks/backend/structure');
const { loadBaseline, BASELINE_VERSION } = require('../../../../scripts/checks/backend/structure-gate');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');

/** 复用的 Linter 实例：RF-B4 起 effectiveLines 与 fileSizeProblems 都按词法单元计量，需要它 */
const linter = new Linter();
/** 造一条最小文件记录（只有 rel/src/kind 会被判据用到） */
const file = (rel, src = '', kind = 'production') => ({ rel, src, kind, area: 'fixture' });
/**
 * 造"某个目录下 n 个**直接**文件"的清单。
 * `withSubdir=true` 时额外放一个住在子目录里的文件，使该目录成为**非叶节点**（直接文件数仍为 n）
 * —— 这是密度判据的关键：非叶上限 3、叶上限 8，两者必须能分别构造出来。
 */
const dirWith = (dir, n, withSubdir = false) => {
  const files = Array.from({ length: n }, (_, i) => file(`${dir}/f${i}.js`));
  if (withSubdir) files.push(file(`${dir}/sub/nested.js`));
  return files;
};
const problemsOf = (list, rule) => list.filter((p) => p.rule === rule);

test('STEP-009 目录密度：非叶 >3、叶 >8 判红；合规不报', () => {
  const nonLeaf = dirWith('src/api', 4, true); // src/api 有子目录（非叶），且直接文件 4 个
  assert.strictEqual(problemsOf(densityProblems(nonLeaf), 'density').length, 1, '非叶目录 4 个直接文件必须判红');
  assert.deepStrictEqual(problemsOf(densityProblems(dirWith('src/api', 3, true)), 'density'), [], '非叶 3 个直接文件应通过');
  // 反向证明夹具本身有效：去掉子目录后它是叶节点，4 个直接文件就不该判红（上限 8）
  assert.deepStrictEqual(problemsOf(densityProblems(dirWith('src/api', 4)), 'density'), [],
    '叶目录 4 个直接文件在 8 以内，不应判红 —— 否则说明"非叶/叶"没被区分开');

  const leaf = dirWith('src/engine', 9);
  assert.strictEqual(problemsOf(densityProblems(leaf), 'density').length, 1, '叶目录 9 个直接文件必须判红');
  assert.deepStrictEqual(problemsOf(densityProblems(dirWith('src/engine', 8)), 'density'), [], '叶目录 8 个直接文件应通过');
  assert.strictEqual(LIMITS.nonLeafDirectFiles, 3);
  assert.strictEqual(LIMITS.leafDirectFiles, 8);
});

test('STEP-009 目录 README：缺说明判红，补上即通过（用独占临时目录）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-structure-readme-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src', 'ai'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'ai', 'x.js'), '');
  const files = [file('src/ai/x.js')];

  const missing = readmeProblems(root, files);
  assert.deepStrictEqual(missing.map((p) => p.rel).sort(), ['src', 'src/ai'],
    `缺失 README 的目录必须逐个报出：${JSON.stringify(missing)}`);

  fs.writeFileSync(path.join(root, 'src', 'README.md'), '# src\n');
  fs.writeFileSync(path.join(root, 'src', 'ai', 'README.md'), '# ai\n');
  assert.deepStrictEqual(readmeProblems(root, files), [], '补齐 README 后必须通过');
});

test('STEP-009 文件规模：生产 >500 判红、>300 只提示；测试分类不受文件行数限制', () => {
  const long = `${Array.from({ length: 501 }, (_, i) => `const v${i} = ${i};`).join('\n')}\n`;
  const mid = `${Array.from({ length: 301 }, (_, i) => `const v${i} = ${i};`).join('\n')}\n`;

  const bad = fileSizeProblems(linter, [file('src/big.js', long)]);
  assert.strictEqual(problemsOf(bad, 'file-lines').length, 1, '生产文件 >500 有效行必须判红');
  assert.strictEqual(problemsOf(bad, 'file-lines-target').length, 0);

  const warn = fileSizeProblems(linter, [file('src/mid.js', mid)]);
  assert.strictEqual(problemsOf(warn, 'file-lines-target').length, 1, '>300 只应给目标值提示');
  assert.strictEqual(warn[0].advisory, true, '目标值提示必须标 advisory（不阻断）');

  assert.deepStrictEqual(fileSizeProblems(linter, [file('test/huge.test.js', long, 'test')]), [],
    '测试分类不套用生产文件行数上限（PLN §4：测试单列统计）');
});

test('STEP-009 函数注释：三种紧邻形态放行，缺失判红（含短回调）', () => {
  const linter = new Linter();
  const run = (src) => problemsOf(lintFile(linter, 'src/x.js', src).problems, 'ast:local/function-comment').length;

  assert.strictEqual(run('function a() { return 1; }'), 1, '无注释的函数必须判红');
  assert.strictEqual(run('// 说明：返回值\nfunction a() { return 1; }'), 0, '上一行行注释应放行');
  assert.strictEqual(run('/** 说明 */\nfunction a() { return 1; }'), 0, '上一行块注释收尾应放行');
  assert.strictEqual(run('function a() { return 1; } // 行尾说明'), 0, '同一行行尾注释应放行');
  assert.strictEqual(run('const f = () => 1;'), 1, '无注释的短回调也必须判红（GOV §6.4）');
  assert.strictEqual(run('// 目的：把值加一\nconst f = (x) => x + 1;'), 0, '短回调带紧邻单行注释应放行');
  assert.strictEqual(run('const o = { m() { return 1; } };'), 1, '对象方法简写也属于函数，需注释');
});

test('STEP-009 函数规模：有效行 ≤60、复杂度 ≤10、嵌套 ≤3、参数 ≤4', () => {
  const linter = new Linter();
  const run = (src, rule) => problemsOf(lintFile(linter, 'src/x.js', src).problems, `ast:${rule}`).length;

  const longFn = `// 长函数\nfunction f() {\n${Array.from({ length: 62 }, (_, i) => `  const v${i} = ${i};`).join('\n')}\n}\n`;
  assert.strictEqual(run(longFn, 'max-lines-per-function'), 1, '函数有效行 >60 必须判红');

  const complex = `// 复杂函数\nfunction f(x) {\n${Array.from({ length: 11 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n')}\n  return -1;\n}\n`;
  assert.strictEqual(run(complex, 'complexity'), 1, '圈复杂度 >10 必须判红');

  // ESLint 的 max-depth 只数**控制流语句**的嵌套（函数体本身不算），所以 max 3 时
  // 3 层 if 恰好合法、第 4 层才越界 —— 夹具必须造 4 层，否则这条断言是假的。
  const deep = '// 深层嵌套\nfunction f(a, b, c, d) {\n  if (a) {\n    if (b) {\n      if (c) {\n        if (d) {\n          return 1;\n        }\n      }\n    }\n  }\n  return 0;\n}\n';
  assert.strictEqual(run(deep, 'max-depth'), 1, '控制流嵌套 >3 必须判红');
  // 反向证明边界没被写松：3 层应当合法
  const depth3 = '// 三层嵌套（合法）\nfunction f(a, b, c) {\n  if (a) {\n    if (b) {\n      if (c) {\n        return 1;\n      }\n    }\n  }\n  return 0;\n}\n';
  assert.strictEqual(run(depth3, 'max-depth'), 0, '恰好 3 层嵌套应当通过（上限是 ≤3）');

  assert.strictEqual(run('// 参数过多\nfunction f(a, b, c, d, e) { return a; }', 'max-params'), 1, '参数 >4 必须判红');
  assert.strictEqual(run('// 合法\nfunction f(a, b, c, d) { return a + b + c + d; }', 'max-params'), 0, '4 个参数应通过');
});

test('STEP-009 依赖环：A→B→A 判红，无环不报，自环也判红', () => {
  const ring = new Map([
    ['src/a.js', new Set(['src/b.js'])],
    ['src/b.js', new Set(['src/a.js'])],
  ]);
  const found = cycleProblems(ring);
  assert.strictEqual(found.length, 1, `必须抓到一个环：${JSON.stringify(found)}`);
  assert.match(found[0].detail, /src\/a\.js → src\/b\.js/);

  const acyclic = new Map([
    ['src/a.js', new Set(['src/b.js'])],
    ['src/b.js', new Set([])],
  ]);
  assert.deepStrictEqual(cycleProblems(acyclic), [], '无环不得误报');

  const self = new Map([['src/a.js', new Set(['src/a.js'])]]);
  assert.strictEqual(cycleProblems(self).length, 1, '自环必须判红');

  // 指向范围外（不在图里的节点）不算环
  const outward = new Map([['src/a.js', new Set(['src/not-collected.js'])]]);
  assert.deepStrictEqual(cycleProblems(outward), [], '指向未纳入统计的节点不算环');
});

test('STEP-009 有效行计数：跳过空行与注释，保留代码行', () => {
  const src = [
    '// 行注释',
    '',
    'const a = 1;',
    '/* 块注释',
    '   跨行 */',
    'const b = 2; // 行尾注释',
    '   ',
  ].join('\n');
  assert.strictEqual(effectiveLines(linter, 'src/fixture.js', src), 2, `只应数出 2 行代码：${effectiveLines(linter, 'src/fixture.js', src)}`);
});

test('STEP-009 require 解析：与 lint.js 同语义（搬家后仍能判领域）', () => {
  assert.strictEqual(resolveRequire('src/engine/phases/flow.js', '../../ai/llm'), 'src/ai/llm');
  assert.strictEqual(resolveRequire('src/engine/phases/night/deep.js', '../../../ai/llm'), 'src/ai/llm');
  assert.strictEqual(resolveRequire('src/ai/x.js', 'node:fs'), null, '裸模块名不参与依赖图');
  assert.strictEqual(resolveRequire('src/ai/x.js', '../../../outside/y'), null, '越出仓库根不参与依赖图');
});

test('STEP-009 真实仓库：扫描可跑完，分类与统计齐全（不把"有债务"当成通过条件）', () => {
  const { files, problems } = scan(ROOT);
  const kinds = new Set(files.map((f) => f.kind));
  assert.ok(kinds.has('production') && kinds.has('test') && kinds.has('tooling'),
    `统计分类必须齐全（PLN §4 要求测试/生产单列）：${JSON.stringify([...kinds])}`);
  assert.ok(files.length > 100, `治理范围内的文件数过少（${files.length}），扫描范围可能失效`);
  for (const p of problems) {
    assert.ok(typeof p.rule === 'string' && typeof p.rel === 'string' && typeof p.detail === 'string',
      `问题条目字段必须齐全：${JSON.stringify(p)}`);
  }
  // RF-B5：这里**不再**断言 `problems.length > 0`。
  // 旧断言把"仓库里有债务"钉成了通过条件 —— 那等于禁止把债务清零（清零后这条反而会红），
  // 方向是反的。判据是否有效改由下面的受控正负夹具证明（见 ①②）。
});

test('RF-B5 ① 受控正例：夹具里的已知违规必须被抓到（证明判据有效）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-structure-positive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 叶目录塞 9 个文件 → 必须报 density（上限 8）
  fs.mkdirSync(path.join(dir, 'src', 'leaf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'README.md'), '# 夹具\n');
  for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(dir, 'src', 'leaf', `f${i}.js`), 'module.exports = 1;\n');
  const { problems } = scan(dir);
  const density = problems.filter((p) => p.rule === 'density' && p.rel === 'src/leaf');
  assert.strictEqual(density.length, 1, `叶目录 9 个文件必须报 1 条密度违规，实际 ${density.length}`);
  assert.match(density[0].detail, /9 > 8/);
});

test('RF-B5 ② 受控负例：合规夹具不得误报（证明判据不是"见到就报"）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-structure-negative-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 叶目录 2 个文件、非叶 0 个直接文件 → 密度合规；文件也短、注释齐全
  fs.mkdirSync(path.join(dir, 'src', 'leaf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'README.md'), '# 夹具\n');
  fs.writeFileSync(path.join(dir, 'src', 'leaf', 'README.md'), '# 夹具叶\n');
  fs.writeFileSync(path.join(dir, 'src', 'leaf', 'a.js'), '/** 说明 */\nfunction a() { return 1; }\nmodule.exports = { a };\n');
  const { problems } = scan(dir);
  assert.deepStrictEqual(problems, [], `合规夹具不得有任何违规，实际：${JSON.stringify(problems)}`);
});

test('STEP-009 基线格式非法必须抛错（不得当成空基线静默放过）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-structure-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, 'bad.json');

  fs.writeFileSync(p, JSON.stringify({ version: 1, violations: [], counts: [] }));
  assert.throws(() => loadBaseline(p), /版本过旧/, '版本不匹配必须抛错（RF-B4 起报错更精确）');

  fs.writeFileSync(p, JSON.stringify({ version: BASELINE_VERSION, violations: [{ rule: 'x' }], counts: [] }));
  assert.throws(() => loadBaseline(p), /缺字段/, '条目缺字段必须抛错');

  fs.writeFileSync(p, JSON.stringify({ version: BASELINE_VERSION, violations: [], counts: [{ rule: 'x', rel: 'y' }] }));
  assert.throws(() => loadBaseline(p), /计数条目缺字段/, '计数条目缺字段必须抛错');

  fs.writeFileSync(p, JSON.stringify({ version: BASELINE_VERSION, violations: [], counts: [] }));
  assert.deepStrictEqual(loadBaseline(p).violations, [], '合法空基线应通过');
  assert.deepStrictEqual(loadBaseline(path.join(dir, 'nope.json')).violations, [], '基线文件不存在时视为空基线');
});
