# API 路由匹配与权限入口

## 本节点负责什么

把已解析的 HTTP 请求匹配到具体领域处理器：解析 URI 路由树、执行管理权限与 Origin 校验、组织分发顺序与上下文。

## 本节点不负责什么

不裁决狼人杀规则（属 `src/engine`）、不发模型请求（属 `src/ai`）、不直接读写存档文件（属领域与存储层）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `route-dispatcher.js` | 全局顶层路由分发总控：系统／配置／档案生命周期／对局等分支 |
| `game-route-dispatcher.js` | 单局运行时动作路由分发（视图、流、操作、打断、复盘等） |
| `profile-games-dispatcher.js` | `/api/profiles/:pid/games/:gid/*` 子路由分发（历史、私密展示、复盘） |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api.js`（门面）与 `src/api/lifecycle.js`。
- 依赖边界：允许依赖 `../transport/*`（响应与限额）、`../domains/*`（领域处理器）、`../../auth`；禁止依赖 `src/engine` 的内部裁决与 `src/ai` 的请求实现。

## 数据归属、错误与生命周期

不持有数据；权限判定只读 `req`（socket／cookie／Host）。

## 对应测试与运行命令

- 相关用例：`test/lint.test.js`、`test/import-recovery-routes.test.js`、`test/remediation.test.js`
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
