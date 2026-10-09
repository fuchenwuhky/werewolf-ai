# 档案：导入导出

## 本节点负责什么

档案数据包（含对局、笔记、展示副本）的构造、校验、导出与导入事务。

## 本节点不负责什么

不直接写存档文件（由 API 领域层按事务写）；不迁移 API Key（PLN §3）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `transfer.js` | 数据包构造、校验、预览与 ID 重映射 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/domains/profiles/profile-transfer-routes.js`、`profile-export-routes.js`。
- 依赖边界：允许依赖 `../catalog/**`、`../display/**`、`../../../reviews/transfer`、`../../../annotations/store`。

## 数据归属、错误与生命周期

导出只读；导入的写入由调用方在隔离目录内完成，失败必须留恢复记录。

## 对应测试与运行命令

- 相关用例：`test/transfer.test.js`、`test/import-rollback.test.js`、`test/import-integrity.test.js`、`test/m2e-export-*.test.js`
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
