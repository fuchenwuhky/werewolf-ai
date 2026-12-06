// RF-B3／AC-B02：依赖图必须用同一身份建边，环与跨层可达要用**真实扫描**证明
//
// ## 本文件钉住的不变量
//   ① 真实扫描能报出依赖环：省略扩展名的环（`a.js → './b'`、`b.js → './a'`）；
//   ② 目录入口环（`a.js → './sub'`、`sub/index.js → '../a'`）同样能报；
//   ③ 无环的合法树必须报 0 个环（合法对照，防止修成"见到就报"）；
//   ④ 跨层**可达**（不是只看直接引用）：引擎经根级中转模块到达 AI 层必须被抓，并给出完整链路；
//   ⑤ 指向不存在模块的相对引用必须报"缺依赖"，不能被"图里没有就跳过"掩盖；
//   ⑥ 治理范围外的引用（如 `web/**`）不得误报为缺依赖。
//
// ## 为什么需要这条用例（真实缺陷）
// 旧实现建图时键是文件清单里的 `src/a.js`，而边来自 `resolveRequire` 的不带扩展名产物 `src/b`；
// `cycleProblems` 里的 `if (!graph.has(next)) continue` 于是把**每一条边**都跳过 ——
// 环检测恒返回空，"无环"是空结论（ACC R1-03 反例 1）。同一缺陷让"引擎经根级中转依赖 AI"
// （R1-05）也逃过了直接引用守卫。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const st = require('../../../scripts/checks/backend/structure');

/** 造一个独占夹具根（含 src/README.md，避免 README 规则噪音干扰判定） */
function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-rfb3-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'README.md'), '# 夹具\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 在夹具根里写一个文件（自动建父目录） */
function write(root, rel, body) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

/** 跑真实扫描；返回环／跨层可达／缺依赖 */
function scanFixture(root) {
  const r = st.scan(root);
  return { cycles: r.cycles, layers: r.layers, missing: r.missing };
}

test('① 真实扫描能报出省略扩展名的环（ACC R1-03 反例 1）', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/a.js', "const b = require('./b');\nmodule.exports = { b };\n");
  write(root, 'src/b.js', "const a = require('./a');\nmodule.exports = { a };\n");
  const { cycles } = scanFixture(root);
  assert.strictEqual(cycles.length, 1, `必须报出 1 个环，实际 ${cycles.length}（旧实现恒报 0）`);
  assert.match(cycles[0].detail, /依赖环/);
});

test('② 目录入口（index.js）形成的环同样能报', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/a.js', "const s = require('./sub');\nmodule.exports = { s };\n");
  write(root, 'src/sub/index.js', "const a = require('../a');\nmodule.exports = { a };\n");
  const { cycles } = scanFixture(root);
  assert.strictEqual(cycles.length, 1, `目录入口环必须被报出，实际 ${cycles.length}`);
});

test('③ 合法对照：无环的树必须报 0 个环', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/a.js', "const b = require('./b');\nmodule.exports = { b };\n");
  write(root, 'src/b.js', 'module.exports = { ok: true };\n');
  const { cycles } = scanFixture(root);
  assert.strictEqual(cycles.length, 0, '无环不得误报');
});

test('④ 跨层**可达**必须被抓并给出完整链路（R1-05 的形状：引擎经根级中转到 AI）', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/engine/flow.js', "const h = require('../relay');\nmodule.exports = { h };\n");
  write(root, 'src/relay.js', "const j = require('./ai/journal');\nmodule.exports = { j };\n");
  write(root, 'src/ai/journal.js', 'module.exports = { digest: () => 1 };\n');
  const { layers } = scanFixture(root);
  assert.strictEqual(layers.length, 1, `必须报出 1 条跨层可达，实际 ${layers.length}`);
  assert.match(layers[0].detail, /src\/engine\/flow\.js → src\/relay\.js → src\/ai\/journal\.js/,
    `必须给出完整链路，实际：${layers[0].detail}`);
  assert.strictEqual(layers[0].rel, 'src/engine/flow.js');
});

test('④b 合法对照：引擎只依赖平台、AI 只依赖平台时不得误报', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/engine/flow.js', "const p = require('../platform/util');\nmodule.exports = { p };\n");
  write(root, 'src/platform/util.js', 'module.exports = { ok: 1 };\n');
  write(root, 'src/ai/agent.js', "const p = require('../platform/util');\nmodule.exports = { p };\n");
  const { layers } = scanFixture(root);
  assert.strictEqual(layers.length, 0, `合规方向不得误报，实际：${JSON.stringify(layers.map((l) => l.detail))}`);
});

test('⑤ 指向不存在模块的相对引用必须报"缺依赖"', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/a.js', "const gone = require('./no-such-module');\nmodule.exports = { gone };\n");
  const { missing } = scanFixture(root);
  assert.strictEqual(missing.length, 1, `必须报出缺依赖，实际 ${missing.length}`);
  assert.match(missing[0].detail, /no-such-module/);
});

test('⑥ 治理范围外的引用不得误报为缺依赖（web/** 不在扫描范围）', (t) => {
  const root = fixtureRoot(t);
  write(root, 'src/a.js', "const w = require('../../web/shared/thing');\nmodule.exports = { w };\n");
  const { missing } = scanFixture(root);
  assert.strictEqual(missing.length, 0, `范围外引用不得误报，实际：${JSON.stringify(missing)}`);
});

test('⑦ 真实仓库：环数为 0、无跨层可达、无断引用（判据有效性由 ①～⑥ 的夹具证明）', () => {
  const r = st.scan(path.join(__dirname, '..', '..', '..'));
  assert.strictEqual(r.cycles.length, 0, '真实仓库当前无环（这次是**用正确身份**算出来的结论）');
  // RF-C1 已把"引擎经根级中转依赖 AI"（R1-05）修掉，所以这里断言的是**修复后的状态**。
  // 注意不要反过来把"存在违规"当通过条件 —— 那等于禁止把问题修好（同 RF-B5 的教训）。
  // 判据本身是否有效由 ①～⑥ 的受控夹具证明（造环必报、合规不报）。
  assert.deepStrictEqual(r.layers, [], `真实仓库不得再有跨层可达违规，实际：${JSON.stringify(r.layers.map((l) => l.detail))}`);
  assert.strictEqual(r.missing.length, 0, '真实仓库没有断引用');
});
