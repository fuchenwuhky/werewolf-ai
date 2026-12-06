# 档案：头像

## 本节点负责什么

自定义头像的校验、规范化与安全落盘（tmp→校验 SHA-256→原子替换）。

## 本节点不负责什么

不决定头像 URL 的缓存策略（由 API 层响应头决定）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `avatar.js` | 头像规则、MIME／尺寸校验、准备与解码 |
| `store-avatar.js` | 头像落盘与回滚 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/domains/profiles/profile-avatar-routes.js`、`src/profiles/catalog/store.js`。
- 依赖边界：允许依赖 `../catalog/store-validation`、`../../../platform/persistence`。

## 数据归属、错误与生命周期

头像写入 `<profileDir>/avatar.png`；失败必须回滚到原状。

## 对应测试与运行命令

- 相关用例：`test/avatar-image.test.js`、`test/profiles-avatar.test.js`、`test/r07-avatar-filter-rows.test.js`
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
