/**
 * @file 回归：`src/**` 里 `path.join(__dirname, …)` 的**纯字面量**路径必须指向正确目标。
 *
 * ## 为什么需要这条用例
 * 文件搬家时 `require('…')` 会被工具重算，但 `path.join(__dirname, '..', '..', '..', '..', 'x')` 这类
 * **路径段**不会 —— 上溯层数一旦与文件新位置不符就会指错地方，而这类错误常被
 * "目录不存在就跳过"或 `try/catch` 吞掉，只在跑到真实功能时才暴露。
 *
 * 本仓库真实案例（BE-B3 STEP-011 引入，BE-B6 STEP-019 的全量 gate 才发现）：
 * `src/api/common/constants.js`（3 层上溯 ✓）被搬到 `src/api/constants.js`（应为 2 层）后，
 * 默认存档目录指到仓库**父目录**、角色卡图目录也指错，`roleArtMap()` 静默返回空表，
 * e2e 的 `meta：角色卡图占位已就绪` 才判红。
 *
 * ## 两类路径，两套判据（RF-B6，ACC R1-06）
 *   · **随源码交付的静态资源**（如 `web/assets/roles`）→ 必须在**检出态就存在**；
 *   · **运行期数据路径**（如 `saves`／`profiles`）→ 程序运行时才创建，**不要求存在**，
 *     但必须校验"根正确、含义正确"：解析结果要**恰好**是 `<仓库根>/<该名字>`。
 *
 * 旧用例把两者混为一谈（要求全部都存在），于是干净检出（还没有 saves 目录）会**误红**。
 * 但单纯放宽成"运行数据路径不检查"又会漏掉"指到了别处、而那里碰巧存在"的情况 ——
 * 所以运行数据路径改为校验**根与含义**，并配一个"错误目标恰巧存在"的负例（③）。
 *
 * ## 本文件钉住的不变量
 *   ① 静态资源路径必须存在（缺失即判红）；
 *   ② 运行数据路径必须恰好落在仓库根下、名字一致（存在与否都可以）；
 *   ③ **错误目标但恰好存在**必须判红（受控夹具证明，不是只放宽）；
 *   ④ 例外必须登记理由，且不得登记已不再出现的例外（防过期白名单）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..', '..');

/**
 * 允许"解析不到"的例外：键为 `<仓库相对文件>:<字面量表达式>`，值为理由。
 * 目前为空 —— 有例外必须在这里写明为什么它**应该**指向一个不存在的路径。
 */
const ALLOW = Object.freeze({});

/**
 * 运行期数据目录名：由程序在运行时创建，**不要求**在检出态存在。
 * 判据不是"不检查"，而是"必须恰好是 `<仓库根>/<这个名字>`"。
 */
const RUNTIME_DATA_NAMES = Object.freeze(['saves', 'profiles', 'migrations', 'logs']);

/** 递归列出 .js（跳过 node_modules/.git） */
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

/** 收集某目录下所有"纯字面量 __dirname 路径"及其解析结果 */
function collectUnder(root, dir) {
  const found = [];
  for (const abs of walk(path.join(root, dir))) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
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
        relResolved: path.relative(root, resolved).split(path.sep).join('/'),
      });
    }
  }
  return found;
}

/**
 * 按"两类路径、两套判据"判定一条路径是否合格。
 *
 * @param {{resolved: string, relResolved: string, expr: string}} item 待判定项
 * @param {string} root 仓库根
 * @returns {{ok: boolean, reason: string}} 判定结果
 */
function judge(item, root) {
  const last = path.basename(item.resolved);
  const runtime = RUNTIME_DATA_NAMES.includes(last);
  if (!runtime) {
    // 静态资源：必须在检出态存在
    return fs.existsSync(item.resolved)
      ? { ok: true, reason: '静态资源存在' }
      : { ok: false, reason: `静态资源不存在：${item.relResolved}` };
  }
  // 运行数据：根与含义必须正确 —— 恰好是 <仓库根>/<名字>
  const expected = path.join(root, last);
  if (path.resolve(item.resolved) !== path.resolve(expected)) {
    return { ok: false, reason: `运行数据路径的根不对：解析为 ${item.relResolved}，应为 ${last}` };
  }
  return { ok: true, reason: `运行数据路径根正确（存在与否不要求）` };
}

test('① 真实仓库：静态资源必须存在；运行数据路径必须根正确（不要求存在）', () => {
  const bad = collectUnder(ROOT, 'src')
    .filter((f) => !(f.key in ALLOW))
    .map((f) => ({ f, v: judge(f, ROOT) }))
    .filter(({ v }) => !v.ok)
    .map(({ f, v }) => `${f.rel}:${f.line}  ${f.expr}  → ${v.reason}`);
  assert.deepStrictEqual(bad, [],
    '搬家后 __dirname 上溯层数没跟着改，或运行数据路径的根写错了（这类错误常被 try/catch 吞掉）');
});

test('② 干净检出（尚无 saves 目录）不得误红', () => {
  // 用一个"只有源码、没有任何运行数据目录"的仓库根做受控验证
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-clean-'));
  try {
    fs.mkdirSync(path.join(fake, 'src', 'api'), { recursive: true });
    fs.mkdirSync(path.join(fake, 'web', 'assets', 'roles'), { recursive: true });
    // 只创建源码里引用的静态资源，**故意不创建** saves
    const items = [
      { resolved: path.join(fake, 'saves'), relResolved: 'saves', expr: '../../saves' },
      { resolved: path.join(fake, 'web', 'assets', 'roles'), relResolved: 'web/assets/roles', expr: '../../web/assets/roles' },
    ];
    assert.strictEqual(fs.existsSync(path.join(fake, 'saves')), false, '前置：saves 必须不存在');
    const results = items.map((i) => judge(i, fake));
    assert.ok(results.every((r) => r.ok), `干净检出不应对运行数据路径误红：${JSON.stringify(results)}`);
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('③ 错误目标但恰好存在必须判红（RF-B6 的负例）', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-wrongtarget-'));
  try {
    // 造一个"错误但恰好存在"的目标：<根>/src/saves（名字对、根不对）
    fs.mkdirSync(path.join(fake, 'src', 'saves'), { recursive: true });
    const wrong = { resolved: path.join(fake, 'src', 'saves'), relResolved: 'src/saves', expr: '../saves' };
    const right = { resolved: path.join(fake, 'saves'), relResolved: 'saves', expr: '../../saves' };
    assert.strictEqual(judge(wrong, fake).ok, false, '名字对但根不对（且恰好存在）必须判红');
    assert.match(judge(wrong, fake).reason, /根不对/);
    assert.strictEqual(judge(right, fake).ok, true, '根正确的运行数据路径必须放行（即便目录还不存在）');
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('③b 静态资源缺失必须判红（不能因为"运行数据可以不存在"而一起放宽）', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-missingasset-'));
  try {
    const missing = { resolved: path.join(fake, 'web', 'assets', 'roles'), relResolved: 'web/assets/roles', expr: '../../web/assets/roles' };
    const v = judge(missing, fake);
    assert.strictEqual(v.ok, false, '静态资源缺失必须判红');
    assert.match(v.reason, /静态资源不存在/);
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('④ 允许列表必须写明理由，且不得登记已经不再出现的例外（防过期）', () => {
  for (const [key, reason] of Object.entries(ALLOW)) {
    assert.ok(typeof reason === 'string' && reason.trim().length >= 8, `${key} 的例外理由太短，必须说明为什么它应指向不存在的路径`);
  }
  const keys = new Set(collectUnder(ROOT, 'src').map((f) => f.key));
  const stale = Object.keys(ALLOW).filter((k) => !keys.has(k));
  assert.deepStrictEqual(stale, [], '允许列表已过期：这些表达式不再出现，应删除登记');
});

test('⑤ 已知的两个真实回归点保持正确（本用例的由来）', () => {
  const constants = path.join(ROOT, 'src', 'api', 'constants.js');
  const src = fs.readFileSync(constants, 'utf8');
  assert.match(src, /path\.join\(__dirname, '\.\.', '\.\.', 'saves'\)/,
    '默认存档目录必须从 src/api 上溯 2 层到仓库根');
  assert.match(src, /path\.join\(__dirname, '\.\.', '\.\.', 'web', 'assets', 'roles'\)/,
    '角色卡图目录必须从 src/api 上溯 2 层到仓库根');
  assert.ok(fs.existsSync(path.join(ROOT, 'web', 'assets', 'roles')), '角色卡图目录本身必须存在');
});
