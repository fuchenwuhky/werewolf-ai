# RF-B3／RF-B4 证据：依赖图身份与结构计量、基线棘轮

对应 [RMP RF-B3／RF-B4](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)、ACC R1-03。

## 1 RF-B3：依赖图恒报"无环"（改前确实坏）

探针 `rfb3-before-after.cjs`（可复跑）把同一份 `a.js ⇄ b.js` 的环喂给两种建图形态：

```text
同一份 a.js ⇄ b.js 的环：
  旧建图形态（键带 .js、边不带）→ 报出 0 个环   ← 假绿
  新建图形态（键与边同身份）    → 报出 1 个环
    依赖环：src/a.js → src/b.js

真实仓库：环 0 个；跨层可达 9 条；缺依赖 0 条
```

**根因**：建图时键是文件清单里的 `src/a.js`，边来自 `resolveRequire` 的不带扩展名产物 `src/b`；
`cycleProblems` 里的 `if (!graph.has(next)) continue` 于是跳过**每一条边** → 环检测恒返回空。

**修法**：
- 新增 `moduleIdentity()`：把边归一成"仓库内真实模块文件身份"（依次试 `<base>.js` → `<base>/index.js`），
  键与边从此同一形态；
- 指向不存在模块的相对引用不再被静默跳过，改为报 `require-missing`（仅限 `src/` 治理范围内，避免 `web/**` 假阳性）；
- 新增 `layerReachProblems()` + `shortestReachTo()`：**跨层可达**判定（广度优先 + 完整链路），
  这正是 R1-05 逃过直接引用守卫的原因。

**真实效果**：跨层可达报出 **9 条**，全部经过根级中转模块 `decision-history`，其中最短一条即 ACC 指出的链：

```text
src/engine/phases/flow-ask.js → src/decision-history.js → src/ai/context/journal.js
```

该缺陷本身在 **RF-C1** 修复；本条先把"看得见"这件事做成真的。

## 2 RF-B4：结构计量与基线棘轮

### 2.1 有效行改用词法单元

旧 `effectiveLines` 按**行文本**判断注释边界：源码字符串里的 `/*` 会被当成块注释开头，
`const s = '/*';` 之后的 500 行真实代码被算成 1 行（ACC R1-03 反例 2）。
现改为用 ESLint 的 **tokens** 计量（出现在任一 token 的行都算有效代码行，多行 token 按起止行计入），
解析失败返回 null（由 `syntax` 规则单独报错，不猜、不静默算 0）。

### 2.2 基线棘轮：存量恶化必须判红

旧指纹把数字归一化（`有效行 501 > 500` 与 `有效行 5000 > 500` 指纹相同），
于是"同一处代码变得更差"在只比指纹的门禁里**看不出来**（ACC R1-03 反例 3）。

现新增 `measureOf()` 抽取可比较的度量值（有效行／目录文件数／复杂度／函数行数／嵌套／参数），
基线条目落盘时记下 `value`，比对时若"指纹命中但当前值 > 基线值"即判**基线外新增**并说明
"存量不得恶化"。基线格式因此升到 **v3**；版本过旧的基线在检查模式下**抛错**（不得静默放绿），
仅在 `--update-baseline` 迁移时允许按空基线重建。

### 2.3 这条棘轮立刻抓住了我自己的改动

RF-B 期间我新增了契约用例，`test/backend/contracts` 从 18 涨到 20，门禁报：

```text
[density] test/backend/contracts — 叶目录直接代码文件 20 > 8（基线登记时为 18，现为 20：存量不得恶化）
```

按 GOV §6.2「第 9 个加入前先设计子领域」，正确做法不是加进基线，而是**不往超限目录里加文件**：
本轮新增的 3 个契约用例改放新子域 `test/backend/checks/`。
（`test/backend/contracts` 既有 18 个文件的细分属 **RF-C5**；本轮试做过一次整体拆分，
因触动了编码测试树布局的既有契约而产生 47 个失败，已**完整回退**，留给 RF-C5 专门处理。）

## 3 新增契约用例

| 文件 | 项数 | 覆盖 |
|---|---:|---|
| `test/backend/checks/dependency-graph-identity-contract.test.js` | 8 | 省略扩展名的环、目录入口环、无环合法对照、跨层可达含完整链路、合规方向不误报、缺依赖、范围外不误报、真实仓库现状 |
| `test/backend/checks/structure-metrics-monotonic-contract.test.js` | 6 | 词法计量反例、纯注释／空文件、多行 token、`measureOf`、**501→5000 判红 + 收缩通过**、旧版本基线 |
| `test/backend/checks/coverage-gate-childrun-contract.test.js` | 7 | （RF-B2）子进程非零退出／信号／摘要缺失／失败用例／合法对照／单测／离线模式 |

全部使用**受控夹具根**或**真实子进程**，不污染仓库、不动用户数据。

## 4 我自己新增代码的合规

新写的 `layerReachProblems` 一度违反我正在推行的阈值（复杂度 13 > 10、嵌套 5 > 3），
已拆分为 `shortestReachTo()` ＋ `buildChain()`，复杂度与嵌套均回到限内；
RF-B1 期间被撑大的三个既有函数已抽出 `listRecoveryFileNames()`／`attachRecoveryOutcome()`／
`importResponseBody()`，其度量值**比改动前更小**（72→67 行、32→30 复杂度），没有让存量变差。

## 5 门禁结果

| 检查 | 结果 |
|---|---|
| 全量测试 | **2452 / 0 失败** |
| `npm run lint` | 534 文件通过 |
| `npx eslint .` | 0 error / 7 warning（未新增） |
| `npm run coverage` | 通过（行 92.7x／分支 88.72／函数 91.11；API 家族 94.43／89.15，阈值未降） |
| 结构门禁 | 基线外新增 **0** |
| 测试发现契约 | 通过 |
| `npm run tmp:residue` | 通过 |
| 真代码相对 require | 1458 处全部可解析 |

## 6 边界

- 未放宽任何阈值；RF-B3／B4 都是**新增**原本不存在的阻断判定。
- 未删除任何测试、未删断言；既有断言只跟随签名与返回形状调整。
- `test/backend/contracts` 的细分、`layer-reach` 9 条的消除分别属 RF-C5、RF-C1，**本轮不做**。
- 未推送、未打包、未合主线。
