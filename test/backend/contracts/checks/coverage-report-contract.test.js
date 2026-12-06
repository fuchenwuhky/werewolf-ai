/**
 * coverage-report-contract.test.js — BE-B2 STEP-007：覆盖率报告按路径识别的契约
 *
 * ## 钉住什么（BE-D04）
 * 旧门禁按 **basename** 识别文件，于是：同名文件互相覆盖、"某个实现根本没进报告"看不出来、
 * "API 家族"只能拿门面单文件冒充。本文件用**内联 LCOV 夹具**逐条钉住新口径：
 *   · `SF:` 的 Windows 反斜杠路径必须归一为 `/`，并以**仓库相对路径**为键；
 *   · 同名 basename 在不同目录下必须各自成条（不得互相覆盖）；
 *   · 绝对路径 / 含 `..` 的路径必须判红，而不是猜一个相对路径；
 *   · 缺 `LF/LH` 汇总行、`LH > LF` 这类非法计数、重复 `SF` 都必须判红；
 *   · 家族聚合必须按**原始计数加权**（不是各文件百分比做算术平均）；
 *   · 家族实现没进报告、任一项低于阈值都必须判红；
 *   · 报告缺失／为空／读不动都必须判红（"没测到"不等于"通过"）。
 *
 * 夹具全部是**内联字符串**或**独占临时目录**，不污染仓库、不依赖真实覆盖率跑一次（那要 40s）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isApiFamily, normalizeSourcePath, parseLcov, aggregate, evaluateCoverage, listJsFiles,
} = require('../../../../scripts/checks/backend/coverage-report');
const { familyFiles, readReport } = require('../../../../scripts/coverage-gate');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');
const GLOBAL_T = { line: 92, branch: 84, funcs: 86 };
const FAMILY_T = { line: 85, branch: 75 };

/** 造一条 LCOV 记录 */
const rec = (sf, { lf = 100, lh = 100, brf = 10, brh = 10, fnf = 5, fnh = 5 } = {}) => [
  `SF:${sf}`, `LF:${lf}`, `LH:${lh}`, `BRF:${brf}`, `BRH:${brh}`, `FNF:${fnf}`, `FNH:${fnh}`, 'end_of_record',
].join('\n');

test('STEP-007 路径归一化：Windows 反斜杠→/，绝对路径与 .. 一律拒绝', () => {
  assert.strictEqual(normalizeSourcePath('src\\api\\common\\route-dispatcher.js'), 'src/api/common/route-dispatcher.js');
  assert.strictEqual(normalizeSourcePath('./src/api.js'), 'src/api.js');
  assert.strictEqual(normalizeSourcePath('src/api.js'), 'src/api.js');
  assert.strictEqual(normalizeSourcePath('C:\\repo\\src\\api.js'), null, 'Windows 绝对路径无法与仓库相对路径对照，必须拒绝');
  assert.strictEqual(normalizeSourcePath('/repo/src/api.js'), null, 'POSIX 绝对路径同样拒绝');
  assert.strictEqual(normalizeSourcePath('../outside/src/api.js'), null, '含 .. 的路径拒绝');
  assert.strictEqual(normalizeSourcePath(''), null);
});

test('STEP-007 同名 basename 不覆盖：不同目录下的同名文件各自成条，且只有 api 目录的算家族', () => {
  const { files, problems } = parseLcov([
    rec('src\\api\\usage.js', { lf: 100, lh: 100 }),
    rec('test\\api\\usage.js', { lf: 200, lh: 100 }),
  ].join('\n'));
  assert.deepStrictEqual(problems, [], '合法报告不应报问题');
  assert.strictEqual(files.size, 2, '同名 basename 必须各自成条（旧实现按 basename 会互相覆盖）');
  assert.ok(files.has('src/api/usage.js') && files.has('test/api/usage.js'));
  assert.strictEqual(isApiFamily('src/api/usage.js'), true);
  assert.strictEqual(isApiFamily('test/api/usage.js'), false, 'test/ 下的同名文件不得被算进 API 家族');
  assert.strictEqual(isApiFamily('src/api.js'), true, '门面属于家族');
  // 近邻前缀必须排除：`isApiFamily` 是路径前缀判定，`src/api-old/` 与 `src/apis/` 都不属于家族
  assert.strictEqual(isApiFamily('src/api-old/usage.js'), false);
  assert.strictEqual(isApiFamily('src/apis/usage.js'), false);
});

test('STEP-007 结构非法必须判红：重复 SF、缺汇总行、计数非法、路径不可用', () => {
  const dup = parseLcov([rec('src/api.js'), rec('src/api.js')].join('\n'));
  assert.ok(dup.problems.some((p) => p.includes('重复的 SF')), `重复 SF 必须判红：${JSON.stringify(dup.problems)}`);

  const noSummary = parseLcov(['SF:src/api.js', 'DA:1,1', 'end_of_record'].join('\n'));
  assert.ok(noSummary.problems.some((p) => p.includes('缺少 LF/LH')), `缺汇总行必须判红：${JSON.stringify(noSummary.problems)}`);

  const badCount = parseLcov([rec('src/api.js', { lf: 10, lh: 11 })].join('\n'));
  assert.ok(badCount.problems.some((p) => p.includes('LH(11) > LF(10)')), `计数非法必须判红：${JSON.stringify(badCount.problems)}`);

  const badPath = parseLcov(['SF:C:\\abs\\api.js', 'LF:1', 'LH:1', 'end_of_record'].join('\n'));
  assert.ok(badPath.problems.some((p) => p.includes('SF 路径不可用')), `绝对路径必须判红：${JSON.stringify(badPath.problems)}`);

  const unterminated = parseLcov(['SF:src/api.js', 'LF:1', 'LH:1'].join('\n'));
  assert.ok(unterminated.problems.length > 0, '缺 end_of_record 必须判红');
});

test('STEP-007 家族聚合按原始计数加权，不是各文件百分比的平均', () => {
  // 大文件 90%（1000 行）+ 小文件 0%（10 行）⇒ 加权 89.11%；算术平均会是 45%
  const { files } = parseLcov([
    rec('src/api/big.js', { lf: 1000, lh: 900, brf: 0, brh: 0, fnf: 0, fnh: 0 }),
    rec('src/api/small.js', { lf: 10, lh: 0, brf: 0, brh: 0, fnf: 0, fnh: 0 }),
  ].join('\n'));
  const agg = aggregate([...files.values()]);
  assert.strictEqual(agg.lf, 1010);
  assert.strictEqual(agg.lh, 900);
  assert.ok(Math.abs(agg.line - 89.1089) < 0.01, `加权行覆盖率应约 89.11%，实际 ${agg.line}`);
  assert.ok(agg.line > 80, '若退化成百分比平均会得到 45%，本断言用来拦住那种退化');
});

test('STEP-007 家族实现未进入报告、阈值不达标、空报告都要判红', () => {
  const { files } = parseLcov([
    rec('src/api.js', { lf: 100, lh: 100, brf: 10, brh: 10, fnf: 5, fnh: 5 }),
    rec('src/api/routes/a.js', { lf: 100, lh: 100, brf: 10, brh: 10, fnf: 5, fnh: 5 }),
  ].join('\n'));

  const missing = evaluateCoverage({
    files, familyFiles: ['src/api.js', 'src/api/routes/a.js', 'src/api/routes/ghost.js'],
    globalThresholds: GLOBAL_T, familyThresholds: FAMILY_T,
  });
  assert.ok(missing.problems.some((p) => p.includes('未进入覆盖率报告：src/api/routes/ghost.js')),
    `家族实现没进报告必须判红：${JSON.stringify(missing.problems)}`);

  // 家族里混一个低覆盖实现：行 50% ⇒ 家族行覆盖率被拉低到阈值以下
  const { files: low } = parseLcov([
    rec('src/api.js', { lf: 100, lh: 100, brf: 10, brh: 10, fnf: 5, fnh: 5 }),
    rec('src/api/routes/bad.js', { lf: 100, lh: 10, brf: 10, brh: 10, fnf: 5, fnh: 5 }),
  ].join('\n'));
  const lowRes = evaluateCoverage({
    files: low, familyFiles: ['src/api.js', 'src/api/routes/bad.js'],
    globalThresholds: GLOBAL_T, familyThresholds: FAMILY_T,
  });
  assert.ok(lowRes.problems.some((p) => p.includes('API 家族行覆盖率')), `家族低于阈值必须判红：${JSON.stringify(lowRes.problems)}`);
  assert.strictEqual(lowRes.family.lf, 200, '家族分母应为两文件之和（证明是家族聚合而不是只看门面）');

  const empty = evaluateCoverage({ files: new Map(), familyFiles: [], globalThresholds: GLOBAL_T, familyThresholds: FAMILY_T });
  assert.ok(empty.problems.some((p) => p.includes('一条记录都没有')), `空报告必须判红：${JSON.stringify(empty.problems)}`);
});

test('STEP-007 报告缺失／为空／读不动都必须判红（没测到不等于通过）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-covreport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missing = readReport(path.join(dir, 'nope.info'));
  assert.ok(missing.problem && missing.text === null, `缺失必须报问题：${JSON.stringify(missing)}`);

  const emptyPath = path.join(dir, 'empty.info');
  fs.writeFileSync(emptyPath, '   \n\n');
  const empty = readReport(emptyPath);
  assert.ok(empty.problem && empty.problem.includes('空的'), `空报告必须报问题：${JSON.stringify(empty)}`);

  const okPath = path.join(dir, 'ok.info');
  fs.writeFileSync(okPath, rec('src/api.js'));
  const ok = readReport(okPath);
  assert.strictEqual(ok.problem, null, '非空报告不应报问题');
  assert.ok(ok.text.includes('SF:'));
});

test('STEP-007 真实仓库：家族清单从磁盘现取，包含门面与全部 src/api 实现', () => {
  const list = familyFiles();
  assert.ok(list.includes('src/api.js'), '门面必须在家族里');
  assert.ok(list.length >= 30, `家族实现清单过少（${list.length}）：前缀或扫描范围有问题`);
  for (const rel of list) assert.ok(isApiFamily(rel), `${rel} 不属于 API 家族，家族清单本身就不一致`);
  const onDisk = listJsFiles(ROOT, 'src/api');
  assert.deepStrictEqual(list.slice(1), onDisk, '家族实现清单必须与磁盘现状一致（迁移后自动跟随）');
});
