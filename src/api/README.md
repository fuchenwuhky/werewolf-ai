# API 层（`src/api/`）

本节点承载后端 HTTP 编排：路由匹配与权限入口、HTTP 传输、按业务域组织的领域处理器。
`src/api.js` 是**门面**（依赖装配、定时器、生命周期），不在本目录内。

## 本节点负责什么

把已解析的 HTTP 请求翻译成领域调用、把结果翻译成响应；维护传输层语义（状态码、body 限额、
错误白名单、SSE 顺序、限流准入）与路由分发顺序。

## 本节点不负责什么

- **不裁决狼人杀规则**（属 `src/engine`）；引擎也不得反向依赖本层。
- 不发模型请求（属 `src/ai`，且只能经其调度／预算准入链）。
- 不实现档案／标注／存档存储（属 `src/profiles`、`src/annotations`）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `routing/` | 路由匹配、权限入口、分发上下文 |
| `transport/` | body／错误／响应／限流／SSE 事件传输 |
| `domains/` | 领域处理器：`games`／`profiles`／`configuration`／`content` |
| `constants.js` | API 层共享常量（SSE 间隔、替身令牌、分页上限、角色素材映射、密钥指纹） |
| `lifecycle.js` | API 服务装配与生命周期（档案迁移收尾、账本、翻译器接线） |

## 公开入口、允许依赖与禁止依赖

- 公开入口：`src/api.js`（门面）。外部只应 `require('./api')`；本目录内部模块彼此按上表边界引用。
- 允许依赖：`node:*`、`../auth`、`../config`、`../errors`、`../http-error`、`../log`、`../profiles`、
  `../annotations`、`../reviews`、`../translations`、`../engine`、`../ai`（**仅门面与调度入口**）。
- 禁止：`src/engine` 反向依赖本层（`npm run lint` 的 `engine-no-ai`／分层规则守着）；
  在 API 域内做**同步写盘**（`api-no-sync-write` 守着，例外须登记 `API_SYNC_WRITE_ALLOWED`）。

## 数据归属、错误与生命周期

- 数据归属：存档写盘唯一入口是 `domains/games/play/game-persistence.js`（tmp→rename 原子替换）；
  档案与标注只经 `ProfileStore`／`AnnotationStore` 门面。
- 错误语义：语法错误 4xx、真实 IO 故障 5xx；错误体经 `http-error.js` 统一封装（含 `errorCode`）。
- 生命周期：`lifecycle.js` 在构造期装配服务；SSE 订阅由 `transport/stream-routes.js` 管理，
  关闭时必须清理（否则内存泄漏）。

## 对应测试与运行命令

- 路由与合同：`test/import-recovery-routes.test.js`、`test/remediation.test.js`、`test/profiles-api.test.js`
- 传输与流：`test/sse.test.js`、`test/decision-budget.test.js`
- 结构边界：`test/guard-coverage-contract.test.js`、`test/structure-contract.test.js`
- 全量：`npm run gate`

## 新文件放在哪里

按职责放进上表子节点；新节点必须补 README。**不要**在本层新增万能工具文件
（`constants.js` 已是历史遗留的聚合点，属已知债务，不得再扩大）。

## 已知债务

- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`，按域分批治理。
- `constants.js` 混合了 SSE 常量、分页参数与角色素材映射，后续按职责拆分。
- 本节点是 BE-B3（STEP-011）的迁移产物：文件是**等价移动**，行为与导出未改；
  迁移前后结构债务条数由 1701 降为 1699（少掉的两个是已不存在的 `common/`、`routes/` 目录密度条目），
  证明纯移动未新增债务。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
- [RMP STEP-011](../../docs/work-items/2026/C01-web-debt/backend/planning/RMP-20261008-002-backend-v1.0.md)
