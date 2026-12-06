# AI：调度队列与 Key（`src/ai/scheduling/queue/`）

## 本节点负责什么

队列实现与 Key 通道绑定：优先级、老化、通道内串行。

## 本节点不负责什么

不决定预算档位（在 `../budgets`）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `scheduler-queue.js` | 队列：优先级与老化 |
| `scheduler-keys.js` | Key 通道绑定与快照 |

## 数据归属、错误与生命周期

通道内严格串行是合同；不得为吞吐引入第二套并发。

## 对应测试与运行命令

- `node --test test/backend/ai`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
