# RF-C1 证据（第一部分）：引擎↔AI 依赖分离（R1-05）

对应 [RMP RF-C1](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)、ACC R1-05。
证明方式依 [DEC-20261008-005](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/DEC-20261008-005-rwk-r1-approval-v1.0.md) §2 第 3 项（金标准快照 ＋ 逐条比对）。

## 1 问题（改前）

```text
src/engine/phases/flow-ask.js → src/decision-history.js → src/ai/context/journal.js
```

引擎没有**直接**引用 AI，所以只看一步的守卫（`lint.js` 的 `engine-no-ai`）抓不到；
经根级中转模块 `decision-history.js` 绕过去。RF-B3 新增的**跨层可达**检查把它报了出来（9 条链）。

## 2 金标准先行（改前取，改后比对）

`rfc1-golden-snapshot.cjs`（可复跑）覆盖：

| 类别 | 内容 |
|---|---|
| 纯函数 | 14 个摘要（含 `undefined` 抛错的既有行为）、5 个失败码的完整字段、3 份兼容合同（含带 schema）、accepted／candidate／keyOf／sha1 键 |
| 真实 journal 往返 | seal → accepted 命中（载荷／用量／trace 时间戳一致）；**不同请求哈希 → 抛 `JOURNAL_HISTORY_CONFLICT`**（fail-closed，不是当 miss）；不同兼容合同；损坏文件 |

改前 `rfc1-golden-before.json`、改后 `rfc1-golden-after.json`，比对结果：

```text
✓ 金标准逐条一致（纯函数 + journal 往返）
```

即：**摘要、acceptedKey、compatibility、失败代码与往返行为逐条等价**。

## 3 改法

| 动作 | 内容 |
|---|---|
| 下沉纯函数 | 新建 `src/platform/hash/canonical.js`（`canonical` 是纯函数，被引擎／AI／平台／复盘共用） |
| 下沉中性合同 | 新建 `src/platform/journal-contract/contract.js`：`digest`／`failure`／`contractOf`／`acceptedKeyOf`／`candidateKeyOf`／`sha1`／两个版本常量 |
| AI 侧不变 | `ai/context/journal.js` 改为从平台合同引入并**原样再导出**同样的名字（公开 API 不变，导出清单已核对）；`intact` 留在原处（它校验的是本存储的落盘格式，属 journal 自己的 IO 语义） |
| 引擎侧合法 | `src/decision-history.js` → **`src/engine/game/decision-history.js`**，改为依赖平台合同 |
| 消除重复实现 | `platform/persistence/game-creation.js` 与 `reviews/jobs.js` 各自带一份 `canonical` 副本，统一改为平台层提供 |
| 引擎保留导出 | `engine/rules/ruleset.js` 继续导出 `canonical`（既有引用不受影响），实现来自平台 |

依赖方向由 `engine → (根级中转) → ai` 变为 `platform ← engine`。

## 4 结果：违规归零，且**是算出来的**

```text
改前：环 0；跨层可达 9 条；缺依赖 0
改后：环 0；跨层可达 0 条；缺依赖 0
```

判据本身是否有效由 RF-B3 的受控夹具证明（造环必报、合规不报）；这里断言的是**修复后的真实状态**。

## 5 债务计数核对（只减不增）

| 时点 | 结构债务 |
|---|---:|
| RF-B6 后 | 1710 |
| RF-C1 后 | **1689（−21）** |

减少来自：9 条 `layer-reach` 消失、`decision-history` 旧路径条目转为 obsolete、以及重复实现合并。
基线按路径记账，故做了重新登记（re-key）；前后计数留档。

## 6 门禁

| 检查 | 结果 |
|---|---|
| `npm run gate` | **退出码 0**（17 步） |
| 全量测试 | **2462 / 0 失败** |
| `npm run lint` | 537 文件通过 |
| `npx eslint .` | 0 error / 7 warning（与改动前一致） |
| 结构门禁 | 基线外新增 0 |
| 真代码相对 require | 1462 处全部可解析 |

完整日志：`rfc1-gate.log`。

## 7 边界

- 只做**分离**，未改摘要算法、失败码语义、兼容合同字段、键构造与 journal 落盘格式（金标准为证）。
- 未删除任何测试、未放宽任何阈值；`test/backend/checks/dependency-graph-identity-contract.test.js` 的
  第 ⑦ 项由"真实仓库存在违规"改为"真实仓库无违规" —— 前者等于把缺陷当成通过条件。
- RF-C1 的**平台层结构债务**（注释／复杂度／规模）尚未处理，属本批次后续。
- 未推送、未打包、未合主线。
