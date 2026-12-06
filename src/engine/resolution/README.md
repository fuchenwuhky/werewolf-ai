# 引擎：结算与复盘（`src/engine/resolution/`）

## 本节点负责什么

死亡与伤害结算、链式连带（摄梦／殉情等）、自称与身份冲突、终局评分，以及局后复盘与评估。

## 本节点不负责什么

不推进阶段（`../phases`）；不生成模型点评（`../../reviews` 与 AI 层负责）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `flow-death.js` | 死亡结算、胜负判定与僵局护栏 |
| `damage.js` | 伤害模型：来源、优先级、免疫与去重 |
| `claims.js` | 身份自称与冲突裁决 |
| `score.js` | 终局评分 |
| `review.js` | 复盘事实提炼 |
| `review-assessment.js` | 复盘评估（评价维度） |

## 数据归属、错误与生命周期

伤害与死因必须登记在规则表里（用例钉住"代码里出现的每个死因都已登记"）；结算顺序是游戏语义，改动即改规则。

## 对应测试与运行命令

- `node --test test/backend/engine`、`node --test test/backend/data/review-*.test.js`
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
