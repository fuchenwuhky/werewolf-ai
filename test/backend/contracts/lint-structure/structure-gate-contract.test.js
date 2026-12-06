/**
 * structure-gate-contract.test.js — 结构门禁 CLI 的端到端契约（含基线棘轮行为）
 *
 * ## 为什么单独一个文件
 * `structure.js` 的判据由 `test/backend/contracts/structure-contract.test.js` 逐条钉住，但**编排**部分
 * （`structure-gate.js`：解析参数 → 扫描 → 与基线比对 → 打印 → 出口码）此前没有用例，
 * 于是它拖低了全局行覆盖率。门禁脚本自己也是生产代码，必须被覆盖——"让检查可信"包括
 * "检查自己的行为可验证"。
 *
 * ## 覆盖什么
 * 在**完全隔离的夹具根**（`--root` ＋ `--baseline`）上跑 `main()`，逐条验证棘轮语义：
 *   ① 无基线 → 基线外新增 → 非零退出；
 *   ② `--update-baseline` → 登记存量 → 退出码 0；
 *   ③ 再判定 → 基线内历史 → 退出码 0（**棘轮生效**）；
 *   ④ 往夹具里加一个新的违规文件 → 只有**新增**那处判红，历史仍不阻断；
 *   ⑤ `--json` / `--list` 两种输出模式都能跑完；
 *   ⑥ 基线里已不再命中的条目会被列为 obsolete（可收缩）。
 *
 * 夹具根在系统临时目录里独占创建，不碰仓库源码、不碰真实基线。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { main, countByKind } = require('../../../../scripts/checks/backend/structure-gate');

/** 建一个独占夹具根，并按需写入文件（rel 用 `/` 分隔） */
function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-structgate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(rel, text) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    },
    baseline: path.join(root, 'baseline.json'),
  };
}

/** 一份最小合规用例文件（函数带紧邻注释，参数不超限） */
const okSrc = (name) => `// ${name}：夹具函数\nfunction ${name}(a) { return a; }\nmodule.exports = { ${name} };\n`;

/** 捕获一次 main() 的 stdout/stderr，返回 { code, out, err } */
function runMain(argv) {
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  let out = '';
  let err = '';
  process.stdout.write = (chunk) => { out += String(chunk); return true; };
  process.stderr.write = (chunk) => { err += String(chunk); return true; };
  try {
    return { code: main(argv), out, err };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

test('结构门禁 CLI：无基线时基线外新增判红，登记基线后棘轮生效', async (t) => {
  const f = makeRoot(t);
  f.write('src/a.js', okSrc('a'));
  f.write('src/b.js', 'function b(x) { return x; }\nmodule.exports = { b };\n'); // 缺紧邻注释 → 违规
  const argv = ['--root', f.root, '--baseline', f.baseline];

  const first = runMain(argv);
  assert.strictEqual(first.code, 1, `无基线时新增违规必须判红：${first.err.slice(0, 400)}`);
  assert.match(first.err, /基线外新增/, '必须点明"基线外新增"');

  const update = runMain([...argv, '--update-baseline']);
  assert.strictEqual(update.code, 0, '--update-baseline 应当成功');
  assert.ok(fs.existsSync(f.baseline), '基线文件必须被写出');

  const second = runMain(argv);
  assert.strictEqual(second.code, 0, `登记基线后应当通过（棘轮）：${second.err.slice(0, 400)}`);
  assert.match(second.out, /基线外新增 0/, '必须报告基线外新增为 0');
});

test('结构门禁 CLI：登记后新增的违规仍然判红（棘轮只放过存量）', async (t) => {
  const f = makeRoot(t);
  f.write('src/a.js', 'function a(x) { return x; }\nmodule.exports = { a };\n');
  const argv = ['--root', f.root, '--baseline', f.baseline];
  runMain([...argv, '--update-baseline']);

  // 新增一个同样缺注释的文件：只有这一处应当是"新增"
  f.write('src/c.js', 'function c(x) { return x; }\nmodule.exports = { c };\n');
  const after = runMain(argv);
  assert.strictEqual(after.code, 1, '新增违规必须判红（棘轮不得放过新债）');
  assert.match(after.err, /src\/c\.js/, `必须点名新增的文件：${after.err.slice(0, 400)}`);
});

test('结构门禁 CLI：--json 与 --list 两种输出都能跑完且字段齐全', async (t) => {
  const f = makeRoot(t);
  f.write('src/a.js', 'function a(x) { return x; }\nmodule.exports = { a };\n');
  const argv = ['--root', f.root, '--baseline', f.baseline];
  runMain([...argv, '--update-baseline']);

  const jsonRun = runMain([...argv, '--json']);
  assert.strictEqual(jsonRun.code, 0);
  const parsed = JSON.parse(jsonRun.out);
  for (const key of ['root', 'limits', 'byKind', 'files', 'problems', 'historical', 'fresh', 'advisory', 'obsolete', 'freshItems', 'historicalItems', 'advisoryItems']) {
    assert.ok(key in parsed, `--json 输出缺少字段 ${key}`);
  }
  assert.ok(parsed.files >= 1 && parsed.historical >= 1, `--json 统计不合理：${jsonRun.out.slice(0, 200)}`);

  const listRun = runMain([...argv, '--list']);
  assert.strictEqual(listRun.code, 0);
  assert.match(listRun.out, /基线内历史债务/, '--list 必须展开历史债务');
  assert.match(listRun.out, /不在本检查范围/, '必须打印不在范围内的目录及归属');
});

test('结构门禁 CLI：修好之后基线条目会列为 obsolete（可收缩）', async (t) => {
  const f = makeRoot(t);
  f.write('src/a.js', 'function a(x) { return x; }\nmodule.exports = { a };\n');
  const argv = ['--root', f.root, '--baseline', f.baseline];
  runMain([...argv, '--update-baseline']);

  // 补上紧邻注释 → 原违规不再命中
  f.write('src/a.js', '// a：夹具函数\nfunction a(x) { return x; }\nmodule.exports = { a };\n');
  const after = runMain(argv);
  assert.strictEqual(after.code, 0, `修好后应当通过：${after.err.slice(0, 300)}`);
  assert.match(after.out, /不再命中/, '必须提示基线里有条目已不再命中（可收缩）');
});

test('结构门禁 CLI：统计分类把生产与测试分开计数', () => {
  const files = [
    { rel: 'src/a.js', kind: 'production' },
    { rel: 'src/b.js', kind: 'production' },
    { rel: 'test/x.test.js', kind: 'test' },
    { rel: 'scripts/checks/y.js', kind: 'tooling' },
  ];
  assert.deepStrictEqual(countByKind(files), { production: 2, test: 1, tooling: 1 });
});
