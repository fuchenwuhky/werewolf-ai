# 平台：观测

## 本节点负责什么

开发者日志（注入式 logger）与决策历史的封存／读取。

## 本节点不负责什么

不直接 `console`（`no-console` 规则守着）；不改写已封存的历史。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `log.js` | 日志器与脱敏 |

> 注：`decision-history.js` 一度被移入本节点，但复查发现它**依赖 `ai/journal`**，
> 而 `platform` 不应依赖 AI 层，因此已退回根级（属边界债务，见 `src/README.md` 的根级文件表）。
> 本节点只保留与业务无关的观测能力。

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`server.js`、`src/api/domains/**`。
- 依赖边界：允许依赖 `../errors/errors.js`；**不得依赖 `src/ai/**`、`src/engine/**`、`src/api/**`**。

## 数据归属、错误与生命周期

日志按注入路径写入（调用方给出路径）；不写玩家数据。

## 对应测试与运行命令

- 相关用例：`test/decision-budget.test.js`、`test/reflection-lifecycle.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按职责放进上表子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-012）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`，分批治理。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
