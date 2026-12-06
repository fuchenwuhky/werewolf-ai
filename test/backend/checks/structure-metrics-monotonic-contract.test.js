// RF-B4／AC-B02：结构计量必须用词法单元，基线必须能发现"存量恶化"
//
// ## 本文件钉住的不变量
//   ① 有效行按**词法单元**计量：源码字符串里出现注释起始符不得改变计量
//      （旧实现按行文本判断，`const s = '/*'` 之后的 500 行被算成 1 行 —— ACC R1-03 反例 2）；
//   ② 纯注释文件、空文件的有效行为 0；
//   ③ 多行 token（模板字符串）按起止行计入；
//   ④ `measureOf` 能从各类详情里抽出可比较的度量值，对无度量的规则（环／跨层）返回 null；
//   ⑤ **存量恶化必须判红**：同一处问题的指纹不变（数字被归一化）而度量值变大时，
//      门禁必须报"基线外新增"（ACC R1-03 反例 3：501 行涨到 5000 行不能算没事）；
//   ⑥ 版本过旧的基线不得被当成有效基线静默放绿。
//
// ## 为什么需要这条用例
// 旧指纹把数字归一化（`有效行 501 > 500` 与 `有效行 5000 > 500` 指纹相同），只比指纹的门禁
// 于是对"同一处代码变得更差"完全无感。本条用**受控夹具根**跑真实门禁命令，证明现在能抓住。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Linter } = require('eslint');

const st = require('../../../scripts/checks/backend/structure');
const ROOT = path.join(__dirname, '..', '..', '..');
const GATE = path.join(ROOT, 'scripts', 'checks', 'backend', 'structure-gate.js');

/** 造一个独占夹具根 */
function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-rfb4-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'README.md'), '# 夹具\n');
  fs.writeFileSync(path.join(root, 'server.js'), '// 夹具入口\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 生成 N 行"真实代码"（顶层常量，不含函数，避免注释规则干扰判定） */
function codeLines(n) {
  return Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
}

/** 跑真实门禁命令；返回 { status, out } */
function runGate(root, baseline, extra = []) {
  const res = spawnSync(process.execPath, [GATE, '--root', root, '--baseline', baseline, ...extra], { encoding: 'utf8' });
  return { status: res.status, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

test('① 有效行按词法单元计量：字符串里的注释起始符不得改变计量', () => {
  const linter = new Linter();
  const src = `const s = '/*';\n${codeLines(501)}`;
  const n = st.effectiveLines(linter, 'src/fixture.js', src);
  assert.strictEqual(n, 502, `502 行真实代码必须算成 502，实际 ${n}（旧文本启发式会算成 1）`);
});

test('② 纯注释与空文件的有效行为 0', () => {
  const linter = new Linter();
  assert.strictEqual(st.effectiveLines(linter, 'src/a.js', Array.from({ length: 40 }, (_, i) => `// c${i}`).join('\n')), 0);
  assert.strictEqual(st.effectiveLines(linter, 'src/a.js', ''), 0);
  assert.strictEqual(st.effectiveLines(linter, 'src/a.js', '\n\n\n'), 0);
});

test('③ 多行 token 按起止行计入（模板字符串）', () => {
  const linter = new Linter();
  assert.strictEqual(st.effectiveLines(linter, 'src/a.js', 'const t = `a\nb\nc`;\n'), 3);
});

test('④ measureOf 抽出度量值；无度量的规则返回 null', () => {
  assert.strictEqual(st.measureOf({ detail: '有效行 501 > 500' }), 501);
  assert.strictEqual(st.measureOf({ detail: '有效行 5000 > 500' }), 5000);
  assert.strictEqual(st.measureOf({ detail: '叶目录直接代码文件 32 > 8' }), 32);
  assert.strictEqual(st.measureOf({ detail: "Function 'x' has a complexity of 28. Maximum allowed is 10." }), 28);
  assert.strictEqual(st.measureOf({ detail: "Async function 'x' has too many lines (72). Maximum allowed is 60." }), 72);
  assert.strictEqual(st.measureOf({ detail: 'Blocks are nested too deeply (5). Maximum allowed is 3.' }), 5);
  assert.strictEqual(st.measureOf({ detail: '依赖环：a → b' }), null);
  assert.strictEqual(st.measureOf({ detail: '引擎不得依赖 AI 层：a → b' }), null);
});

test('⑤ 存量恶化必须判红：同一文件有效行 501 → 5000，指纹不变也要报', (t) => {
  const root = fixtureRoot(t);
  const baseline = path.join(root, 'baseline.json');
  const target = path.join(root, 'src', 'big.js');

  fs.writeFileSync(target, codeLines(501));
  const seed = runGate(root, baseline, ['--update-baseline']);
  assert.strictEqual(seed.status, 0, `登记基线应成功：${seed.out.slice(-300)}`);
  const saved = JSON.parse(fs.readFileSync(baseline, 'utf8'));
  const entry = saved.violations.find((v) => v.rule === 'file-lines' && v.rel === 'src/big.js');
  assert.ok(entry, '基线里应有 src/big.js 的 file-lines 条目');
  assert.strictEqual(entry.value, 501, '基线必须记下度量值，否则无法判断恶化');

  fs.writeFileSync(target, codeLines(5000));
  const grown = runGate(root, baseline);
  assert.notStrictEqual(grown.status, 0, '存量恶化必须判红，不能因为指纹相同就放过');
  assert.match(grown.out, /存量不得恶化/, `应给出"存量不得恶化"的说明：${grown.out.slice(-400)}`);

  fs.writeFileSync(target, codeLines(400));
  const shrunk = runGate(root, baseline);
  assert.strictEqual(shrunk.status, 0, `收缩必须通过：${shrunk.out.slice(-400)}`);
});

test('⑥ 版本过旧的基线不得静默当有效', (t) => {
  const root = fixtureRoot(t);
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(path.join(root, 'src', 'big.js'), codeLines(501));
  fs.writeFileSync(baseline, JSON.stringify({ version: 2, violations: [], counts: [] }, null, 2));
  const res = runGate(root, baseline);
  assert.notStrictEqual(res.status, 0, '旧版本基线不得放绿');
  assert.match(res.out, /版本过旧/, '应明确告知基线版本过旧');
});
