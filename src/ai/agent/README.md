# AI：智能体

## 本节点负责什么

智能体侧的名称池与人格数据入口（本节点在 STEP-014 继续承接决策／反思／接受相关模块）。

## 本节点不负责什么

不实现物理 HTTP 出口（`../gateway`）、不实现上下文组装（`../context`）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `names.js` | AI 玩家昵称池（唯一数据源） |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/domains/configuration/system-routes.js`（`/api/meta` 下发名称池）、测试与脚本。
- 依赖边界：只依赖 `node:*` 与同层数据模块。

## 数据归属、错误与生命周期

纯静态数据；调用方不得就地改写。

## 对应测试与运行命令

- 相关用例：`test/ai-cast.test.js`、`test/setup-ai-roster.test.js`、`test/setup-mobile-roster.test.js`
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
