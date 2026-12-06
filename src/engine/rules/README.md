# 引擎：规则与目录（`src/engine/rules/`）

## 本节点负责什么

规则口径的唯一来源：角色目录、板型目录、规则开关与元数据、规则集版本，以及事件可见性规则。

## 本节点不负责什么

不实现阶段流程与结算；不扩张规则口径（本周期只做回归，不新增板型／身份）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `roles.js` | 角色目录与能力表 |
| `boards.js` | 板型目录 |
| `rules.js` | 规则开关、默认值与元数据 |
| `ruleset.js` | 规则集版本与捕获 |
| `visibility.js` | 事件可见性规则与断言 |

## 数据归属、错误与生命周期

角色／板型目录由 `npm run rules:check` 校验；可见性规则是私密信息不泄漏的最后一道闸。

## 对应测试与运行命令

- `npm run rules:check`、`node --test test/backend/engine`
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
