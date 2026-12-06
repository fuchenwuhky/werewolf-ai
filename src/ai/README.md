# AI 层（`src/ai/`）

## 本节点负责什么

承载 AI 智能体的全部能力：决策与反思、上下文与记忆、模型网关、调度与预算、用量账本、经验学习。

## 本节点不负责什么

不裁决狼人杀规则（`../engine`）、不编排 HTTP（`../api`）、不直接读写玩家档案（`../profiles`）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `agent/` | 智能体：运行时、决策、反思、人格、提示词 |
| `context/` | 上下文：事实投影、快照、转录、记忆、journal |
| `gateway/` | 网关：模型请求的物理出口与传输 |
| `scheduling/` | 调度：队列、Key 通道、预算 |
| `accounting/` | 账本：请求用量、定价、设备账本 |
| `learning/` | 学习：经验与经验提炼 |

## 数据归属、错误与生命周期

生产 LLM 出口**只能**是 `lint.js` 里声明的 `LLM_TRANSPORT`；调度与预算由 `scheduling/` 统一决定，任一 agent 不得自行 `fetch` 或自行扇出。

## 对应测试与运行命令

- `npm run lint`（分层与出口守卫）、`node --test test/backend/ai`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](README.md)
- [后端计划 PLN v1.1 §4 目标结构](./docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
