# 对局引擎（`src/engine/`）

## 本节点负责什么

承载狼人杀规则的**唯一裁决处**：对局状态与生命周期、各阶段推进、结算与胜负、规则与板型目录、以及展示文本投影。

## 本节点不负责什么

不依赖 AI 层（AI 靠 `agentFactory` 注入；`engine-no-ai` 规则守着）、不依赖 API 或 UI、不调用 `Math.random()`（随机性必须走 `game.rnd`，`engine-rng` 规则守着）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `game/` | 状态、生命周期、查询、序列化、随机数 |
| `phases/` | 阶段推进：主循环、夜间、警长、白天、投票 |
| `resolution/` | 结算：死亡、伤害、自称、评分、复盘 |
| `rules/` | 规则与目录：角色、板型、规则开关、可见性 |
| `render/` | 展示文本投影：渲染、文案、输出语言 |

## 数据归属、错误与生命周期

引擎是纯逻辑层：除 `game.logger` 注入的日志外不做 IO；不读写存档（由 API 领域的 `game-persistence` 负责）。

## 对应测试与运行命令

- `npm run rules:check`（规则目录合同）、`node --test test/backend/engine`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-015）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](README.md)
- [后端计划 PLN v1.1 §4 目标结构](./docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
