# 平台：请求生命周期

## 本节点负责什么

HTTP 请求入口的统一包装（从 `server.js` 抽出以便真实请求级测试）与取消作用域（signal／abortReason）。

## 本节点不负责什么

不做路由匹配（`src/api/routing`）、不实现业务取消语义（调用方决定何时取消）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `handler.js` | 请求入口包装 |
| `scope.js` | 取消作用域与中止原因 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`server.js`、`src/ai/**`（取消传播）、测试。
- 依赖边界：只依赖 `node:*`。

## 数据归属、错误与生命周期

不涉及。

## 对应测试与运行命令

- 相关用例：`test/terminate.test.js`、`test/cancel*.test.js`（如存在）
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
