// RF-B2 证据探针：同一批场景下，**旧判据**与**新判据**的结论对照
//
// 旧判据（修复前 `scripts/coverage-gate.js` `main()` 内的唯一检查，逐字复刻）：
//     const fail = /^ℹ fail (\d+)/m.exec(out);
//     if (fail && Number(fail[1]) > 0) { problems.push('有 N 项测试失败…'); }
//   —— 不读 status／signal／error；摘要缺失时 `fail` 为 null，于是**一条问题都不报**。
//
// 新判据：`coverage-gate.js` 的 judgeChildRun()（无 spawn error、无 signal、status===0、摘要齐备且 fail=0）。
//
// 运行：node artifacts/acceptance/C01/backend/RF-B/rfb2-before-after.cjs
'use strict';
const gate = require('../../../../../scripts/coverage-gate');

/** 旧判据逐字复刻：返回问题清单（空数组＝旧门禁会判通过） */
function oldJudge(run) {
  const problems = [];
  const fail = /^ℹ fail (\d+)/m.exec(run.out || '');
  if (fail && Number(fail[1]) > 0) problems.push(`有 ${fail[1]} 项测试失败，覆盖率再高也没有意义`);
  return problems;
}

const OK = 'ℹ tests 10\nℹ pass 10\nℹ fail 0\n';
const SCENARIOS = [
  { name: '正常结束（对照）', run: { status: 0, signal: null, error: null, out: OK } },
  { name: '非零退出 7（LCOV 合法）', run: { status: 7, signal: null, error: null, out: '' } },
  { name: '被 SIGTERM 终止', run: { status: null, signal: 'SIGTERM', error: null, out: '' } },
  { name: 'spawn 失败（ENOBUFS）', run: { status: null, signal: null, error: new Error('spawnSync ENOBUFS'), out: '' } },
  { name: '摘要缺失（没跑完）', run: { status: 0, signal: null, error: null, out: 'partial stdout only' } },
  { name: '摘要显示 1 项失败', run: { status: 0, signal: null, error: null, out: 'ℹ tests 10\nℹ pass 9\nℹ fail 1\n' } },
];

const rows = SCENARIOS.map(({ name, run }) => {
  const oldProblems = oldJudge(run);
  const newProblems = gate.judgeChildRun(run).problems;
  return {
    scenario: name,
    oldVerdict: oldProblems.length ? 'FAIL' : 'PASS',
    oldProblems,
    newVerdict: newProblems.length ? 'FAIL' : 'PASS',
    newProblems,
  };
});

console.log('场景'.padEnd(30) + '旧判据'.padEnd(8) + '新判据');
for (const r of rows) console.log(r.scenario.padEnd(30) + r.oldVerdict.padEnd(8) + r.newVerdict);
const oldWrong = rows.filter((r) => r.oldVerdict !== r.newVerdict);
console.log(`\n旧判据判错（漏放）的场景数：${oldWrong.length}`);
for (const r of oldWrong) console.log(`  · ${r.scenario}：旧判 PASS（问题清单为空）→ 新判 FAIL：${r.newProblems[0]}`);

const fs = require('node:fs');
const path = require('node:path');
const out = path.join(__dirname, 'rfb2-before-after.json');
fs.writeFileSync(out, JSON.stringify({ rows, oldWrongScenarios: oldWrong.map((r) => r.scenario) }, null, 2) + '\n');
console.log(`\n已写：${path.relative(path.join(__dirname, '../../../../..'), out)}`);
// 探针自身的一致性断言：旧判据必须真的漏放（否则说明这个探针没在证明什么）
if (oldWrong.length < 3) { console.error('✖ 探针失效：旧判据未如预期漏放'); process.exit(1); }
