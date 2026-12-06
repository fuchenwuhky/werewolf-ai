# 平台能力（config／persistence／security／observability／errors／request）

## 本节点负责什么

承载**跨领域共用、与狼人杀规则无关**的基础能力：配置、持久化辅助、鉴权与安全、日志与观测、跨层错误契约、请求生命周期。

## 本节点不负责什么

不裁决规则（`src/engine`）、不编排 HTTP 路由（`src/api`）、不发模型请求（`src/ai`）、不实现档案／标注存储（各领域自己）。**本节点不得变成新的万能 utils**。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `config/` | 配置默认值、迁移与读写 |
| `persistence/` | 原子写临时文件命名与启动清理 |
| `security/` | 管理会话、局域网配对与来源校验 |
| `observability/` | 开发者日志与决策历史 |
| `errors/` | 跨层错误类型与 HTTP 错误封包 |
| `request/` | HTTP 请求入口包装与取消作用域 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`server.js`、`src/api/**`、`src/engine/**`、`src/ai/**`。
- 依赖边界：只允许依赖 `node:*`；**不得**依赖 `src/api`、`src/engine`、`src/ai`、`src/profiles` 等上层或领域模块（否则平台层会反向耦合业务）。

## 数据归属、错误与生命周期

不持有业务数据；配置与日志路径由调用方注入，不写玩家数据。

## 对应测试与运行命令

- 相关用例：`test/error-status-code.test.js`、`test/locale-foundation.test.js`（配置）、`test/pace.test.js`、`test/api.test.js`（鉴权）
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按职责放进上表子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-012）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`，分批治理。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
