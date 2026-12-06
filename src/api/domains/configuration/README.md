# 配置与系统域

## 本节点负责什么

模型配置读写与连接测试、系统元数据（角色／板型／节奏／人设）、设备用量账本查询与重置。

## 本节点不负责什么

不实现配置存储（属 `src/config`）、不实现账本（属 `src/ai/device-ledger*`）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `config-routes.js` | 配置读取／更新／连接测试／并发额度探测 |
| `system-routes.js` | 系统元数据、认证配对与会话、管理拒绝语义 |
| `device-routes.js` | 设备用量账本查询与重置 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/route-dispatcher.js`。
- 依赖边界：同领域层允许范围；`system-routes.js` 的 `denyManagement` 被其他领域复用（既有约定）。

## 数据归属、错误与生命周期

配置经 `api.config` 门面读写（已脱敏）；不落 API Key 明文日志。

## 对应测试与运行命令

- 相关用例：`test/config.test.js`、`test/remediation.test.js`、`test/device-cost-ledger.test.js`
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
