# 档案：迁移

## 本节点负责什么

旧档案目录／旧配置结构的迁移与迁移游标（一次性、可重入）。

## 本节点不负责什么

不改动存档 schema 版本；不移动玩家数据根。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `migration.js` | 档案迁移步骤与游标 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/lifecycle.js`（构造期装配）。
- 依赖边界：允许依赖 `../catalog/**`。

## 数据归属、错误与生命周期

迁移游标写在 `<dataDir>/migrations`；备份保留，不静默删除用户数据。

## 对应测试与运行命令

- 相关用例：`test/profiles.test.js`、`test/locale-foundation.test.js`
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
