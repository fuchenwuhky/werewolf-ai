// 一次性研究工具（不入库）：把 test/** 的注释缺口按"命名函数"与"内联回调"分开数
// 目的：让"测试文件要不要逐条注释"这个决定建立在真实数字上，而不是感觉。
// 判据来自规则自身的报错文本：命名函数会写「函数 <name> 缺少…」，内联回调写「箭头函数 缺少…」。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const st = require('D:/werewolf-ai/scripts/checks/backend/structure.js');
const { Linter } = require('eslint');
const ROOT = 'D:/werewolf-ai';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const linter = new Linter();
const buckets = { named: 0, arrow: 0, other: 0 };
const byFile = new Map();
for (const abs of walk(path.join(ROOT, 'test'))) {
  const rel = path.relative(ROOT, abs).split(path.sep).join('/');
  let problems = [];
  try { problems = st.lintFile(linter, rel, fs.readFileSync(abs, 'utf8')).problems || []; } catch { continue; }
  for (const p of problems) {
    if (p.rule !== 'ast:local/function-comment') continue;
    const msg = String(p.detail || p.message || '');
    const kind = /函数\s+\S+\s+缺少/.test(msg) ? 'named' : (/箭头函数/.test(msg) ? 'arrow' : 'other');
    buckets[kind]++;
    byFile.set(rel, (byFile.get(rel) || 0) + 1);
  }
}
console.log('=== test/** 注释缺口构成 ===');
console.log(`  命名函数（function 声明／具名方法）：${buckets.named}`);
console.log(`  内联回调（箭头函数等）：${buckets.arrow}`);
console.log(`  其它：${buckets.other}`);
console.log(`  合计：${buckets.named + buckets.arrow + buckets.other}`);

const top = [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
console.log('\n=== 缺口最多的测试文件（前 10）===');
for (const [f, n] of top) console.log(`  ${String(n).padStart(4)}  ${f}`);

// 另：scripts 顶层与 eval 的构成（同法）
const scr = { named: 0, arrow: 0, other: 0 };
const scrFiles = [
  ...fs.readdirSync(path.join(ROOT, 'scripts'), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => path.join(ROOT, 'scripts', e.name)),
  ...walk(path.join(ROOT, 'scripts', 'eval')),
];
for (const abs of scrFiles) {
  const rel = path.relative(ROOT, abs).split(path.sep).join('/');
  let problems = [];
  try { problems = st.lintFile(linter, rel, fs.readFileSync(abs, 'utf8')).problems || []; } catch { continue; }
  for (const p of problems) {
    if (p.rule !== 'ast:local/function-comment') continue;
    const msg = String(p.detail || p.message || '');
    const kind = /函数\s+\S+\s+缺少/.test(msg) ? 'named' : (/箭头函数/.test(msg) ? 'arrow' : 'other');
    scr[kind]++;
  }
}
console.log('\n=== scripts 顶层 + eval 注释缺口构成 ===');
console.log(`  命名函数：${scr.named}；内联回调：${scr.arrow}；其它：${scr.other}；合计 ${scr.named + scr.arrow + scr.other}`);

fs.writeFileSync('D:/werewolf-ai/artifacts/acceptance/C01/backend/RF-A/comment-gap-shape.json',
  JSON.stringify({ test: buckets, scripts: scr, topFiles: top }, null, 2) + '\n');
console.log('\n已写：artifacts/acceptance/C01/backend/RF-A/comment-gap-shape.json');
