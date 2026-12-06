# 引擎：阶段推进（`src/engine/phases/`）

## 本节点负责什么

对局主循环与各阶段：夜间步骤编排、警长竞选、白天发言、投票与放逐，以及任务请求的校验与采集。

## 本节点不负责什么

不实现死亡结算与胜负判定（`../resolution`）；不发模型请求（经 `agentFactory` 注入的智能体）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `flow.js` | 主循环驱动与阶段聚合根（含断点恢复入口） |
| `flow-ask.js` | 向智能体发起请求与发言采集 |
| `flow-validate.js` | 任务校验器注册表 |
| `flow-night.js` | 夜间步骤编排与结算入口 |
| `flow-night-wolf.js` | 狼队夜间行动 |
| `flow-sheriff.js` | 警长竞选与警徽流转 |
| `flow-day.js` | 白天发言、技能与自爆／决斗 |
| `flow-vote.js` | 投票、PK 与放逐 |

## 数据归属、错误与生命周期

阶段推进只改对局状态并发射事件；`flow.js` 是**唯一**主循环入口，恢复锚点由 API 层传入。

## 对应测试与运行命令

- `node --test test/backend/engine`、`node --test test/backend/api/game-creation.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-015）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
