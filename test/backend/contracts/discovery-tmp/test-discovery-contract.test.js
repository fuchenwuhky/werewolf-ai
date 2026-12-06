/**
 * test-discovery-contract.test.js — BE-B2 STEP-006：测试发现契约
 *
 * ## 钉住什么
 * 1. **发现语义**：`node --test` 默认加载 `test/` 下**每一个** `.js`（2026-10-08 探针实测：
 *    放一个不叫 `*.test.js`、也没有 `test()` 的文件进 `test/`，它照样被加载并执行顶层副作用）。
 *    所以把测试移到两层目录**不会漏跑** —— 这是 BE-B3/B4 敢搬文件的前提，本文件用**真实子进程**
 *    在隔离夹具里证明它，而不是只写一句注释。
 * 2. **非用例文件必须登记**：任何进了 `test/` 却没有 `test()` 调用的文件都要在
 *    `scripts/checks/backend/test-discovery.js` 的 HELPERS 里写明理由，登记过期／错位也判红。
 *    否则"丢了一个用例文件"与"多了一个没人管的文件"都看不出来。
 * 3. **同名 basename 禁止**：迁移到多级目录后 `test/api/x.test.js` 与 `test/ai/x.test.js` 会同名，
 *    任何按 basename 记账的工具（覆盖率报告、清单、CI 分组）都会互相覆盖。
 * 4. **`test/` 之外不得有 `*test.js`**：它们会被单独发现，脱离本清单的统计与对照。
 * 5. **不得有空文件**（用例被误删的典型形态）。
 *
 * ## 为什么不是"只比总用例数"
 * 总数只证明"没变少"，证明不了"没漏某个文件、没被同名覆盖"。所以主判据是结构性负例夹具：
 * 逐条注入上面 2～5 类问题，检查都必须报出来；合法夹具必须通过。
 * 静态用例总数只作**辅助下限**，防止大批用例被删却仍"结构合法"。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { scanTests, findProblems, listTestFiles, HELPERS } = require('../../../../scripts/checks/backend/test-discovery');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');
/** 静态用例总数下限（2026-10-08 实测 2247）。结构性检查才是主判据，这个只是防"大批被删"。 */
const CASE_FLOOR = 2247;

/** 建一个独占夹具根（os.tmpdir() 与 mkdtemp 必须同行，见 test/tmp-isolation-guard.test.js） */
const makeFixtureRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ww-discovery-fixture-'));

/** 在夹具根里写一个文件（自动建父目录） */
function writeIn(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

/**
 * 一份最小的**合法**用例文件源码。
 * 刻意写成 `const test = require('node:test'); test('x', ...)` 这种规范形态：
 * 静态计数器认的是顶层 `test(` 调用，`require('node:test')('x', ...)` 那种直连写法不算用例
 * （计数器有意不把它算进来，否则 `node:test` 这个字符串本身就会被误判）。
 */
const testFileSrc = (title) => `'use strict';\nconst test = require('node:test');\ntest(${JSON.stringify(title)}, () => {});\n`;

/**
 * 在夹具根里跑真实的 `node --test`，返回 { status, tests, raw }。
 *
 * ⚠ 必须删掉 `NODE_TEST_CONTEXT`：本文件自己是 `node --test` 的子进程，该变量会让**孙进程**
 * 认为"我只是别人的测试子进程"→ 一个用例都不跑、直接 0 退出（test/tmp-isolation-guard.test.js
 * 记录过同款假绿）。不删，下面的"发现成功"就是假绿。
 */
function runNodeTestIn(root) {
  const sandbox = path.join(root, 'tmp-sandbox');
  fs.mkdirSync(sandbox, { recursive: true });
  const env = { ...process.env, TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test'], { cwd: root, encoding: 'utf8', timeout: 120000, env });
  const raw = `${r.stdout || ''}\n${r.stderr || ''}`;
  const m = /^ℹ tests (\d+)$/m.exec(raw);
  return { status: r.status, tests: m ? Number(m[1]) : null, raw };
}

test('STEP-008 负例夹具：测试文件清单必须递归 —— 平铺枚举会静默漏掉子目录', async (t) => {
  const root = makeFixtureRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeIn(root, 'test/flat.test.js', testFileSrc('顶层'));
  writeIn(root, 'test/nested/deep/inner.test.js', testFileSrc('两层深'));
  writeIn(root, 'test/helpers-shared.js', "'use strict';\nmodule.exports = {};\n");

  const recursive = listTestFiles(root);
  assert.deepStrictEqual(recursive, ['test/flat.test.js', 'test/nested/deep/inner.test.js'],
    '递归清单必须同时列出顶层与两层深度的测试文件');

  // 反向证明旧实现（平铺 readdirSync）会漏：这正是 tmp-isolation-guard 曾经的问题
  const flat = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js'));
  assert.deepStrictEqual(flat, ['flat.test.js'],
    '平铺枚举只看得到顶层 —— 用它做守卫就会在搬进子目录后静默失效');
  assert.ok(recursive.length > flat.length, '递归清单必须严格多于平铺清单，否则这条证明不成立');
});

test('STEP-006 真实子进程证明：两层目录下的测试文件仍被发现并执行', async (t) => {
  const root = makeFixtureRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'tmp-sandbox', 'deep-ran.txt');
  // 放在 test/ 下**两层**目录里，且刻意不叫 *.test.js —— 只为证明"目录发现"而不是"命名发现"
  writeIn(root, 'test/nested/deep/probe.js', [
    "'use strict';",
    "const test = require('node:test');",
    "const assert = require('node:assert');",
    "const fs = require('node:fs');",
    "test('深层探针', () => {",
    `  fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    "  assert.strictEqual(1, 1);",
    "});",
    '',
  ].join('\n'));

  const r = runNodeTestIn(root);
  assert.strictEqual(r.tests, 1, `夹具应当恰好跑 1 个用例，实际 ${r.tests}（status=${r.status}）：\n${r.raw.slice(0, 1200)}`);
  assert.strictEqual(r.status, 0, `深层探针应当跑绿：\n${r.raw.slice(0, 1200)}`);
  assert.ok(fs.existsSync(marker), '深层文件没有被执行：说明"移进两层目录仍会跑"这个前提不成立');
});

test('STEP-006 发现契约：真实仓库通过（无未登记文件、无空文件、无同名 basename、无越界 *test.js）', () => {
  const scan = scanTests(ROOT);
  assert.deepStrictEqual(findProblems(ROOT, { scan }), [],
    '测试发现契约被破坏：见上面的问题清单（新增夹具要在 HELPERS 登记，测试文件不得同名或放到 test/ 之外）');
  assert.ok(scan.totalCases >= CASE_FLOOR,
    `静态用例总数 ${scan.totalCases} 低于下限 ${CASE_FLOOR}：结构性检查过了但用例被大批删除，必须显式说明并同步下调下限`);
  assert.ok(scan.totalFiles > 0, '一个测试文件都没扫到，检查本身失效');
  // 每个文件要么有用例、要么是已登记夹具（这是"发现映射"的完整性判据）
  for (const f of scan.files) {
    assert.ok(f.cases > 0 || Object.prototype.hasOwnProperty.call(HELPERS, f.rel),
      `${f.rel} 既没有用例也不是已登记夹具`);
  }
});

test('STEP-006 负例夹具：未登记的无用例文件、空文件、同名 basename、越界 *test.js 都必须被抓出', async (t) => {
  const root = makeFixtureRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // ① 未登记的无用例文件（会被 node --test 加载，却什么也不注册）
  writeIn(root, 'test/silent-helper.js', "'use strict';\nmodule.exports = {};\n");
  // ② 空文件
  writeIn(root, 'test/empty.test.js', '');
  // ③ 同名 basename（模拟迁移到多级目录后的碰撞）
  writeIn(root, 'test/api/dup.test.js', testFileSrc('a'));
  writeIn(root, 'test/ai/dup.test.js', testFileSrc('b'));
  // ④ test/ 之外的 *test.js
  writeIn(root, 'src/outside.test.js', testFileSrc('c'));
  // ⑤ 登记表里的陈旧条目：文件不存在
  const helpers = { 'test/gone-helper.js': '夹具：已经删掉的文件（登记过期）' };

  const problems = findProblems(root, { helpers });
  const has = (needle) => problems.some((p) => p.includes(needle));
  assert.ok(has('test/silent-helper.js'), `未登记的无用例文件必须被抓出：${JSON.stringify(problems)}`);
  assert.ok(has('test/empty.test.js'), `空文件必须被抓出：${JSON.stringify(problems)}`);
  assert.ok(has('dup.test.js'), `同名 basename 必须被抓出：${JSON.stringify(problems)}`);
  assert.ok(has('src/outside.test.js'), `test/ 之外的 *test.js 必须被抓出：${JSON.stringify(problems)}`);
  assert.ok(has('test/gone-helper.js'), `登记表里的陈旧条目必须被抓出：${JSON.stringify(problems)}`);
});

test('STEP-006 负例夹具：把用例文件误按夹具登记（实际有用例）也必须被抓出', async (t) => {
  const root = makeFixtureRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeIn(root, 'test/real.test.js', testFileSrc('真的有用例'));
  const problems = findProblems(root, { helpers: { 'test/real.test.js': '夹具：登记错了，它其实有用例' } });
  assert.ok(problems.some((p) => p.includes('test/real.test.js') && p.includes('test()')),
    `把有用例的文件登记成夹具必须被抓出：${JSON.stringify(problems)}`);
});

test('STEP-006 正例夹具：结构合法的夹具树必须零问题（否则检查只会"全红"）', async (t) => {
  const root = makeFixtureRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeIn(root, 'test/api/one.test.js', testFileSrc('用例一'));
  writeIn(root, 'test/ai/two.test.js', testFileSrc('用例二'));
  writeIn(root, 'test/helpers-shared.js', "'use strict';\nmodule.exports = {};\n");
  const helpers = { 'test/helpers-shared.js': '夹具：共享构造代码，零副作用' };
  assert.deepStrictEqual(findProblems(root, { helpers }), [], '合法夹具必须零问题');
});
