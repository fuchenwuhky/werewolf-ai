# 档案域

## 本节点负责什么

玩家档案的增删改查、回收站、头像、历史事件、私密历史、档案统计、导入导出与导入残留恢复。

## 本节点不负责什么

不实现档案存储（属 `src/profiles`）、不实现标注存储（属 `src/annotations`）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `profile-crud-routes.js` | 档案增删改查与归档／回收站 |
| `profile-avatar-routes.js` | 自定义头像读写删 |
| `profile-export-routes.js` | 档案数据包导出 |
| `profile-history-routes.js` | 历史事件与私密历史访问 |
| `profile-history-display-routes.js` | 历史展示（翻译副本）读写 |
| `profile-review-routes.js` | 档案名下点评查询／保存／重试／展示 |
| `profile-stats-routes.js` | 档案统计与对局列表 |
| `profile-transfer-routes.js` | 导入预览／导入事务回滚／导入恢复记录 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/route-dispatcher.js`、`src/api/routing/profile-games-dispatcher.js`。
- 依赖边界：同领域层允许范围；档案与标注只经 `api.profiles`／`api.annotations` 门面。

## 数据归属、错误与生命周期

经 `ProfileStore`／`AnnotationStore` 门面读写；**不修改存档 schema 与迁移版本**，不移动玩家数据目录。

## 对应测试与运行命令

- 相关用例：`test/profiles-api.test.js`、`test/profiles-avatar.test.js`、`test/import-rollback.test.js`、`test/import-recovery-routes.test.js`、`test/profile-stats.test.js`（如存在）
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按职责放入上表的子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-011）的迁移产物：文件是**等价移动**，行为未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）见 `scripts/checks/baseline/structure-baseline.json`，
  按域分批治理；最终仍超标需用户批准的限期 DEC。

## 相关

- [上级节点](../README.md)（按层级选择正确相对路径）
- [后端计划 PLN v1.1 §4 目标结构](../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
