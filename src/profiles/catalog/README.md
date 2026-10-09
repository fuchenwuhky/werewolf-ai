# 档案：目录与生命周期

## 本节点负责什么

档案目录的增删改查、乐观锁（revision）、归档与回收站、档案校验。

## 本节点不负责什么

不实现头像二进制落盘（`../avatar`）、不实现数据包导入导出（`../transfer`）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `store.js` | ProfileStore：目录、原子写、revision |
| `store-validation.js` | 档案字段校验与读取辅助 |
| `store-trash.js` | 归档与回收站 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/domains/profiles/**`、`src/api/lifecycle.js`。
- 依赖边界：允许依赖 `../avatar`、`../display`、`../../../platform/persistence`。

## 数据归属、错误与生命周期

档案根由调用方注入（`<dataDir>/profiles`）；**不修改存档 schema 与迁移版本**。

## 对应测试与运行命令

- 相关用例：`test/profiles.test.js`、`test/profiles-trash-safety.test.js`、`test/profiles-default-repoint.test.js`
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
