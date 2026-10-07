# Werewolf AI — 后端核心架构说明 (src/)

`src/` 目录包含 Werewolf AI 的全部服务端与运行时逻辑。本项目严格遵循**运行时零依赖（Zero Runtime npm Dependencies）**原则，仅依赖 Node.js 内建模块（`node:http`, `node:fs`, `node:crypto`, `node:path` 等）。

---

## 1. 目录定位与职责划分

`src/` 负责承载以下四个核心层级：
1. **网络与接口层 (`src/api.js`, `src/static.js`, `src/auth.js`)**：HTTP REST API 路由编排、静态文件伺服（带 CSP 白名单保护）、LAN 局域网配对授权与跨域安全校验。
2. **游戏规则与模拟引擎 (`src/engine/`)**：纯函数/状态机对局推进、夜晚行动结算、投票与放逐、伤害连锁反应与胜负判定。严禁依赖 AI 层，保证完全可确定性测试与断点重放。
3. **AI 决策与推理层 (`src/ai/`)**：提示词构造（Bilingual Prompting）、上下文预算窗口控制（Context Budgeting）、多 Key 调度器（Scheduler）、证据链合同（Decision Evidence）与 LLM 调用网关。
4. **数据与持久化层 (`src/profiles/`, `src/annotations/`, `src/reviews/`, `src/translations/`)**：用户档案、个性化头像、局内笔记、局后 AI 复盘点评与异步双语翻译队列。

---

## 2. 树状功能结构

```
src/
├── README.md                      # [当前文档] 后端核心架构说明
├── api.js                         # REST API 总入口与域分发器（Meta/Config/Device/Creation/Profile/Translation/Game）
├── auth.js                        # 局域网管理配对码与会话生命周期管理 (AuthManager)
├── config.js                      # 系统与模型配置管理器 (ConfigManager, 节奏档位与多Key解析)
├── decision-history.js            # 决策审计与历史记录助手
├── errors.js                      # 标准业务错误类型定义 (ForceEnded, GamePaused 等)
├── game-creation.js               # 幂等建局请求存储与状态机 (GameCreationStore)
├── http-error.js                  # HTTP 错误封装与状态码映射 (HttpError)
├── log.js                         # 结构化日志记录器与密钥脱敏 (Logger, maskKey)
├── model-connection.js            # 模型连通性测试与指纹管理 (ModelConnection)
├── model-operation.js             # 长耗时模型操作任务生命周期管理器
├── names.js                       # 预置中英文玩家昵称池
├── request-handler.js             # 请求分发与上下文范围追踪
├── request-scope.js               # 异步上下文跟踪 (AsyncLocalStorage 包装)
├── static.js                      # 静态资源 HTTP 服务（内嵌安全 CSP 与 ETag）
├── tmp-files.js                   # 崩溃安全原子临时文件读写与过期回收
│
├── engine/                        # 游戏引擎与规则逻辑层
│   └── README.md                  # 游戏引擎架构说明文档
│
├── ai/                            # AI 决策与调度层
│   └── README.md                  # AI 架构与提示词系统说明文档
│
├── profiles/                      # 本机多档案与玩家数据层
│   └── README.md                  # 档案系统说明文档
│
├── annotations/                   # 私人标注与笔记层
│   └── README.md                  # 私人笔记说明文档
│
├── reviews/                       # 局后复盘与点评层
│   └── README.md                  # 复盘系统说明文档
│
└── translations/                  # 异步多语言翻译层
    └── README.md                  # 翻译流水线说明文档
```

---

## 3. 根目录核心文件单一职责说明

| 文件 | 单一职责说明 | 关键暴露接口 |
|---|---|---|
| `api.js` | REST 接口顶层路由编排与各域功能分发，提供 `createApi` 工厂与 `Api` 类 | `createApi(opts)`, `Api` |
| `auth.js` | 管理 LAN 访问配对码（Pairing Code）、管理令牌签发/吊销与来源校验 | `AuthManager`, `isTrustedOrigin`, `isLoopbackAddress` |
| `config.js` | 管理 `config.json` 磁盘配置、多 Key 掩码过滤、并发通道探测与节奏档位计算 | `Config`, `PACES`, `parseApiKeys`, `resolveChannels` |
| `decision-history.js` | 格式化并记录每轮决策的证据与快照数据 | `decisionHistory` |
| `errors.js` | 定义流程中断标准异常类（如强制结束、主动暂停） | `ForceEnded`, `GamePaused` |
| `game-creation.js` | 记录建局请求的持久化意图，提供崩溃重入与断点对账 | `GameCreationStore` |
| `http-error.js` | 将业务异常转换为结构化 HTTP 响应信封 | `HttpError`, `errorEnvelope` |
| `log.js` | 零依赖控制台/文件双通道日志，内置 API Key 自动掩码脱敏 | `makeGameLogger`, `maskKey` |
| `model-connection.js` | 验证当前模型配置与 URL 连通性，防止密钥地址被恶意篡改 | `ModelConnection`, `fingerprint` |
| `model-operation.js` | 提供单并发下长耗时操作的 AbortSignal 中断与排队 | `ModelOperation` |
| `names.js` | 提供 96+ 名预置的中国古典/西方文学昵称候选池 | `ALL`, `ZH`, `EN` |
| `request-scope.js` | 利用 Node.js `AsyncLocalStorage` 维护调用链上下文信息 | `requestScope` |
| `static.js` | 伺服 `/web/` 前端资源，校验内联脚本 SHA-256 白名单与 HTTP ETag 缓存 | `serveStatic` |
| `tmp-files.js` | 跨平台原子文件保存助手（写入 `.tmp` 后进行原子重命名），清理崩溃残渣 | `tmpPathFor`, `cleanupStaleTmp` |

---

## 4. 架构不变式约束 (Architecture Invariants)

后端所有代码修改必须遵守以下严格门禁：
1. **零运行时 npm 依赖 (`no-runtime-deps`)**：`src/` 内只允许引入相对路径模块或 Node.js 内建模块。
2. **纯粹引擎独立性 (`engine-no-ai`)**：`src/engine/` 为纯游戏逻辑，严禁直接 `require('../ai/...')`，所有智能体均通过 `agentFactory` 接口注入。
3. **确定性随机隔离 (`engine-rng`)**：`src/engine/` 内严禁直接调用 `Math.random()`，所有随机决策必须走注入的 `game.rnd`，保证断点恢复与重放完全一致。
4. **单通道调度不变式 (`llm-must-go-through-scheduler`)**：除 `src/ai/llm.js` 外，任何业务模块不得自行发起 `fetch` 或 `Promise.all` 扇出，统一交由 `scheduler` 调度器队列控制通道流量。
5. **异步无阻塞写入 (`api-no-sync-write`)**：`src/api.js` 中所有对局归档与磁盘保存均采用异步 Promise 机制，严禁同步阻塞主事件循环。
