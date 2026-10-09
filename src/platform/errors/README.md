# 平台：错误契约

## 本节点负责什么

跨层共用的错误类型（ValidationError／ConflictError 等）与 HTTP 错误封包（`errorCode` 归一）。

## 本节点不负责什么

不决定具体状态码语义（由路由的 `statusOf` 决定）；不输出堆栈给客户端。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `errors.js` | 跨层错误类型（放在中立层，避免 engine 反向依赖 ai） |
| `http-error.js` | HTTP 错误封包与状态码→errorCode 映射 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/ai/**`、`src/engine/**`、`src/api/transport/http-utils.js`。
- 依赖边界：只依赖 `node:*`。

## 数据归属、错误与生命周期

不涉及。

## 对应测试与运行命令

- 相关用例：`test/error-status-code.test.js`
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
