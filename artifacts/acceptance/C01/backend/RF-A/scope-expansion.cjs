// 一次性研究工具（不入库）：按"全都要"的口径，量出扩大范围后的真实分母
// 现状：AST_KINDS = production + tooling；test 文件被完全排除在 AST 规则之外，
//       scripts/ 顶层（lint.js／coverage-gate.js／check-guards.js 等）与 scripts/eval 也未纳入。
// 本脚本用**与 structure.js 相同的 linter 配置与规则**，把这几类补扫一遍，按规则分组报数。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const st = require('D:/werewolf-ai/scripts/checks/backend/structure.js');
const { Linter } = require('eslint');
const ROOT = 'D:/werewolf-ai';

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const groups = {
  'test/**': walk(path.join(ROOT, 'test')),
  'scripts 顶层 *.js': fs.readdirSync(path.join(ROOT, 'scripts'), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => path.join(ROOT, 'scripts', e.name)),
  'scripts/eval/**': walk(path.join(ROOT, 'scripts', 'eval')),
  'scripts/checks/**': walk(path.join(ROOT, 'scripts', 'checks')),
};

const linter = new Linter();
console.log('=== 扩大范围后的新增债务（当前完全未计入）===\n');
const summary = {};
for (const [name, files] of Object.entries(groups)) {
  const per = {};
  let total = 0;
  for (const abs of files) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    let src;
    try { src = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    let problems = [];
    try { problems = st.lintFile(linter, rel, src).problems || []; } catch (e) { problems = [{ rule: 'lint-crash' }]; }
    for (const p of problems) { per[p.rule] = (per[p.rule] || 0) + 1; total++; }
  }
  summary[name] = { files: files.length, total, per };
  console.log(`${name}（${files.length} 个文件，新增 ${total} 条）`);
  for (const [k, v] of Object.entries(per).sort((a, b) => b[1] - a[1])) console.log(`    ${k}: ${v}`);
  console.log('');
}

// 汇总
const grand = {};
for (const g of Object.values(summary)) for (const [k, v] of Object.entries(g.per)) grand[k] = (grand[k] || 0) + v;
console.log('=== 四组合计新增 ===');
for (const [k, v] of Object.entries(grand).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
console.log(`  合计新增：${Object.values(grand).reduce((a, b) => a + b, 0)}`);

// 与现状相加
const current = st.scan(ROOT);
const cur = {};
for (const p of current.problems) cur[p.rule] = (cur[p.rule] || 0) + 1;
console.log('\n=== 现状（仅 production+tooling） ===');
for (const [k, v] of Object.entries(cur).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
console.log(`  合计：${current.problems.length}`);

console.log('\n=== 扩大口径后的总分母 ===');
const all = { ...cur };
for (const [k, v] of Object.entries(grand)) all[k] = (all[k] || 0) + v;
for (const [k, v] of Object.entries(all).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
console.log(`  总计：${Object.values(all).reduce((a, b) => a + b, 0)}`);

fs.writeFileSync('D:/werewolf-ai/artifacts/acceptance/C01/backend/RF-A/scope-expansion.json',
  JSON.stringify({ groups: summary, currentCounts: cur, currentTotal: current.problems.length, combined: all, combinedTotal: Object.values(all).reduce((a, b) => a + b, 0) }, null, 2) + '\n');
console.log('\n已写：artifacts/acceptance/C01/backend/RF-A/scope-expansion.json');
