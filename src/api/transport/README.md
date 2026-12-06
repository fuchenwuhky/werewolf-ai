# HTTP 传输层（body／响应／错误／事件流）

## 本节点负责什么

请求体读取与限额、状态码与 JSON 响应封装、ETag 与版本头解析、限流准入、SSE 事件流与心跳。

## 本节点不负责什么

不做路由匹配（属 `../routing`）、不裁决业务规则、不决定领域语义。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `http-utils.js` | 状态码归一、JSON 响应、ETag、revision 头、body／头像体读取 |
| `rate-limiter.js` | 按桶的准入限流（可含回环豁免选项） |
| `stream-routes.js` | SSE 订阅、变化签名、心跳与关闭清理 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api.js`、`src/api/routing/*`、`src/api/domains/*`。
- 依赖边界：允许依赖 `../../http-error`、`../constants`；禁止依赖 `../domains/*` 的具体处理器（避免传输层反向依赖领域）。

## 数据归属、错误与生命周期

SSE 只持有内存订阅表与 tick 计数；不写盘。

## 对应测试与运行命令

- 相关用例：`test/sse.test.js`、`test/decision-budget.test.js`、`test/http-body.test.js`（如存在）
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
