# AI：上下文与记忆（`src/ai/context/`）

## 本节点负责什么

上下文组装与记忆：事实投影、快照、转录裁剪、检索式记忆与决策 journal。

## 本节点不负责什么

不混入未来事件、他人私密信息或跨档案记忆（PLN §3）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `context.js` | 上下文组装入口与预算内裁剪 |
| `context-facts.js` | 授权事件的事实投影 |
| `context-snapshot.js` | 上下文快照 |
| `context-transcript.js` | 转录裁剪（保留整条事件，不截断句子） |
| `memory.js` | 检索式记忆与怀疑度 |
| `journal.js` | 决策 journal：摘要与契约匹配 |

## 数据归属、错误与生命周期

截止点与授权投影是硬约束：任何裁剪都不得让私密信息进入他人上下文。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/backend/engine`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
