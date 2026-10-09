/**
 * @file 回归：`src/**` 里 `path.join(__dirname, …)` 的**纯字面量**路径必须解析得到真实目标。
 *
 * ## 为什么需要这条用例
 * 文件搬家时，`require('…')` 会被工具重算，但 `path.join(__dirname, '..', '..', 'x')` 这类
 * **路径段**不会——上溯层数一旦与文件新位置不符，就会指到仓库外或错目录。
 * 更糟的是这种错误常被"目录不存在就跳过"或 `try/catch` 吞掉，只在跑到真实功能时才暴露。
 *
 * 本仓库真实案例（C01 BE-B3 STEP-011 引入，BE-B6 STEP-019 的全量 gate 才发现）：
 * `src/api/common/constants.js`（3 层上溯 ✓）被搬到 `src/api/constants.js`（应为 2 层）后，
 * 默认存档目录指到仓库**父目录**、角色卡图目录也指错，`roleArtMap()` 静默返回空表，
 * e2e 的 `meta：角色卡图占位已就绪` 才判红。
 *
 * ## 本文件钉住的不变量
 *   ① 每个纯字面量的 `__dirname` 路径表达式，解析结果**必须存在**；
 *   ② 例外必须登记在 `ALLOW` 里并写明理由（不允许"顺手加白"）；
 *   ③ 允许列表本身不得过期（登记了却不再出现 → 判红）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..');

/**
 * 允许"解析不到"的例外：键为 `<仓库相对文件>:<字面量表达式>`，值为理由。
 * 目前为空 —— 有例外必须在这里写明为什么它**应该**指向一个不存在的路径。
 */
const ALLOW = Object.freeze({});

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

/** 取出从 open 位置开始的配对括号内容 */
function balanced(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') { depth--; if (depth === 0) return { body: text.slice(open + 1, i) }; }
  }
  return null;
}

const literal = (a) => { const m = /^(['"])(.*)\1$/.exec(a.trim()); return m ? m[2] : null; };

/** 收集 src 下所有"纯字面量 __dirname 路径"及其解析结果 */
function collect() {
  const found = [];
  for (const abs of walk(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const text = fs.readFileSync(abs, 'utf8');
    const re = /\.(join|resolve)\s*\(/g;
    let m;
    while ((m = re.exec(text))) {
      const bal = balanced(text, m.index + m[0].length - 1);
      if (!bal) continue;
      const parts = bal.body.split(',').map((s) => s.trim());
      if (parts[0] !== '__dirname') continue;
      const lits = [];
      let allLiteral = true;
      for (const p of parts.slice(1)) { const v = literal(p); if (v === null) { allLiteral = false; break; } lits.push(v); }
      if (!allLiteral || !lits.length) continue; // 含变量：只能由运行时决定
      const resolved = path.join(path.dirname(abs), ...lits);
      found.push({
        key: `${rel}:${lits.join('/')}`,
        rel,
        line: text.slice(0, m.index).split('\n').length,
        expr: lits.join('/'),
        resolved,
        relResolved: path.relative(ROOT, resolved).split(path.sep).join('/'),
      });
    }
  }
  return found;
}

test('① src 下每个纯字面量 __dirname 路径都必须解析到真实存在的目标', () => {
  const broken = collect()
    .filter((f) => !fs.existsSync(f.resolved) && !(f.key in ALLOW))
    .map((f) => `${f.rel}:${f.line}  ${f.expr}  → ${f.relResolved}（不存在）`);
  assert.deepStrictEqual(broken, [],
    '搬家后 __dirname 上溯层数没跟着改（这类错误常被 try/catch 吞掉，只在真实功能上暴露）');
});

test('② 允许列表必须写明理由，且不得登记已经不再出现的例外（防过期）', () => {
  for (const [key, reason] of Object.entries(ALLOW)) {
    assert.ok(typeof reason === 'string' && reason.trim().length >= 8, `${key} 的例外理由太短，必须说明为什么它应指向不存在的路径`);
  }
  const keys = new Set(collect().map((f) => f.key));
  const stale = Object.keys(ALLOW).filter((k) => !keys.has(k));
  assert.deepStrictEqual(stale, [], '允许列表已过期：这些表达式不再出现，应删除登记');
});

test('③ 已知的两个真实回归点保持正确（本用例的由来）', () => {
  const constants = path.join(ROOT, 'src', 'api', 'constants.js');
  const src = fs.readFileSync(constants, 'utf8');
  // 默认存档目录与角色卡图目录都必须指回仓库根下的 saves／web
  assert.match(src, /path\.join\(__dirname, '\.\.', '\.\.', 'saves'\)/,
    '默认存档目录必须从 src/api 上溯 2 层到仓库根');
  assert.match(src, /path\.join\(__dirname, '\.\.', '\.\.', 'web', 'assets', 'roles'\)/,
    '角色卡图目录必须从 src/api 上溯 2 层到仓库根');
  assert.ok(fs.existsSync(path.join(ROOT, 'web', 'assets', 'roles')), '角色卡图目录本身必须存在');
});
