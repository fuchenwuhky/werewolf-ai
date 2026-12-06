# RF-B5 证据：结构／发现检查接入门禁，且不再把"有债务"当通过条件

对应 [RMP RF-B5](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)、ACC R1-03 旁证、R-16。

## 1 换掉方向反了的断言

旧断言（`structure-contract.test.js`）：

```js
assert.ok(problems.length > 0, '存量超标必然存在（基线里登记着），若为 0 说明判据失效了');
```

它把"仓库里有债务"钉成了**通过条件** —— 等于**禁止把债务清零**：RF-C 清完之后这条反而会红。
方向是反的，而且它并不能证明判据有效（判据失效时同样会有问题冒出来）。

**替换为受控正负夹具**（判据是否有效，由夹具证明，不由真实仓库的债务量证明）：

| 用例 | 夹具 | 期望 |
|---|---|---|
| RF-B5 ① 受控正例 | 叶目录塞 9 个文件（上限 8） | 必须报 1 条 `density`，且详情含 `9 > 8` |
| RF-B5 ② 受控负例 | 叶目录 2 个文件、注释齐全、文件很短 | **必须 0 违规**（证明不是"见到就报"） |
| 真实仓库 | 仅断言分类齐全、文件数合理、条目字段完整 | 不再断言"必须有债务" |

## 2 结构检查与递归发现接入既有 gate（R-16）

修复前这两个检查**不在 `npm run gate` 里**，等于写了没人跑。现在：

```text
npm run gate = lint && eslint && rules:check && i18n:check && audio:check && coverage
            && eval && eval:contract && eval:speech && eval:quality
            && brand:check && version:check && guards
            && structure:check && discovery:check        ← 新增两步
            && e2e && tmp:residue
```

- 原 15 步**一步未少**、阈值未动（由契约用例 ② 逐项核对）；
- 新增两条独立脚本入口 `structure:check`／`discovery:check`，既进 gate 也可单独跑；
- **不新增依赖**（`dependencies` 仍为空）。

## 3 门禁步骤本身也要被钉住

`test/backend/checks/gate-chain-contract.test.js`（5 项）：

| 用例 | 内容 |
|---|---|
| ① | gate 必须包含 `structure:check` 与 `discovery:check` |
| ② | 原有 15 步一个都不能少；步骤数 ≥17 |
| ③ | 两步指向的脚本真实存在 |
| ④ | **结构检查在受控夹具（叶目录 9 文件、无基线）上必须非零退出** —— 证明它不是空壳 |
| ④b | 发现检查能跑完并给出明确结论（不挂起、不静默） |

④ 是关键：只断言"命令字符串里有这两个词"太弱；用夹具证明它**真的会红**才算接入。

## 4 全量 gate 实测（17 步）

```text
✓ lint 534 文件  ✓ eslint 0 error / 7 warning（余属打包链路，延期）  ✓ rules/i18n/audio
✓ coverage（阈值未降）  ✓ eval×4  ✓ brand/version  ✓ guards
✓ 结构门禁通过（基线外无新增；基线内历史债务见上）      ← 新增步骤
✓ 发现契约通过（无未登记文件、无空文件、无同名 basename、无越界的 *test.js）  ← 新增步骤
✓ e2e 全部端到端检查通过  ✓ tmp:residue 零残留
退出码 0
```

完整日志：`rfb5-gate.log`。

## 5 门禁

| 检查 | 结果 |
|---|---|
| `npm run gate` | **退出码 0**（17 步） |
| 全量测试 | **2459 / 0 失败** |
| `npm run lint` | 535 文件通过 |
| `npx eslint .` | 0 error / 7 warning（未新增） |

## 6 边界

- 未删除任何原有 gate 步骤、未放宽阈值、未新增依赖。
- 真实仓库那条用例的**覆盖强度没有降低**：分类齐全性、文件数下限、条目字段完整性仍然断言，
  只是把"判据有效"的举证责任从"仓库有债务"改成了**受控夹具**。
- 未推送、未打包、未合主线。
