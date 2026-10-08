# AI 决策与调度系统 (src/ai/)

`src/ai/` 目录实现了 Werewolf AI 的智能体决策大脑与大语言模型通信管道。它集成了**分层记忆架构（Hierarchical Memory）**、**自适应并发调度器（Adaptive Scheduler）**、**双语提示词与决策证据合同（Prompt & Evidence Contract）**以及**决策日志持久化（Decision Journal）**。

---

## 1. 架构定位与核心原则

- **每 Key 单并发严格调度（Per-Key Serial Dispatch）**：商业模型平台普遍具备高频限流（RPM/TPM）。`src/ai/scheduler.js` 统一按 API Key 维护通道队列，即使上层游戏有 11 位 AI 同时投票，也会平滑排队下发，支持自适应降档与探测；
- **分层上下文与缓存前缀稳定（Cache-Prefix-Preserving Context）**：遵循主流大模型 Prompt Caching 原理，将整局不变的 System Prompt、前几日已固化的 L1 纪要放在提示词最前端，易变的高频局面快照放在最末端，大幅降低输入 Token 消耗与首字延迟；
- **确定性决策重放（Journal Determinism）**：`src/ai/journal.js` 记录每次物理 LLM 响应。断点恢复或复盘回放时，若快照与历史完全匹配，直接从 Journal 读出答案，实现 0 额外费用与 100% 确定性复现；
- **无中文泄露保障（Strict Bilingual Integrity）**：所有提示词与 Schema 在英文模式下完全隔离，严防向英文 AI 注入中文字符或规则专有名词。

---

## 2. 树状功能结构

```
src/ai/
├── README.md                      # [当前文档] AI 系统架构说明文档
├── agent.js                       # Agent 实体控制器：持有单玩家会话状态、驱动 decide 决策流与重试降级
├── agent-reflection.js            # 跨天分层记忆维护：日切反思调度、事实骨架降级与节流合并
├── agent-lessons.js               # 局终经验提炼：终局真相提炼跨局教训沉淀入经验池
├── agent-telemetry.js             # 决策遥测统计：延迟指标追踪、TTFT 监控与前缀缓存审计
├── agent-json.js                  # 容错 JSON 提取器：代码块截取与花括号嵌套配对解析
├── llm.js                         # 统一 LLM HTTP 调用网关：处理多 Key 调度、超时降档与请求生命周期
├── llm-attempt.js                 # 单次 HTTP 请求执行器：组装 Payload、审计登记、SSE/JSON 消费与截断处理
├── llm-payload.js                 # 请求体组装与特性拒绝降级：端点规范化、思考参数适配与 Token 用量归一
├── llm-error.js                   # 错误分类与退避计算：区分瞬时限流与致命配额、Retry-After 解析与死连接判定
├── llm-stream.js                  # SSE 流式数据解析器：逐块解析 data 行与增量回调调度
├── scheduler.js                   # 跨通道调度器：每 Key 并发队列调度入口、事件分发与主循环
├── scheduler-keys.js              # Key 泳道对象状态机、AIMD 自适应加减档与坏 Key 隔离
├── scheduler-queue.js             # 调度队列优先级计算、老化防饿死逻辑与执行历史统计
├── context.js                     # 上下文装配器：多层上下文装配、分任务策略映射与全局预算裁剪
├── context-facts.js               # 结构化事实提取器：私密账本解析、每日硬事实脊柱与事实骨架降级
├── context-snapshot.js            # 局面快照生成器：权威实时快照、座位列表、宣称分区与检索线索
├── context-transcript.js          # L2 实录渲染器：可见事件逐字实录与基于完整授权事件的预算裁剪
├── prompts.js                     # 中文任务单指令生成器与指令模板
├── system-prompts.js              # 中文 System Prompt 组装与前缀缓存设计
├── prompts-en.js                  # 英文 System Prompt 与各任务单指令生成器 (English System)
├── system-en.js                   # 英文系统级公共前缀与规则参数生成器
├── schemas.js                     # 结构化输出 JSON Schema 定义与白名单字段过滤
├── strategies.js                  # 推荐打法模版库与警徽流策略注入 (52 项官方策略)
├── memory.js                      # 关键记忆检索器（基于向量模拟与规则权重的相关记忆提取）
├── journal.js                     # 决策日志持久化存储 (DecisionJournal, 支持冷重放命中)
├── effort.js                      # 动态推理深度与输出上限映射 (reasoning_effort: low/medium/high)
├── personalities.js               # 24 位 AI 预置人物性格库与风格注入器
├── pricing.js                     # 模型计费估算器（输入/输出/推理 Token 定价计算）
├── probe.js                       # 多并发能力实时探测探针（小流量并发探测）
├── experience.js                  # 跨局经验教训持久化与角色经验池
├── decision-evidence.js           # 决策证据合同（统一解析公开发言与私密线索编号）
├── device-ledger.js               # 设备级跨任务物理 Token 消耗账本主入口
├── device-ledger-state.js         # 设备账本状态结构定义、有效性校验与用量归集
├── device-ledger-store.js         # 设备账本带 SHA-256 原子文件存储与崩溃恢复
├── request-ledger.js              # 单局每次请求的物理网络交互审计账本
├── tokens.js                      # 零依赖本地轻量 Token 估算器
├── coach.js                       # 赛后教练：生成中文全场复盘点评与关键失误分析
├── coach-en.js                    # 赛后教练：生成英文全场复盘点评
├── speech-guard.js                # 发言质量守护与反套话审查器
├── spotlight.js                   # 提示词防注入隔离围栏 (Spotlighting 校验码机制)
├── stream.js                      # 增量文本提取器 (extractLiveText, 实时打字机动画)
└── decision/                      # 类型化决策与影子实验模块 (EXP01)
    ├── evidence-ranker.js         # 证据相关性量化排序模块
    ├── candidate-selector.js      # 合法行动候选选择与保底器
    ├── budget-escalator.js        # 思考预算升级推荐器
    ├── shadow-adapter.js          # 影子实验适配器 (Jev Shadow Evaluation)
    ├── index.js                   # 决策子系统统一导出
    └── README.md                  # 决策子系统专属说明文档
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `agent.js` | 智能体生命周期聚合根，负责组织提示词、调用 LLM、校验返回格式与自愈降级 | `class Agent`, `makeAgentFactory`, `extractJson` |
| `agent-reflection.js` | 跨天反思调度、低信息日节流合并、事实骨架降级与怀疑度更新 | `scheduleReflection`, `ensureDigests`, `reflectDay` |
| `agent-lessons.js` | 终局经验提炼沉淀至跨局经验池 | `generateLessons` |
| `agent-telemetry.js` | 决策用量统计、TTFT/延迟指标监控与前缀缓存命中审计 | `recordDecisionTelemetry` |
| `agent-json.js` | 混合输出中的容错 JSON 提取与花括号匹配 | `extractJson` |
| `llm.js` | 底层与 OpenAI 兼容接口通信的唯一网关，承载统一重试、超时中断与用量统计 | `chatCompletion`, `testConnection`, `currentStreamMode` |
| `llm-attempt.js` | 单次 HTTP 请求执行器，负责 Payload 序列化、审计生命周期与响应消费 | `performAttempt` |
| `llm-payload.js` | 请求端点构造、思考模型降档、特性拒绝降级与 Token 用量归一化 | `buildEndpoint`, `applyEffort`, `rejectedFeature`, `handleProtocolDowngrade`, `normalizeUsage` |
| `llm-error.js` | 服务商错误分类（区分瞬时重试与致命配额）、Retry-After 与平方退避计算 | `classifyFailure`, `parseBusinessError`, `backoffMs`, `isStaleSocketError` |
| `llm-stream.js` | SSE 流式增量数据消费与实时回调分发 | `consumeSse` |
| `scheduler.js` | 跨通道调度器总入口，管理每 Key 并发队列与主调度泵循环 | `LlmScheduler`, `scheduler` |
| `scheduler-keys.js` | Key 泳道对象状态机、AIMD 加减档与坏 Key 隔离 | `createKeySlot`, `applySuccess`, `applyRateLimited` |
| `scheduler-queue.js` | 任务优先级老化、防饿死队列出队与耗时统计快照 | `takeNextTask`, `formatSchedulerSnapshot` |
| `context.js` | 将游戏实时事实切片装配为 Agent 的多层上下文，并在超预算时安全截断 | `assemble`, `assembleParts`, `trimToBudget`, `taskEffort`, `taskModel` |
| `context-facts.js` | 玩家私密事实解析、不可裁剪的每日硬事实脊柱与反思降级骨架 | `privateLedger`, `daySpine`, `dayFacts`, `skeletonDigest` |
| `context-snapshot.js` | 实时权威快照渲染、座位状态汇总、隔离公开宣称与任务检索线索 | `renderSnapshot`, `renderSeatsSummary`, `renderClaimsSection`, `memoryQuery` |
| `context-transcript.js` | L2 可见事件实录渲染与基于完整事件的边界敏感预算裁剪 | `renderTranscript`, `trimTranscript` |
| `prompts.js` | 根据任务类型组装单次调用指令与输出要求 | `taskInstruction`, `formatCandidateList` |
| `system-prompts.js` | 组装整局不变的前缀缓存 System Prompt | `buildSystemPrompt` |
| `prompts-en.js` | 针对英文玩家组装严格无中文泄露的高质量提示词 | `English.task`, `English.personal` |
| `schemas.js` | 为各行动任务（投票/用药/发言/警徽）提供严格规范的 JSON 输出定义 | `SCHEMAS`, `repairJson` |
| `strategies.js` | 提供标准对局打法卡片（如悍跳狼、好人榜、倒勾狼、警徽流）供 AI 参考 | `STRATEGY_TEMPLATES`, `badgeHoldFor` |
| `device-ledger.js` | 设备级跨任务物理 Token 消耗账本主入口 | `DeviceUsageLedger`, `accountingForDevice` |
| `device-ledger-state.js` | 设备账本状态机定义、有效性断言与 Token 用量归集累加 | `initial`, `valid`, `accumulateTokens` |
| `device-ledger-store.js` | 设备账本基于 SHA-256 校验和原子落盘与崩溃恢复 | `DeviceLedgerStore` |
| `journal.js` | 记录对局决策的磁盘答案快照，实现相同快照下的 0 费用回放 | `DecisionJournal` |
| `effort.js` | 按任务类型动态调整思考模型参数，将结构化小任务压低至 low 档降低延迟 | `taskEffort`, `taskMaxTokens` |
| `coach.js` | 终局后以全局上帝视角评估人类玩家的站边、发言与关键决策表现 | `generateCoachReview` |
| `stream.js` | 从不完整的流式 JSON 片段中平滑提取 `text` 字段供前端实时展现 | `extractLiveText` |

---

## 4. 上下文组装时序与缓存分层 (Context Architecture)

```
[System Prompt] (整局不变缓存前缀: 规则常识 + 玩家身份 + 阵营铁律 + 推荐打法 + 跨局经验)
      ↓
[L1 纪要层] (过去每天的反思纪要 digestsText: 昨天及以前的怀疑度表与推理总结)
      ↓
[L2 实录层] (近 1~2 天的可见事件 transcript: 公开发言、系统公告、投票流水)
      ↓
[局面快照 Snapshot] (代码计算的权威硬事实: 存活玩家、警长、当前轮次、私密线索清单)
      ↓
[任务指令 Task] (本轮决策要求与 JSON 输出 Schema: 目标候选座位、自爆/退水可用性)
```
