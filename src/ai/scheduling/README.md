# AI：调度与预算（`src/ai/scheduling/`）

## 本节点负责什么

请求排队与预算：每 Key 一条通道、通道内严格串行、优先级与老化、总预算与单次尝试档位。

## 本节点不负责什么

不实现 HTTP（`../gateway`）；不让业务层绕过排队。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `scheduler.js` | 调度器门面：入队、并发容量、快照 |
| `queue/` | 队列与 Key 通道 |
| `budgets/` | 预算与档位 |

## 数据归属、错误与生命周期

调度是"每次 LLM 调用都排进通道"的唯一实现；不得新增第二套并发入口。

## 对应测试与运行命令

- `node --test test/backend/ai`、`test/backend/contracts/guard-coverage-contract.test.js`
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
