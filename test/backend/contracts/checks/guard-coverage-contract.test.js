/**
 * guard-coverage-contract.test.js — BE-B2 STEP-008：守卫必须覆盖**实际实现模块**（BE-D03）
 *
 * ## 钉住什么
 * 旧守卫把边界写在**旧精确路径**上，于是搬文件／改名后静默失效：
 *   · `api-no-sync-write` 的作用域写死 `src/api.js` 一个文件，而上一轮拆分后 API 实现已经散在
 *     `src/api/common/**` 与 `src/api/routes/**`（实测 35 个文件）——在那些文件里同步写完全不被拦；
 *   · `llm-must-go-through-scheduler` 用 `norm.endsWith('src/ai/gateway/llm/llm.js')` 认"物理出口"，
 *     而真正发 HTTP 的是 `llm-attempt.js` 与 `probe.js`，`llm.js` 自己并不发；
 *   · 依赖方向规则拿 `require` 的**字面量**做正则（`/ai[\\/]/`），相对深度一变就认不出来。
 *
 * 现在边界改成**声明式清单 + 解析后的仓库相对路径**，并由本文件核对：
 *   ① 清单里每个文件都存在、都在 `src/ai/**` 下、都写了理由、规模 ≤3；
 *   ② 出口清单**恰好等于** `src/ai/**` 里真正出现 `fetch(` 的文件集合（多一个少一个都判红）；
 *   ③ 并发责任清单同样恰好等于出现 `Promise.all/allSettled/race/any(` 的文件集合；
 *   ④ `api-no-sync-write` 的领域作用域覆盖 `src/api/**`，且该领域确实有足够多文件（不是空集通过）；
 *   ⑤ 负例夹具：深层 route 同步写、清单外 fetch、引擎依赖 AI、AI 反向依赖 API（含**搬家后**的
 *      更深相对路径）都必须被抓；正例（`fs.promises` 异步写）必须通过。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  lintSource, listFiles, stripCommentsAndStrings, RULES,
  resolveRequireTarget, toRel, isApiDomain, LLM_TRANSPORT, AI_CONCURRENCY_OWNERS, API_SYNC_WRITE_ALLOWED,
} = require('../../../../scripts/lint.js');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');
const rule = (id) => RULES.find((r) => r.id === id);
const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 递归列出 src/ai 下的 .js（仓库相对路径） */
function listAiFiles() {
  return listFiles().map(toRel).filter((f) => /^src\/ai\//.test(f)).sort();
}

/** 某个文件在**剥离注释与字符串**后是否出现指定模式（与守卫同一口径） */
function strippedHas(rel, re) {
  return re.test(stripCommentsAndStrings(readRepo(rel)));
}

test('STEP-008 声明式边界：清单文件存在、都在 src/ai 下、都写了理由、规模 ≤3', () => {
  for (const [label, map] of [['LLM_TRANSPORT', LLM_TRANSPORT], ['AI_CONCURRENCY_OWNERS', AI_CONCURRENCY_OWNERS]]) {
    assert.ok(map.size > 0, `${label} 不能为空（空清单等于把边界设成"处处禁止"，与设计不符）`);
    assert.ok(map.size <= 3, `${label} 规模 ${map.size} 过大：不允许把整个 src/ai 设成白名单`);
    for (const [rel, why] of map) {
      assert.ok(/^src\/ai\//.test(rel), `${label} 里的 ${rel} 不在 src/ai/** 下`);
      assert.ok(fs.existsSync(path.join(ROOT, rel)), `${label} 声明的 ${rel} 不存在（改名或搬家后守卫会静默失效，必须响亮地失败）`);
      assert.ok(why && why.trim().length >= 8, `${label} 里的 ${rel} 没写清理由`);
    }
  }
  for (const [rel, why] of API_SYNC_WRITE_ALLOWED) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `API_SYNC_WRITE_ALLOWED 声明的 ${rel} 不存在`);
    assert.ok(why && why.trim().length >= 8, `API_SYNC_WRITE_ALLOWED 里的 ${rel} 没写清理由`);
    assert.ok(isApiDomain(rel), `API_SYNC_WRITE_ALLOWED 里的 ${rel} 不在 API 域内`);
  }
});

test('STEP-008 出口清单恰好等于 src/ai 里真正出现 fetch( 的文件集合', () => {
  const actual = listAiFiles().filter((f) => strippedHas(f, /\bfetch\s*\(/));
  assert.deepStrictEqual([...LLM_TRANSPORT.keys()].sort(), actual,
    'LLM_TRANSPORT 与真实的 fetch( 集合不一致：新增出口没登记，或登记了其实不发请求的文件');
});

test('STEP-008 并发责任清单恰好等于 src/ai 里真正出现 Promise.all 族的文件集合', () => {
  const actual = listAiFiles().filter((f) => strippedHas(f, /Promise\.(all|allSettled|race|any)\s*\(/));
  assert.deepStrictEqual([...AI_CONCURRENCY_OWNERS.keys()].sort(), actual,
    'AI_CONCURRENCY_OWNERS 与真实的 Promise.all 族集合不一致');
});

test('STEP-008 api-no-sync-write 覆盖整个 API 领域，而不是只盯门面', () => {
  const scope = rule('api-no-sync-write').scope;
  assert.ok(scope('src/api.js'), '门面必须在作用域内');
  assert.ok(scope('src/api/routes/stream-routes.js'), '实现模块必须在作用域内');
  assert.ok(scope('src/api/common/game-persistence.js'), 'common 实现必须在作用域内');
  assert.ok(scope('src\\api\\routes\\x.js'), 'Windows 反斜杠形态也必须在作用域内');
  assert.ok(!scope('src/engine/phases/flow.js'), '引擎不得被卷进 API 域');
  assert.ok(!scope('src/api-old/x.js'), '近邻前缀 src/api-old 不属于 API 域');
  const inDomain = listFiles().map(toRel).filter(isApiDomain);
  assert.ok(inDomain.length >= 30, `API 域文件数过少（${inDomain.length}）：作用域可能失效，检查会"空集通过"`);
});

test('STEP-008 负例夹具：深层 route 同步写必须被抓（旧作用域下这里漏过）', () => {
  const deep = 'src/api/routes/deep/fixture.js';
  const bad = [
    "'use strict';",
    "const fs = require('fs');",
    'function save(p, data) { fs.writeFileSync(p, data); }',
    'module.exports = { save };',
    '',
  ].join('\n');
  const found = lintSource(bad, deep);
  assert.ok(found.some((v) => v.rule === 'api-no-sync-write'),
    `深层实现模块里的同步写必须被抓：${JSON.stringify(found)}`);

  const good = bad.replace('fs.writeFileSync(p, data)', 'return fs.promises.writeFile(p, data)');
  assert.deepStrictEqual(lintSource(good, deep).filter((v) => v.rule === 'api-no-sync-write'), [],
    '异步写不得被误报');
});

test('STEP-008 负例夹具：清单外 fetch 与清单外 Promise.all 必须被抓', () => {
  const stray = [
    "'use strict';",
    'async function go(url) { return fetch(url); }',
    'module.exports = { go };',
    '',
  ].join('\n');
  assert.ok(lintSource(stray, 'src/ai/context/facts.js').some((v) => v.rule === 'llm-must-go-through-scheduler'),
    '清单外的 fetch 必须被抓');

  const strayAll = [
    "'use strict';",
    'async function go(xs) { return Promise.all(xs.map((x) => x())); }',
    'module.exports = { go };',
    '',
  ].join('\n');
  assert.ok(lintSource(strayAll, 'src/ai/agent/decision.js').some((v) => v.rule === 'llm-must-go-through-scheduler'),
    '清单外的 Promise.all 必须被抓');

  // 声明的出口文件里发 fetch 必须放行（否则边界变成"处处禁止"）
  assert.deepStrictEqual(lintSource(stray, 'src/ai/gateway/llm/llm-attempt.js').filter((v) => v.rule === 'llm-must-go-through-scheduler'), [],
    '声明的物理出口里发 fetch 不得被误报');
});

test('STEP-008 负例夹具：依赖方向规则按解析后的路径判定，搬家后仍生效', () => {
  // 相对深度必须自己算对：src/engine/phases/night/deep.js 爬到 src 需要 3 层（night→phases→engine）
  const engineBad = [
    "'use strict';",
    "const ai = require('../../../ai/llm');",
    'module.exports = { ai };',
    '',
  ].join('\n');
  assert.ok(lintSource(engineBad, 'src/engine/phases/night/deep.js').some((v) => v.rule === 'engine-no-ai'),
    '引擎依赖 AI 必须被抓（含搬家后更深的相对路径）');

  // src/ai/gateway/attempt/deep.js 爬到 src 同样需要 3 层（attempt→gateway→ai）
  const aiBad = [
    "'use strict';",
    "const routes = require('../../../api/routes/stream-routes');",
    'module.exports = { routes };',
    '',
  ].join('\n');
  assert.ok(lintSource(aiBad, 'src/ai/gateway/attempt/deep.js').some((v) => v.rule === 'ai-no-api'),
    'AI 反向依赖 API 必须被抓（含搬家后更深的相对路径）');

  // 解析器本身：相对深度变化不影响目标路径
  assert.strictEqual(resolveRequireTarget('src/engine/phases/flow.js', '../../ai/llm'), 'src/ai/llm');
  assert.strictEqual(resolveRequireTarget('src/engine/phases/night/deep.js', '../../../ai/llm'), 'src/ai/llm');
  assert.strictEqual(resolveRequireTarget('src/ai/gateway/x.js', '../../api/routes/y'), 'src/api/routes/y');
  assert.strictEqual(resolveRequireTarget('src/ai/gateway/attempt/deep.js', '../../../api/routes/y'), 'src/api/routes/y');
  // 反向证明"字面量正则"为什么会失效：同一个目标，深度不同字面量就不同，但解析结果一致
  assert.notStrictEqual('../../../ai/llm', '../ai/llm');
  assert.strictEqual(resolveRequireTarget('src/ai/x.js', 'node:fs'), null, '裸模块名不参与领域判定');
  // 越界边界要算准：从 src/engine/phases/night/deep.js 上溯 4 层**正好落在仓库根**（合法），
  // 第 5 层才真正越出仓库。这里把两种都钉住，免得把"落在根上"误当成"越界"。
  assert.strictEqual(resolveRequireTarget('src/engine/phases/night/deep.js', '../../../../ai/llm'), 'ai/llm',
    '上溯到仓库根是合法路径（<repo>/ai/llm）');
  assert.strictEqual(resolveRequireTarget('src/engine/phases/night/deep.js', '../../../../../ai/llm'), null,
    '真正越过仓库根的 require 不得被夹成一个假的仓库内路径');
  assert.strictEqual(resolveRequireTarget('src/ai/x.js', '../../../outside/y'), null, '越出仓库的路径不参与判定');
});
