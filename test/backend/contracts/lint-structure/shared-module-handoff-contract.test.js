/**
 * shared-module-handoff-contract.test.js — BE-X01：五模块交接基线的机器核对
 *
 * ## 钉住什么
 * 交接表 `docs/work-items/2026/C01-web-debt/backend/delivery/shared-module-handoff.md` 是给前端用的
 * 唯一入口。**文档会过期**，所以这里把三件事做成机器判据：
 *   ① 五个模块都能在**没有 `window`／`document`** 的 Node 下加载，且导出集合与文档里的快照**逐字一致**
 *      （前端迁移时改了导出名／形状 → 这里立刻红）；
 *   ② 文档里每一行的「消费者（旧路径）」真实存在，且该文件里**确实有一条 require 指向该行的模块路径**
 *      （消费者被删/改名/改了引用目标 → 这里立刻红）；
 *   ③ 文档行数 == 全仓 `src/**` 里对五模块的**真实引用处数**，且不同消费者文件数一致
 *      （新增或遗漏消费者 → 这里立刻红）。该数字**不得**被硬编码成"发现上限"，每次都由扫描得出。
 *
 * ## 为什么用"文档解析 + 独立扫描"两条腿
 * 只解析文档会跟着文档一起错；只扫描则没人核对给前端的表。两边独立算、逐行比对，才能既防文档过期、
 * 又防扫描漏项。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '.');
const DOC = path.join(ROOT, 'docs', 'work-items', '2026', 'C01-web-debt', 'backend', 'delivery', 'shared-module-handoff.md');

/** 五个共享模块（BE-X01 起点，ISS §2 列明） */
const MODULES = [
  'web/ai-cast.js',
  'web/shared/content-locale.js',
  'web/shared/locale-state.js',
  'web/shared/game-locale.js',
  'web/shared/stats-bucket.js',
];

/** 递归列出 src 下的 .js（仓库相对路径，`/` 分隔） */
function listSrc() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
    }
  };
  walk(path.join(ROOT, 'src'));
  return out.sort();
}

/** 把相对 require 解析成仓库相对路径（与 lint.js／structure.js 同语义） */
function resolveRequire(fromRel, spec) {
  if (!spec.startsWith('.')) return null;
  const stack = path.posix.dirname(fromRel).split('/').filter((p) => p && p !== '.');
  for (const part of spec.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!stack.length) return null; stack.pop(); continue; }
    stack.push(part);
  }
  return stack.length ? stack.join('/') : null;
}

/** 扫描 src 下对五模块的真实引用，返回 [{module, consumer, line}] */
function scanConsumers() {
  const found = [];
  for (const rel of listSrc()) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const target = resolveRequire(rel, m[1]);
      if (!target) continue;
      const norm = target.endsWith('.js') ? target : `${target}.js`;
      if (!MODULES.includes(norm)) continue;
      found.push({ module: norm, consumer: rel, line: text.slice(0, m.index).split('\n').length });
    }
  }
  return found;
}

/** 解析交接文档里的消费者表（`| 模块 | 迁移前路径 | 交接路径 | 使用的导出 |` 四列） */
function parseHandoffTable() {
  const rows = [];
  for (const line of fs.readFileSync(DOC, 'utf8').split(/\r?\n/)) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 6) continue;
    const module = /^`(.+)`$/.exec(cells[1]);
    const before = /^`(.+)`$/.exec(cells[2]);
    const after = /^`(.+)`$/.exec(cells[3]);
    if (!module || !before || !after) continue; // 表头与分隔行不匹配这个形态
    if (!MODULES.includes(module[1])) continue;
    rows.push({ module: module[1], before: before[1], consumer: after[1] });
  }
  return rows;
}

/** 在**没有 window/document** 的环境里加载一个模块，返回导出键（排序） */
function loadWithoutDom(rel) {
  const saved = { window: global.window, document: global.document };
  delete global.window;
  delete global.document;
  try {
    const abs = path.join(ROOT, rel);
    delete require.cache[require.resolve(abs)];
    return { ok: true, keys: Object.keys(require(abs)).sort() };
  } catch (e) {
    return { ok: false, error: e.message, keys: [] };
  } finally {
    if (saved.window !== undefined) global.window = saved.window;
    if (saved.document !== undefined) global.document = saved.document;
  }
}

test('BE-X01 五模块可在无 window/document 的 Node 下加载（ISS 列明的边界）', () => {
  for (const rel of MODULES) {
    const r = loadWithoutDom(rel);
    assert.ok(r.ok, `${rel} 在 Node 下加载失败：${r.error}（前端迁移不得引入 DOM 依赖）`);
    assert.ok(r.keys.length > 0, `${rel} 没有任何导出`);
  }
});

test('BE-X01 导出集合与交接文档里的快照逐字一致（迁移不得改导出名／形状）', () => {
  const doc = fs.readFileSync(DOC, 'utf8');
  for (const rel of MODULES) {
    const row = doc.split(/\r?\n/).find((l) => l.startsWith(`| \`${rel}\``) && l.includes('| OK |'));
    assert.ok(row, `交接文档里缺少 ${rel} 的导出快照行`);
    const cells = row.split('|').map((c) => c.trim());
    // 快照单元格形如 `A, B, C`（整体包在一对反引号里）：先剥掉反引号再按逗号切
    const declared = cells[4].replace(/`/g, '').split(',').map((s) => s.trim()).filter(Boolean).sort();
    const actual = loadWithoutDom(rel).keys;
    assert.deepStrictEqual(actual, declared,
      `${rel} 的实际导出与文档快照不一致：文档 ${declared.length} 个，实际 ${actual.length} 个。`
      + '若这是有意的接口变化，必须同时更新交接文档并通知前端。');
  }
});

test('BE-X01 交接表逐行可核对：消费者存在且确实引用该模块', () => {
  const rows = parseHandoffTable();
  assert.ok(rows.length > 0, '交接表解析为空：文档格式变了？');
  for (const row of rows) {
    const abs = path.join(ROOT, row.consumer);
    assert.ok(fs.existsSync(abs), `交接表里的消费者不存在：${row.consumer}（表已过期）`);
    const text = fs.readFileSync(abs, 'utf8');
    const hit = [...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].some((m) => {
      const target = resolveRequire(row.consumer, m[1]);
      if (!target) return false;
      const norm = target.endsWith('.js') ? target : `${target}.js`;
      return norm === row.module;
    });
    assert.ok(hit, `交接表说 ${row.consumer} 引用了 ${row.module}，但源码里找不到这条 require（表已过期）`);
  }
});

test('BE-X01 交接表行数与真实引用处数一致（新增/遗漏消费者都会被抓住）', () => {
  const rows = parseHandoffTable();
  const actual = scanConsumers();
  assert.strictEqual(rows.length, actual.length,
    `交接表 ${rows.length} 行，真实引用 ${actual.length} 处 —— 表格必须与源码同步（不得把某个数字当成发现上限）`);
  const distinctDocs = new Set(rows.map((r) => r.consumer));
  const distinctActual = new Set(actual.map((c) => c.consumer));
  assert.deepStrictEqual([...distinctDocs].sort(), [...distinctActual].sort(),
    '交接表的消费者文件集合与真实扫描不一致');
  // 逐条（模块 + 消费者）比对，避免"数量对了但对不上"的假通过
  const key = (x) => `${x.module}\u0000${x.consumer}`;
  assert.deepStrictEqual(rows.map(key).sort(), actual.map(key).sort(),
    '交接表的（模块, 消费者）组合与真实扫描不一致');
});
