# 游戏逻辑与规则引擎 (src/engine/)

`src/engine/` 目录承载 Werewolf AI 的核心游戏状态机与规则仲裁逻辑。它是一个**完全独立、无外部依赖、可确定性回放**的纯计算逻辑层。

---

## 1. 架构定位与设计哲学

- **无 AI 依赖（AI-Agnostic）**：引擎本身对 LLM 或 Agent 概念完全解耦。所有玩家操作通过统一的 `askValidated` 契约抽象（人类玩家挂起为 pending 异步等待，AI 玩家由外部注入的 `agentFactory` 驱动），使引擎能在秒级内执行成百上千局纯 Mock 自动化测试。
- **确定性断点重放（Deterministic Replay）**：引擎中的伪随机种子全部由 `src/engine/rng.js` 提供，杜绝一切全局 `Math.random()` 调用。基于固定种子和玩家输入序列，任意对局在任何平台都能实现逐字节一模一样的重现。
- **Fail-Closed 视野隔离（Fail-Closed Visibility）**：引擎产生的每项事件都在 `src/engine/visibility.js` 中严格注册可见性范围（`public`, `private`, `wolf`, `god`）。未显式登记的新事件直接触发门禁拦截，杜绝私密信息向客户端或 AI 上下文泄露。

---

## 2. 树状功能结构

```
src/engine/
├── game.js                # Game 聚合根实体：生命周期协调、事件发射与操作交互
├── game-init.js           # 游戏实例初始化装配与随机角色发牌
├── game-serialization.js  # 存档快照序列化、断点锚点拍摄与实例恢复
├── game-live.js           # 多通道流式直播打字缓冲与状态追踪
├── game-queries.js        # 玩家阵营、可见队友、夜晚狼刀主体与胜负判定查询
├── game-memory.js         # 日切边界 AI 记忆整理与反思调度屏障
├── flow.js                # 对局主循环驱动调度器：主推进循环、断点恢复与僵局护栏结算
├── flow-validate.js       # 任务输入校验器：玩家行动载荷格式校验与发言超长截断留痕
├── flow-ask.js            # 决策询问网关：人机统一决策入口、重试降级与发言宣称广播
├── flow-death.js          # 死亡结算中心：出局状态变更、警徽移交、开枪触发与黎明宣告
├── flow-night.js          # 夜晚行动执行器：神职角色行动、波次依赖并发与跨夜状态更新
├── flow-night-wolf.js     # 狼人夜间频道：多轮讨论、指刀投票广播与狼王平票加权
├── flow-sheriff.js        # 警长竞选状态机：上警报名、竞选发言退水与警下平票PK
├── flow-day.js            # 白天发言流：顺逆时针发言序列、随时自爆与骑士决斗状态机
├── flow-vote.js           # 投票放逐结算：秘密加权投票、乌鸦诅咒加权、平票PK与放逐
├── roles.js               # 角色元数据与能力配置定义（17 个完整角色、阵营分类与技能阶段声明）
├── boards.js              # 官方与项目预设板型清单及证据状态注入（11 套预设板型配比）
├── rules.js               # 规则配置合并与描述解析器（DEFAULT_RULES, nightOrder, describeRules）
├── ruleset.js             # 规则集版本管理与指纹计算
├── damage.js              # 夜晚综合结算：同守同救奶穿、毒杀免疫、梦游机制、殉情连锁与开枪判定
├── claims.js              # 白天发言中的身份/查验宣称正文扫描与账本归并
├── visibility.js          # 事件类型可见性字典与隔离过滤器（visibleEvents）
├── score.js               # 赛后表现量化评分系统（MVP 评定、投票准确率、关键技能贡献分）
├── review.js              # 事实提取器：提炼整局关键事件与人类视角事实，供给 AI 复盘教练
├── review-assessment.js   # 局后得失评估器：客观评估各角色技能动作成效、生成高光/失误与转折点
├── render.js              # 公开事件与阶段标签的纯文本渲染格式化器
├── rng.js                 # 确定性伪随机数发生器（Mulberry32 算法包装）
├── text.js                # 字符串清理与基础文本处理助手
└── output-language.js     # 语言错误分类与标准映射
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `game.js` | 维护单局全局游戏状态实体，提供事件发射、存盘锚点、可见性过滤及玩家状态查询 | `class Game` |
| `game-init.js` | 对局参数校验装配、随机种子注入与发牌逻辑 | `initGameInstance`, `dealGameRoles` |
| `game-serialization.js` | 存档 JSON 序列化、深拷贝断点锚点拍摄与对局实例恢复重建 | `serializeGame`, `markAnchorSnapshot`, `deserializeGame` |
| `game-live.js` | 多 Key 并发流式直播缓冲、打字增量累加与视角过滤 | `beginLiveEntry`, `updateLiveEntry`, `getLiveForViewer` |
| `game-queries.js` | 阵营折叠（good/wolf）、可见队友计算、夜晚狼刀主体与屠边胜负判定 | `getMatesOf`, `getCategoryOf`, `checkGameWin` |
| `game-memory.js` | 日切反思调度、存活 AI 批量整理与重放确定性等待屏障 | `scheduleGameReflection`, `waitGameReflection` |
| `flow.js` | 对局主循环推进协调器，管理整局推进阶段、僵局护栏与断点恢复 | `runGame(game, opts)` |
| `flow-validate.js` | 任务行动载荷校验器、发言超长截断与各行动格式白名单 | `validatePayload`, `clipSpeech` |
| `flow-ask.js` | 统一询问网关（人机并行/串行）、校验重试降级与发言宣称广播 | `askValidated`, `emitSpeech` |
| `flow-death.js` | 死亡状态变更、遗言广播、警徽移交、开枪队列与黎明公布 | `settleDeath`, `processShots`, `dawnPhase`, `advanceStaleDays` |
| `flow-night.js` | 夜晚神职与特殊角色行动、依赖波次并发调度与伤害汇总落定 | `nightPhase`, `resolveNightDeaths`, `runNightWaves` |
| `flow-night-wolf.js` | 狼人夜间多轮讨论、指刀投票广播与狼王平票加权计票 | `conductWolfDiscussion`, `conductWolfKillVoting`, `wolfStep`, `tallyWolfKill` |
| `flow-sheriff.js` | 警长竞选全生命周期：报名、竞选发言退水、警下投票与平票PK | `electionPhase`, `collectSheriffCandidates`, `firstNightElection` |
| `flow-day.js` | 白天发言顺逆时针序列构建、白天发言、随时自爆与骑士决斗 | `speechPhase`, `buildSpeechOrder`, `handleExplode`, `handleDuel` |
| `flow-vote.js` | 秘密加权投票、乌鸦诅咒加权、平票PK发言与放逐出局结算 | `votePhase`, `secretVote`, `exile`, `tallyBallots` |
| `roles.js` | 注册所有角色静态属性（阵营、类别、技能阶段）与角色卡牌元数据 | `ROLES`, `ROLE_IDS`, `validateBoard` |
| `boards.js` | 注册 12 人标准/进阶场、10 人速推等预设板型配比与规则扩展 | `BOARDS` |
| `rules.js` | 校验并合并房间自定义规则选项，按当前板型角色过滤夜晚行动顺序 | `DEFAULT_RULES`, `mergeRules`, `describeRules` |
| `damage.js` | 仲裁夜晚各角色技能交汇后的最终死亡名单，处理女巫自救限制与摄梦/魅惑连锁 | `resolveNightDamage`, `triggersCharm` |
| `claims.js` | 从自然语言发言中扫描身份宣称（自认、报金水、查杀、报药等）并沉淀为公开账本 | `claimScan`, `mergeClaims` |
| `visibility.js` | 声明每个系统/玩家事件的可见受众，杜绝秘密信息串号 | `EVENT_VISIBILITY`, `visibleEvents` |
| `score.js` | 基于胜负结果、查验命中率、解药救人价值、投票准确率等多维度计算终局评分 | `computeScores(game)` |
| `review.js` | 格式化整局事实证据时间线，提取胜负归属与人类座位关键转折点 | `reviewFacts`, `humanSeatOf` |
| `review-assessment.js` | 提取事后客观得失评估（投票、解药、毒杀、查验等），生成高光/失误与转折点 | `evaluateAssessments`, `extractTurningPoints` |
| `rng.js` | 提供可指定种子的 32 位可重复伪随机序列算法 | `makeRng(seed)` |

---

## 4. 对局主流程推进时序 (Game Flow Timeline)

```
[初始化 Game]
      ↓
[第1夜: admirerStep(首夜独有) → nightPhase(按板子各角色依次行动)]
      ↓
[第1天亮: dawnPhase(公布死讯，结算翻牌/首夜遗言)]
      ↓
[警长竞选: electionPhase (若开启且未吞徽: 上警报名 → 竞选发言/退水 → 警下投票 → 平票PK)]
      ↓
[白天发言: speechPhase (警长决定发言方向 cw/ccw → 存活玩家顺次发言 → 随时自爆打断)]
      ↓
[放逐投票: votePhase (秘密加权投票 secretVote → 亮票与乌鸦加权 → 平票PK发言 → 放逐出局)]
      ↓
[遗言与离场技能: settleDeath (猎人开枪 / 狼王带人 / 守墓人出局记录)]
      ↓
[胜负仲裁: checkEnd (好人清狼胜 / 狼人屠边胜) → 若未分胜负，进入下一夜]
```
