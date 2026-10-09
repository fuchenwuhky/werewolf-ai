# AI：智能体（`src/ai/agent/`）

## 本节点负责什么

智能体侧全部逻辑：运行时状态与遥测、决策辅助、反思与一致性、人格与教练、提示词与输出校验。

## 本节点不负责什么

不实现物理 HTTP 出口（`../gateway`）、不组装上下文（`../context`）、不决定预算（`../scheduling`）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `agent.js` | 智能体主体：一次决策的编排与产出 |
| `speech-guard.js` | 发言输出校验（越界/泄密/空话） |
| `runtime/` | 运行时：JSON 提取与遥测 |
| `decision/` | 决策：候选、证据排序、预算升级、影子适配 |
| `reflection/` | 反思与一致性 |
| `persona/` | 人格、策略、聚光灯、教练、名称池 |
| `prompts/` | 提示词、英文系统提示、输出 schema |

## 数据归属、错误与生命周期

决策 journal 与上下文截止点由 `../context` 提供；不得绕过 `../scheduling` 直接发请求。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/backend/engine`（引擎侧协作）
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
