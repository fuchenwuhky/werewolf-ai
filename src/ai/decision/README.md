# Typed Decision Modules & Shadow Evaluation (`src/ai/decision`)

## 1. 概述 (Overview)
`src/ai/decision` 是 Werewolf AI 的类型化决策支持与影子评估系统（升级计划 EXP01）。该模块旨在利用当前大语言模型与游戏引擎的合法动作契约，提供高内聚、低耦合、单一职责的决策辅助子系统，同时支持离线/在线影子实验评估（Shadow Evaluation），在不侵入或破坏主状态机的前提下量化测试新型决策策略与实验模型。

---

## 2. 目录文件结构 (Directory Structure)

```
src/ai/decision/
├── evidence-ranker.js      # 证据相关性排序模块 (Evidence Relevance Ranking)
├── candidate-selector.js   # 合法行动候选选择器 (Legal Action Candidate Selection)
├── budget-escalator.js     # 思考预算升级推荐器 (Budget Escalation Recommendation)
├── shadow-adapter.js       # 影子实验适配器 (Shadow Experiment Adapter)
├── index.js                # 模块统一对外导出入口
└── README.md               # 本节点说明文档
```

---

## 3. 核心模块与职责分工 (Module Responsibilities)

### 3.1 证据相关性排序器 (`evidence-ranker.js`)
- **适用阶段**：白天发言 (`day_speech`)、放逐投票 (`vote`)、夜间行动 (`night_action`)、PK 演说 (`pk_speech`)。
- **输入特征**：
  - `events`：当前视角下可见的游戏历史事件流。
  - `context`：包含自身座位、身份、关注的目标候选人集合、对局当前天数。
- **排序模型**：
  - **时间衰减因子**：通过指数衰减函数 $W = \text{decayFactor}^{\Delta \text{day}}$ 弱化远期陈旧事件。
  - **语义关联分**：对针对自身/目标候选人的动作赋予额外加分（查验、放逐、投票、袭击）。
- **保底退化机制**：若输入异常或数据稀疏，优雅回退至按时间倒序排列的最新事件列表。

### 3.2 合法行动候选选择器 (`candidate-selector.js`)
- **适用阶段**：全量行动决策点（狼刀、投票、查验、解药、毒药、守卫、开枪、决斗等）。
- **输入特征**：
  - `task`：当前动作任务标识。
  - `candidates`：引擎计算给出的合法候选人数组。
  - `allowNone`：是否允许 0（弃票 / 空刀 / 不使用技能）。
  - `proposedTarget`：AI 提议的目标（可选）。
  - `preferences`：偏好与回避名单、怀疑度分值映射表。
- **保证不变量**：
  - 杜绝越界目标：非候选人绝对无法穿透该选择器。
  - 确定性保底：当 AI 输出非法时，自动基于策略偏好和座位号升序确定性回退至最优合法选项，保证游戏继续顺畅推进。

### 3.3 思考预算升级推荐器 (`budget-escalator.js`)
- **适用阶段**：所有 AI 决策的调度前置环节。
- **评估维度**：
  - **局势紧迫度 (`assessTensionLevel`)**：存活人数 $\le 5$ 且天数 $\ge 2$ 的赛点局评为 `critical`；PK 轮或首日关键警长选拔评为 `tense`。
  - **怀疑度分歧 (`assessSuspicionControversy`)**：最高嫌疑的前两名分差 $\le 0.15$ 时标记为高度争议两难局面。
- **推荐策略**：将基线 effort 梯度提升 1~2 档（`minimal` $\to$ `low` $\to$ `medium` $\to$ `high` $\to$ `max`），并自适应调整最大 Token 预算。

### 3.4 影子实验适配器 (`shadow-adapter.js`)
- **设计哲学**：
  - **状态机绝对隔离**：影子评估完全以受控的异步/并行模式运行，其返回结果绝不直接变更或注入引擎内部状态。
  - **零阻塞与超时熔断**：影子调用自带毫秒级超时定时器，一旦超时或抛错自动降级，主对局流程毫发无损。
  - **全维度指标对齐**：记录并计算合法率（Legality Rate）、主影子决策一致率（Parity Rate）、平均耗时对比（Latency Delta）与 Token 消耗。
  - **中英双语对齐验证**：完整支持 `zh-CN` 与 `en-US` 语境下的决策回环。
