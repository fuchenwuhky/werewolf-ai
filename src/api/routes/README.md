# API 路由分发模块 (`src/api/routes/`)

本目录承载 REST API 所有的子业务路由处理逻辑，采用单一职责与微模块分治架构，每个代码文件行数严格控制在 300 行以内，配备详尽的 JSDoc 功能与参数注释。

## 模块结构与职责划分

| 文件名 | 主要路由端点 | 功能职责描述 |
| :--- | :--- | :--- |
| `system-routes.js` | `GET /api/meta`<br>`/api/auth/*` | 系统元数据下发（角色/板子/规则开关）、局域网管理鉴权与配对管理。 |
| `config-routes.js` | `GET/PUT /api/config`<br>`POST /api/config/test`<br>`POST /api/config/probe` | 读取与写入 LLM 配置、连通性探测、多 Key 并发可用性测试。 |
| `device-routes.js` | `GET /api/device/usage` | 设备级 Token 消耗与计费用量账本查询。 |
| `creation-routes.js` | `POST /api/games`<br>`POST /api/games/:id/start` | 幂等建局流水线、初始身份分发、开局状态机启动。 |
| `creation-helpers.js` | 内部调用 | 建局参数核验（板子合法性、座位冲突、归属档案解析与人设注入）。 |
| `game-crud-routes.js` | `GET /api/games`<br>`GET /api/stats` | 本地存档列表查询与多局胜负聚合统计。 |
| `game-action-routes.js` | `POST /api/games/:id/action`<br>`POST /api/games/:id/wolftalk`<br>`POST /api/games/:id/terminate` | 玩家操作提交（投票、技能、发言、自爆、决斗等）、狼队夜间讨论与对局终止。 |
| `game-runtime-routes.js` | `GET /api/games/:id/view`<br>`GET /api/games/:id/logs`<br>`GET /api/games/:id/agent`<br>`GET /api/games/:id/replay` | 对局增量视图拉取（身份脱敏）、日志审计、AI 调试上下文、复盘数据。 |
| `game-resume-routes.js` | `POST /api/games/:id/resume` | 暂停或意外中断对局的恢复校验、快照重构与状态机续跑。 |
| `game-notes-routes.js` | `GET/PUT /api/games/:id/notes`<br>`POST /api/games/:id/notes/translate` | 单局私人笔记存储与多语言翻译。 |
| `game-private-display-routes.js` | `GET/PUT/POST /api/games/:id/private-displays/:seq` | 对局进行中角色视角私密事件的展示层副本存取与机器翻译。 |
| `game-review-helpers.js` | 内部调用 | 复盘作业核验、展示层别名副本包装、综合投影与快速规则点评。 |
| `game-review-routes.js` | `GET/POST /api/games/:id/review` | 局终教练复盘与 AI 点评、排队队列管理、失败重试生命周期。 |
| `game-review-save-routes.js` | `POST /api/games/:id/review/save` | 单局局终教练复盘落盘重试与状态校验。 |
| `stream-routes.js` | `GET /api/games/:id/stream` | SSE 长连接实时流式推送（基于 cheapSignature 的低功耗保活推送）。 |
| `translation-routes.js` | `/api/translations/*` | 全局长任务异步翻译生命周期（提交、轮询、取消）。 |
| `profile-crud-routes.js` | `/api/profiles` (CRUD)<br>`/api/profiles/trash/*`<br>`POST /api/profiles/:id/touch` | 玩家档案管理、软删除、回收站清空与还原、活跃时间刷新。 |
| `profile-avatar-routes.js` | `GET/PUT/DELETE /api/profiles/:id/avatar` | 头像内容寻址存取、强 E-Tag 私有缓存与乐观并发控制。 |
| `profile-transfer-routes.js` | `/api/profiles/import`<br>`/api/profiles/import/preview`<br>`/api/import/recoveries/*` | 档案数据包导入预览、导入校验、事务原子回滚与残留清理。 |
| `profile-export-routes.js` | `GET /api/profiles/:id/export` | 档案全量导出（打包对局、笔记、私密展示副本，20MiB 限制）。 |
| `profile-stats-routes.js` | `GET /api/profiles/:id/stats`<br>`GET /api/profiles/:id/games` | 专属战绩统计（身份胜率、评级）与档案对局分页查询。 |
| `profile-games-dispatcher.js` | `/api/profiles/:pid/games/:gid/*` | 档案名下特定对局的历史事件、私密展示与复盘子路由分发。 |
| `profile-history-routes.js` | `GET /api/profiles/:id/games/:gid/history/*` | 公开/私人战局历史事件分页流式读取与私密访问凭证签发。 |
| `profile-history-display-routes.js` | `/history/translations/*`<br>`/history/private/translations/*` | 公开与私密历史事件展示层文本编辑及机器翻译。 |
| `profile-review-routes.js` | `GET/POST /api/profiles/:pid/games/:gid/review/*` | 档案名下特定对局复盘点评查询、落盘、显式重试与多语言展示。 |
