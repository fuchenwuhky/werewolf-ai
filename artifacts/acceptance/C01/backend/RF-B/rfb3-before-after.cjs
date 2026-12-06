// RF-B3 证据探针：同一份环，键与边身份不一致时检测不到
//
// 旧 `scan()` 建图：键 = 文件清单里的 `src/a.js`（带 .js），边 = `resolveRequire` 的产物 `src/b`（不带 .js）。
// `cycleProblems` 里的 `if (!graph.has(next)) continue` 于是跳过**每一条边** → 环数恒为 0。
// 新 `scan()` 用 moduleIdentity() 把键与边统一成同一身份。
//
// 运行：node artifacts/acceptance/C01/backend/RF-B/rfb3-before-after.cjs
'use strict';
const path = require('node:path');
const st = require('../../../../../scripts/checks/backend/structure');

// 旧形态：键带 .js、边不带（这正是旧 scan() 的实际产物）
const oldStyle = new Map([
  ['src/a.js', new Set(['src/b'])],
  ['src/b.js', new Set(['src/a'])],
]);
// 新形态：键与边同为模块文件身份
const newStyle = new Map([
  ['src/a.js', new Set(['src/b.js'])],
  ['src/b.js', new Set(['src/a.js'])],
]);

const oldCycles = st.cycleProblems(oldStyle);
const newCycles = st.cycleProblems(newStyle);

console.log('同一份 a.js ⇄ b.js 的环：');
console.log(`  旧建图形态（键带 .js、边不带）→ 报出 ${oldCycles.length} 个环   ← 假绿`);
console.log(`  新建图形态（键与边同身份）    → 报出 ${newCycles.length} 个环`);
for (const c of newCycles) console.log(`    ${c.detail}`);

// 真实仓库：用新身份重算，确认"无环"这次是**算出来的**结论
const real = st.scan(path.join(__dirname, '..', '..', '..', '..', '..'));
console.log(`\n真实仓库：环 ${real.cycles.length} 个；跨层可达 ${real.layers.length} 条；缺依赖 ${real.missing.length} 条`);
for (const l of real.layers.slice(0, 1)) console.log(`  ${l.detail}`);

const fs = require('node:fs');
const out = path.join(__dirname, 'rfb3-before-after.json');
fs.writeFileSync(out, JSON.stringify({
  sameCycle: { oldStyleCycles: oldCycles.length, newStyleCycles: newCycles.length },
  realRepo: { cycles: real.cycles.length, layers: real.layers.length, missing: real.missing.length, sampleChain: real.layers[0] && real.layers[0].detail },
}, null, 2) + '\n');
console.log(`\n已写：${path.basename(out)}`);

// 探针自身一致性：旧形态必须漏报、新形态必须报出，否则这个探针没在证明什么
if (oldCycles.length !== 0 || newCycles.length !== 1) {
  console.error('✖ 探针失效：期望旧形态 0 个、新形态 1 个');
  process.exit(1);
}
