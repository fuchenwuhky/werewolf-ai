# AI：决策辅助（`src/ai/agent/decision/`）

## 本节点负责什么

决策的辅助设施：证据契约与排序、候选选择、预算升级（重试档位）、影子实验适配。

## 本节点不负责什么

不直接发模型请求；不决定最终胜负或规则判定。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `index.js` | 决策辅助的统一入口 |
| `decision-evidence.js` | 证据契约：公开任务判定与 payload 校验 |
| `evidence-ranker.js` | 证据排序与打分 |
| `candidate-selector.js` | 候选选择 |
| `budget-escalator.js` | 失败后的预算升级档位 |
| `shadow-adapter.js` | 影子实验适配（Jev） |

## 数据归属、错误与生命周期

全部为纯函数或注入式依赖，便于离线复算；不得引入网络。

## 对应测试与运行命令

- `node --test test/backend/ai`、`npm run eval:contract`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
