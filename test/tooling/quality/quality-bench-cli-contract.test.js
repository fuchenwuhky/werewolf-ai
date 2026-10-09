/**
 * @file quality-bench CLI 契约：离线语义、拒绝 live、空样本／未达标／异常必须失败。
 *
 * ## 本文件钉住的不变量
 *   ① `--live` 与 `--max-calls` **必须**被拒绝（退出码 2），且**不执行**任何基准 runner
 *      —— 用"传入一个被调用即抛错的 runner，仍必须返回 2"直接证明零模型调用路径；
 *   ② 离线正常路径退出码 0，且阈值判定表覆盖实例数／通过率／四类违规／有效回应率／三类负样本拦截；
 *   ③ 空样本必须失败（不能"没有样本就算通过"）；
 *   ④ 任一必需指标未达标必须失败（退出码 1），并逐项列出失败原因；
 *   ⑤ runner 抛异常必须失败（退出码 1），不能把异常吞成通过；
 *   ⑥ 报告必须自称 OFFLINE，且**不得**把离线样本得分说成真实模型质量结论。
 *
 * 这些用例本身不发任何网络请求；`--live` 相关用例只验证"被拒绝"这一事实。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bench = require('../../../scripts/eval/quality-bench');

const SCRIPT = path.join(__dirname, '..', '..', '..', 'scripts', 'eval', 'quality-bench.js');
const argv = (...extra) => ['node', 'quality-bench.js', ...extra];

/** 一个"被调用即失败"的 runner：用来证明 live 分支没有执行基准 */
const explodingRunner = () => { throw new Error('runner 不应被执行'); };

/** 造一份最小可用报告：good 与 bySampleType 都可按需覆盖 */
function reportWith({ instances = 128, good = {}, bySampleType = {} } = {}) {
  const base = { passed: 128, total: 128, passRate: 1, contradictions: 0, seerViolations: 0, leaks: 0, platitudes: 0, effectiveResponseRate: 0.914, correctionRate: 0 };
  const bucket = (count, summary) => ({ count, summary });
  return {
    timestamp: '2026-10-08T00:00:00.000Z',
    scenariosCount: 60,
    instancesCount: instances,
    overallGood: { ...base, ...good },
    splits: {},
    locales: {},
    bySampleType: {
      badContradiction: bucket(120, { contradictions: 60 }),
      badLeak: bucket(12, { leaks: 6 }),
      badPlatitude: bucket(12, { platitudes: 8 }),
      ...bySampleType,
    },
  };
}

test('① --live 必须被拒绝（退出码 2），且不执行基准 runner', () => {
  const code = bench.main(argv('--live'), { run: explodingRunner });
  assert.strictEqual(code, 2, '--live 必须以退出码 2 拒绝');
});

test('① --max-calls 单独出现也必须被拒绝（它只对已拒绝的 live 有意义）', () => {
  const code = bench.main(argv('--live', '--max-calls=60'), { run: explodingRunner });
  assert.strictEqual(code, 2);
  assert.strictEqual(bench.main(argv('--max-calls=60'), { run: explodingRunner }), 2);
});

test('① 拒绝 live 的分支不依赖 runner 是否存在：不传 deps 也返回 2 而不是抛错', () => {
  assert.strictEqual(bench.main(argv('--live')), 2);
});

test('② 离线正常路径：真实仓库跑通并返回 0', () => {
  const code = bench.main(argv(), { run: () => reportWith() });
  assert.strictEqual(code, 0, '离线达标时退出码必须为 0');
});

test('② 阈值表覆盖必需指标（数量与项名固定，防止有人悄悄删项）', () => {
  const { rows } = bench.evaluateThresholds(reportWith());
  const ids = rows.map((r) => r.id);
  assert.deepStrictEqual(ids, [
    'instances', 'passRate', 'contradictions', 'seerViolations', 'leaks', 'platitudes',
    'effectiveResponse', 'badContradiction', 'badLeak', 'badPlatitude',
  ]);
  for (const r of rows) assert.ok(r.threshold && r.actual !== undefined, `${r.id} 必须同时给出实际值与阈值`);
});

test('③ 空样本必须失败：实例数为 0 时不得判通过', () => {
  const { failed } = bench.evaluateThresholds(reportWith({ instances: 0, good: { passed: 0, total: 0, passRate: 0 } }));
  assert.ok(failed.some((f) => f.includes('实例化评测用例数')), `空样本必须失败，实际失败项：${JSON.stringify(failed)}`);
  assert.strictEqual(bench.main(argv(), { run: () => reportWith({ instances: 0, good: { passed: 0, total: 0, passRate: 0 } }) }), 1);
});

test('④ 指标未达标必须失败并逐项列出原因', () => {
  const bad = reportWith({ good: { passRate: 0.5, contradictions: 3, leaks: 2 } });
  const { failed } = bench.evaluateThresholds(bad);
  assert.ok(failed.some((f) => f.includes('合规样本通过率')));
  assert.ok(failed.some((f) => f.includes('时间线矛盾数')));
  assert.ok(failed.some((f) => f.includes('泄密数')));
  assert.strictEqual(bench.main(argv(), { run: () => bad }), 1);
});

test('④ 负样本拦截率跌破阈值同样失败（鉴别力退化不能被放过）', () => {
  const weak = reportWith({ bySampleType: { badContradiction: { count: 120, summary: { contradictions: 12 } } } });
  const { failed } = bench.evaluateThresholds(weak);
  assert.ok(failed.some((f) => f.includes('矛盾拦截率')), `拦截率退化必须失败，实际：${JSON.stringify(failed)}`);
});

test('④ 负样本桶缺失（无样本）按未达标处理，不能默认通过', () => {
  const missing = reportWith({ bySampleType: { badLeak: { count: 0, summary: {} } } });
  const { rows } = bench.evaluateThresholds(missing);
  assert.strictEqual(rows.find((r) => r.id === 'badLeak').ok, false);
});

test('⑤ runner 抛异常必须失败（退出码 1），不得吞成通过', () => {
  assert.strictEqual(bench.main(argv(), { run: () => { throw new Error('boom'); } }), 1);
});

test('⑥ 脚本源码必须自称 OFFLINE，且不得残留"运行通过"式的无条件成功文案', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /OFFLINE/, '报告必须自称 OFFLINE');
  assert.ok(!/✓ 评测基准运行通过/.test(src), '不得保留无条件的"运行通过"结论');
  assert.match(src, /退出码/, '必须说明退出码语义');
});

test('⑥ 脚本不得自行发起 HTTP：live 相关字样只出现在"拒绝"语境', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  for (const banned of ['fetch(', 'http.request', 'https.request']) {
    assert.ok(!src.includes(banned), `离线基准不得出现 ${banned}`);
  }
  assert.match(src, /--live[^\n]*未实现/, '--live 只能以"未实现／拒绝"出现');
});

test('阈值是只读常量，防止运行时被就地改写（棘轮必须留在源码里评审）', () => {
  assert.ok(Object.isFrozen(bench.THRESHOLDS));
  assert.throws(() => { bench.THRESHOLDS.minInstances = 1; }, TypeError);
});
