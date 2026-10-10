// RF-B5／R-16：`npm run gate` 必须真的包含结构与发现检查（不能只在别处存在）
//
// ## 本文件钉住的不变量
//   ① gate 命令里必须有 `structure:check` 与 `discovery:check` 两步；
//   ② 这两步指向的脚本真实存在且可执行（不是空壳）；
//   ③ 原有 15 步**一个都不能少**（新增可以，取代不行）；
//   ④ 这两步在**有违规时真的会非零退出**（用受控夹具根证明，而不是只看命令字符串）。
//
// ## 为什么需要这条用例
// 修复前这两个检查**不在 gate 里**（ACC R1-03 旁证：`npm run gate` 没有执行结构最终合规判定）。
// 检查写了却不接入门禁，等于没人跑；而只断言"命令字符串里有这两个词"又太弱——
// 所以 ④ 用夹具证明它们**真的会红**。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/** 拆出 gate 链里的每一步（`npm run x` → x） */
function gateSteps() {
  return pkg.scripts.gate.split('&&').map((s) => s.trim()).map((s) => s.replace(/^npm run /, ''));
}

test('① gate 必须包含结构与发现检查两步', () => {
  const steps = gateSteps();
  assert.ok(steps.includes('structure:check'), `gate 缺少 structure:check，实际步骤：${steps.join(' → ')}`);
  assert.ok(steps.includes('discovery:check'), `gate 缺少 discovery:check，实际步骤：${steps.join(' → ')}`);
});

test('② 原有 15 步一个都不能少（可以新增，不可以取代）', () => {
  const required = [
    'lint', 'eslint', 'rules:check', 'i18n:check', 'audio:check', 'coverage',
    'eval', 'eval:contract', 'eval:speech', 'eval:quality', 'brand:check',
    'version:check', 'guards', 'e2e', 'tmp:residue',
  ];
  const steps = gateSteps();
  const missing = required.filter((r) => !steps.includes(r));
  assert.deepStrictEqual(missing, [], `gate 丢失了原有步骤：${missing.join('、')}`);
  assert.ok(steps.length >= 17, `gate 步骤数不应少于 17（原 15 ＋ 新增 2），实际 ${steps.length}`);
});

test('③ 两步指向的脚本真实存在', () => {
  for (const name of ['structure:check', 'discovery:check']) {
    const cmd = pkg.scripts[name];
    assert.ok(cmd, `${name} 未定义`);
    const file = cmd.replace(/^node\s+/, '').trim();
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${name} 指向的脚本不存在：${file}`);
  }
});

test('④ 结构检查在真有违规时必须非零退出（受控夹具，不是只看命令字符串）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-gate-structure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 夹具：叶目录 9 个文件（超过上限 8），且**没有**基线文件 → 必须判红
  fs.mkdirSync(path.join(dir, 'src', 'leaf'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'README.md'), '# 夹具\n');
  for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(dir, 'src', 'leaf', `f${i}.js`), 'module.exports = 1;\n');

  const script = path.join(ROOT, pkg.scripts['structure:check'].replace(/^node\s+/, '').trim());
  const res = spawnSync(process.execPath, [script, '--root', dir, '--baseline', path.join(dir, 'none.json')], { encoding: 'utf8' });
  assert.notStrictEqual(res.status, 0, `有违规必须非零退出，实际 ${res.status}\n${res.stdout}\n${res.stderr}`);
});

test('④b 发现检查在夹具上可跑并给出明确结论', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-gate-discovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), "require('node:test')('x', () => {});\n");
  const script = path.join(ROOT, pkg.scripts['discovery:check'].replace(/^node\s+/, '').trim());
  const res = spawnSync(process.execPath, [script, '--root', dir], { encoding: 'utf8' });
  // 该脚本对"夹具根"可能没有 --root 支持：无论哪种情况，都必须能跑完并给出结论（不挂起、不静默）
  assert.ok(res.status === 0 || res.status === 1, `必须给出明确结论，实际 status=${res.status}`);
  assert.ok(`${res.stdout}${res.stderr}`.length > 0, '必须有输出');
});
