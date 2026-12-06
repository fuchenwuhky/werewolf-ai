# 本机玩家档案与历史系统（`src/profiles/`）

本节点负责本机个性化档案（Profile）、自定义头像、战绩统计、对局历史回溯、展示副本与跨设备导入导出。

## 本节点负责什么

免密本机多档案的数据模型与持久化：档案目录与生命周期、头像二进制、历史／私密／公开展示副本、
档案迁移与导入导出事务。**不引入云账号或密码**。

## 本节点不负责什么

- 不编排 HTTP（`src/api/domains/profiles/**` 负责）。
- 不裁决对局规则（`src/engine`）。
- 不实现 AI 上下文与记忆（`src/ai`）。

## 直接子节点

| 节点 | 职责 |
|---|---|
| `catalog/` | 档案目录与生命周期：`ProfileStore`（revision 乐观锁、原子写）、字段校验、归档与回收站 |
| `avatar/` | 自定义头像的规则、校验与安全落盘（tmp→SHA-256 复核→原子替换→回滚） |
| `transfer/` | 数据包构造／校验／预览与 ID 重映射（导入的写入由 API 领域层按事务执行） |
| `migration/` | 旧档案结构迁移与迁移游标（一次性、可重入） |
| `display/` | 历史／私密／公开／实时展示投影与翻译副本存储 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/lifecycle.js`（装配 `api.profiles`／`api.historyDisplays` 等门面）、
  `src/api/domains/profiles/**`、`src/api/domains/games/review/**`。
- 依赖边界：允许依赖 `../annotations/**`、`../reviews/**`、`../translations/**`、`../platform/**`；
  **不得**依赖 `../api/**`（会形成反向依赖），不得依赖 `../ai/**`。

## 数据归属、错误与生命周期

- 档案根由调用方注入（`<dataDir>/profiles`），**不移动玩家数据目录**、**不修改存档 schema 与迁移版本**。
- 删除走软删除＋回收站，保留恢复路径；不静默删除用户数据。
- 头像与档案元数据用原子写（tmp→rename）；失败必须回滚到原状。
- 展示副本按 profile／game 作用域隔离；**原文只读**，副本不得覆盖原文。

## 对应测试与运行命令

- `test/profiles.test.js`、`test/profiles-api.test.js`、`test/profiles-avatar.test.js`、
  `test/profiles-avatar-transfer.test.js`、`test/profiles-trash-safety.test.js`、
  `test/profiles-default-repoint.test.js`、`test/profiles-touch.test.js`
- 展示与历史：`test/history-displays.test.js`、`test/private-displays.test.js`、
  `test/private-history.test.js`、`test/public-history.test.js`、`test/live-display-sync.test.js`
- 迁移与导入导出：`test/transfer.test.js`、`test/import-rollback.test.js`、`test/import-integrity.test.js`、
  `test/m2e-export-browser.test.js`、`test/m2e-export-native.test.js`
- 全量：`npm run gate`

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补 README。跨子域共享的纯函数优先下沉到具体子域，
**不要**在本层新建通用工具文件。

## 已知债务

- 本节点是 BE-B3（STEP-012）的迁移产物：文件为**等价移动**，行为与导出未改；
  迁移前后结构债务条数由 1699 降为 1697（少掉的是 `src/profiles` 作为叶目录的密度条目）。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`，分批治理。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
