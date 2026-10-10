# 服务端源码（`src/`）

本节点是后端全部自有实现的根：HTTP 编排、AI 智能体与网关、对局引擎、档案与标注、复盘与翻译、
以及跨领域共用的平台能力。运行时**零 npm 依赖**，只用 Node 内建模块。

## 本节点负责什么

承载服务端全部生产代码，并按**领域 → 职责 → 业务阶段**分层组织。`server.js` 只做进程入口与装配。

## 本节点不负责什么

- 前端页面、样式与素材（`web/**`，属前端 PLN）。
- 安装包构建与发布（本周期按 GOV §7.4 暂停打包）。
- 玩家数据本身：`saves/`、`profiles/`、`migrations/` 在仓库根且被 `.gitignore` 锚定忽略，
  **不是**源码目录。

## 直接子节点

| 节点 | 职责 |
|---|---|
| `api/` | HTTP 编排：`routing/`（匹配与权限入口）、`transport/`（body／错误／响应／SSE）、`domains/`（按业务域） |
| `ai/` | AI 层：智能体、上下文、网关、调度、账本、学习（B4 继续细分） |
| `engine/` | 对局引擎：状态、阶段、结算、规则（B4 继续细分） |
| `profiles/` | 本机多档案：`catalog/`、`avatar/`、`transfer/`、`migration/`、`display/` |
| `annotations/` | 私人标注（笔记）与笔记翻译 |
| `reviews/` | 局后复盘与点评 |
| `translations/` | 异步多语言翻译流水线（保留原文与授权副本边界） |
| `platform/` | 跨领域共用能力：`config/`、`persistence/`、`security/`、`observability/`、`errors/`、`request/` |

## 根级文件（只保留 3 个，逐个列出真实消费者）

| 文件 | 为什么留在根 | 真实消费者 | 关键导出 |
|---|---|---|---|
| `api.js` | API 统一门面，被进程入口直接依赖 | `server.js`、全部 API 测试与夹具 | `Api` |
| `static.js` | 静态文件服务与 CSP／资源合同，被入口直接依赖 | `server.js`、`test/static-*.test.js`、`test/pwa.test.js` 等 | `serveStatic` 等 |
| `decision-history.js` | **边界例外（已知债务）**：它既被引擎消费（`engine/flow-ask.js`），又依赖 AI 层（`ai/journal`）的摘要／契约工具；放进 `engine/` 会触发 `engine-no-ai`，放进 `ai/` 会让引擎反向依赖 AI，因此暂留根级 | `engine/flow-ask.js` | `begin` 等 |

> `decision-history.js` 的根治办法是把 `ai/journal` 里的**纯工具**（`digest`／`contractOf`）抽到
> `platform/`，之后它就能移入 `engine/game/`。属后续 STEP 的范围，已登记为债务（见下）。

## 公开入口、允许依赖与禁止依赖

- 进程入口：`server.js` → `api.js` → `api/routing/*` → `api/domains/*`。
- 分层方向：`platform` ← `engine` ← `ai` ← `api`；**引擎不得依赖 AI**（`engine-no-ai`），
  **AI 不得反向依赖 API**（`ai-no-api`），**API 域禁止同步写**（`api-no-sync-write`）。
- 运行时零 npm 依赖：只允许相对路径与 `node:*`（`no-runtime-deps`）。

## 数据归属、错误与生命周期

- 存档写盘唯一入口：`api/domains/games/play/game-persistence.js`（tmp→rename 原子替换）。
- 临时文件命名唯一判据：`platform/persistence/tmp-files.js`。
- 建局意图存储：`platform/persistence/game-creation.js`（设备私有、`mode: 0o600`；
  **同步原子写是刻意的**——"不确定的写"绝不能被当成"没有先前的尝试"，失败一律 fail-closed）。
- 错误契约：`platform/errors/errors.js`（跨层类型）与 `platform/errors/http-error.js`（HTTP 封包）。

## 对应测试与运行命令

- 全量：`npm run gate`（`lint` / `eslint` / `rules:check` / `i18n:check` / `audio:check` / `coverage` /
  `eval*` / `brand:check` / `version:check` / `guards` / `e2e` / `tmp:residue`）
- 结构门槛：`node scripts/checks/backend/structure-gate.js`
- 分层与守卫契约：`test/guard-coverage-contract.test.js`、`test/structure-contract.test.js`、`test/lint.test.js`

## 新文件放在哪里

按领域与职责放进上表子节点；新节点必须补 README。**不要**在根级或平台层新增万能工具文件
（`platform/README.md` 明确禁止平台层变成杂物仓）。

## 已知债务

- 存量结构债务（函数注释／复杂度／嵌套／参数／目录密度）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理；
  范围内最终仍超标需用户批准的限期 DEC。
- `ai/` 与 `engine/` 仍是平铺（各 40+／29 个直接文件），B4（STEP-014／015）继续细分。
- `decision-history.js` 的根级边界问题（见上表说明）。

## 相关

- [后端计划 PLN v1.1 §4 目标结构](../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
- [协作规定 GOV §6 代码组织与可读性](../docs/collaboration/GOV-0001-collaboration-rules-v1.2.md)
