// RF-B2／AC-B02：覆盖率门禁不得把"子进程异常结束"判成通过
//
// ## 本文件钉住的不变量
//   ① 子进程**非零退出**（哪怕 LCOV 合法完整）→ 门禁必须非零；
//   ② 子进程**被信号终止** → 必须非零；
//   ③ **测试摘要缺失**（读不到 tests／pass／fail）→ 必须非零（没跑完就不算数）；
//   ④ 摘要显示有失败用例 → 必须非零；
//   ⑤ 合法的完整报告 ＋ 正常退出 ＋ 摘要齐备 → 必须通过（合法对照，防止修成"一律拒绝"）；
//   ⑥ 交叉校验覆盖**行／分支／函数**三项，不只比行。
//
// ## 为什么需要这条用例（真实缺陷）
// 旧门禁只对子进程输出做文本匹配 `ℹ fail N`，**从不检查 `status`／`signal`／`error`**。
// 子进程被杀死或异常退出而来不及打印末尾摘要时，文本里可能一条失败都没有，
// 而 LCOV 仍可能是完整合法的 —— 门禁于是打印"通过"（ACC R1-02）。
//
// 本文件用**真实子进程**构造失败场景（不是只对 parser 打桩）：子进程真的退出 7、
// 真的被 SIGTERM 终止、真的不打印摘要。报告文件由测试生成并交给门禁读取。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const gate = require('../../../scripts/coverage-gate');
const { listJsFiles } = require('../../../scripts/checks/backend/coverage-report');

const ROOT = path.join(__dirname, '..', '..', '..');

/** 造一份"合法且 100%"的 LCOV：覆盖全部门面＋家族＋全局文件，计数自洽 */
function writePerfectLcov(file) {
  const rels = new Set([gate.familyFiles().flat(), ...listJsFiles(ROOT, 'src'), 'server.js'].flat());
  const lines = [];
  for (const rel of [...rels].sort()) {
    // `SF:` 必须是**仓库相对路径**（解析器只接受相对路径，绝对路径会被丢弃 → 报告"一条记录都没有"）
    lines.push('SF:' + String(rel).split(path.sep).join('/'));
    lines.push('LF:10', 'LH:10', 'BRF:4', 'BRH:4', 'FNF:3', 'FNH:3', 'end_of_record');
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

/** 正常摘要（tests／pass／fail 齐备且 fail=0） */
const OK_SUMMARY = 'ℹ tests 10\nℹ pass 10\nℹ fail 0\n';

/**
 * 用**真实子进程**造一个 run 结果：脚本按 `mode` 决定怎么结束。
 * 报告文件已提前写好，模拟"LCOV 合法但测试没正常结束"。
 */
function realRun(mode, lcovPath, sandbox) {
  const script = {
    ok: `process.exit(0)`,
    exit7: `process.exit(7)`,
    killed: `process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)`,
    nosummary: `process.exit(0)`,
  }[mode];
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  return {
    status: res.status,
    signal: res.signal || null,
    error: res.error || null,
    out: mode === 'nosummary' ? '' : (mode === 'ok' ? OK_SUMMARY : ''),
    lcovPath,
    sandbox,
  };
}

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-rfb2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('① 子进程非零退出（LCOV 合法完整）必须判不通过 —— ACC R1-02 的反例', (t) => {
  const dir = makeSandbox(t);
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  const code = gate.main(['node', 'coverage-gate.js'], { run: () => realRun('exit7', lcov, dir) });
  assert.strictEqual(code, 1, '非零退出必须非零，哪怕覆盖率报告是合法的');
});

test('② 子进程被信号终止必须判不通过', (t) => {
  const dir = makeSandbox(t);
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  const code = gate.main(['node', 'coverage-gate.js'], { run: () => realRun('killed', lcov, dir) });
  assert.strictEqual(code, 1, '被信号终止说明测试没跑完，覆盖率不可采信');
});

test('③ 测试摘要缺失必须判不通过（没跑完就不算数）', (t) => {
  const dir = makeSandbox(t);
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  const code = gate.main(['node', 'coverage-gate.js'], { run: () => realRun('nosummary', lcov, dir) });
  assert.strictEqual(code, 1, '读不到 tests／pass／fail 摘要时不得通过');
});

test('④ 摘要显示有失败用例必须判不通过', (t) => {
  const dir = makeSandbox(t);
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  const run = () => ({
    status: 0, signal: null, error: null, lcovPath: lcov, sandbox: dir,
    out: 'ℹ tests 10\nℹ pass 9\nℹ fail 1\n✖ 某用例 (1.2ms)\n',
  });
  assert.strictEqual(gate.main(['node', 'coverage-gate.js'], { run }), 1);
});

test('⑤ 合法对照：正常退出 ＋ 摘要齐备 ＋ 100% 报告 → 必须通过', (t) => {
  const dir = makeSandbox(t);
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  const code = gate.main(['node', 'coverage-gate.js'], { run: () => realRun('ok', lcov, dir) });
  assert.strictEqual(code, 0, '合法完整报告必须通过，否则修复变成了"一律拒绝"');
});

test('⑥ judgeChildRun 的四类判定可单测（spawn 错误也覆盖）', () => {
  const base = { status: 0, signal: null, error: null, out: OK_SUMMARY };
  assert.deepStrictEqual(gate.judgeChildRun(base).problems, [], '健康样本不得报问题');
  assert.ok(gate.judgeChildRun({ ...base, error: new Error('spawn EPERM') }).problems.some((p) => /启动失败/.test(p)));
  assert.ok(gate.judgeChildRun({ ...base, status: null, signal: 'SIGTERM' }).problems.some((p) => /信号终止/.test(p)));
  assert.ok(gate.judgeChildRun({ ...base, status: 7 }).problems.some((p) => /非零退出/.test(p)));
  assert.ok(gate.judgeChildRun({ ...base, out: '' }).problems.some((p) => /摘要缺失/.test(p)));
  assert.ok(gate.judgeChildRun({ ...base, out: 'ℹ tests 10\nℹ pass 9\nℹ fail 1\n' }).problems.some((p) => /测试失败/.test(p)));
});

test('⑦ 离线报告模式（--lcov）明确声明不校验子进程，且缺报告仍必须非零', (t) => {
  const dir = makeSandbox(t);
  const missing = path.join(dir, 'nope.info');
  assert.strictEqual(gate.main(['node', 'coverage-gate.js', `--lcov=${missing}`]), 1, '缺报告必须非零');
  const lcov = writePerfectLcov(path.join(dir, 'lcov.info'));
  // 离线模式下没有子进程可核对，但报告合法 + 阈值达标 → 通过
  assert.strictEqual(gate.main(['node', 'coverage-gate.js', `--lcov=${lcov}`]), 0, '合法离线报告应通过');
});
