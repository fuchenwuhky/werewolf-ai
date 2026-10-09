# AI：网关—模型请求（`src/ai/gateway/llm/`）

## 本节点负责什么

一次模型请求的完整编排：载荷构造、底层尝试（含超时／重试）、流式增量读取、错误分类与用量归一。

## 本节点不负责什么

不做排队与预算决策；不发业务提示词（由 `../../agent/prompts` 提供）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `llm.js` | 模型请求门面：唯一入队 scheduler 的入口 |
| `llm-attempt.js` | 物理尝试：HTTP 出口（受声明清单约束） |
| `llm-payload.js` | 请求载荷构造与输出上限钳制 |
| `llm-stream.js` | 流式增量读取 |
| `llm-error.js` | 错误分类与业务错误解析 |

## 数据归属、错误与生命周期

`llm-attempt.js` 是声明的物理出口；重试不得重置总预算（PLN §3）。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/backend/api`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
