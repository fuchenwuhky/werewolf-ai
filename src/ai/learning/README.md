# AI：经验学习（`src/ai/learning/`）

## 本节点负责什么

局终经验提炼与经验池：把已结束对局的教训沉淀为可复用经验。

## 本节点不负责什么

**不混入规则事实**（规则事实属 `../../engine`）；不跨档案污染。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `experience.js` | 经验池与切档 |
| `agent-lessons.js` | 局终经验提炼（经验条目生成） |

## 数据归属、错误与生命周期

经验只在局终或明确授权时写入；不得为重构自动触发收费调用。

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

- [上级节点](../../../../../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
