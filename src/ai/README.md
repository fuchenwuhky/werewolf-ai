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
├── llm.js                         # 统一 LLM HTTP 调用网关：处理超时控制、流式增量提取与错误分类
├── scheduler.js                   # 跨通道调度器：每 Key 单并发队列、自适应速率探测与槽位分配
├── context.js                     # 上下文装配器：构建 L1 纪要、L2 历史实录、局面快照与动态账本
├── prompts.js                     # 中文 System Prompt 与各任务单指令生成器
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
├── device-ledger.js               # 设备级跨任务物理 Token 消耗账本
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
| `agent.js` | 智能体生命周期聚合根，负责组织提示词、调用 LLM、校验返回格式与自愈降级 | `class Agent`, `makeAgentFactory` |
| `llm.js` | 底层与 OpenAI 兼容接口通信的唯一网关，承载统一重试、超时中断与用量统计 | `callLlm`, `testConnection` |
| `scheduler.js` | 管理多 Key 并发槽位，确保单 Key 内部绝对串行，按网络反馈自适应调整并发数 | `defaultScheduler`, `poolSnapshot` |
| `context.js` | 将游戏实时事实切片装配为 Agent 的多层上下文，并在超预算时安全截断 | `assemble`, `assembleParts`, `renderSnapshot` |
| `prompts.js` | 根据玩家身份、队友关系、本局板型和性格组装高质量中文提示词 | `buildSystemPrompt`, `taskInstruction` |
| `prompts-en.js` | 针对英文玩家组装严格无中文泄露的高质量提示词 | `English.task`, `English.personal` |
| `schemas.js` | 为各行动任务（投票/用药/发言/警徽）提供严格规范的 JSON 输出定义 | `SCHEMAS`, `repairJson` |
| `strategies.js` | 提供标准对局打法卡片（如悍跳狼、好人榜、倒勾狼、警徽流）供 AI 参考 | `STRATEGY_TEMPLATES`, `badgeHoldFor` |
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
