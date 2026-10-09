# AI：预算与档位（`src/ai/scheduling/budgets/`）

## 本节点负责什么

总预算与单次请求档位：上下文窗口、输出预留、失败后的轻量补救档。

## 本节点不负责什么

不放宽总预算；重试不得重置总预算。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `request-budget.js` | 整窗预算：系统／schema／信封／输出预留／安全余量 |
| `effort.js` | 档位（思考强度）与降级 |

## 数据归属、错误与生命周期

预算只收紧不放松；已付费的 journal 决策不因预算变化失效。

## 对应测试与运行命令

- `node --test test/backend/ai`、`npm run bench:memory`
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
