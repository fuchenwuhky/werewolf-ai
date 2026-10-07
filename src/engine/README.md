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
├── README.md              # [当前文档] 游戏引擎架构说明文档
├── game.js                # Game 聚合根实体：维护对局状态、玩家列表、事件流水与快照序列化
├── flow.js                # 对局流程状态机控制器：夜晚行动、警长竞选、天亮结算、白天发言、放逐投票
├── roles.js               # 角色元数据与板型定义（17 个完整角色、11 个官方/项目板型）
├── rules.js               # 规则配置合并与描述解析器（DEFAULT_RULES, nightOrder, describeRules）
├── ruleset.js             # 规则集版本管理与指纹计算
├── damage.js              # 夜晚综合结算：同守同救奶穿、毒杀免疫、梦游机制、殉情连锁与开枪判定
├── claims.js              # 白天发言中的身份/查验宣称正文扫描与账本归并
├── visibility.js          # 事件类型可见性字典与隔离过滤器（visibleEvents）
├── score.js               # 赛后表现量化评分系统（MVP 评定、投票准确率、关键技能贡献分）
├── review.js              # 事实提取器：提炼整局关键事件与人类视角事实，供给 AI 复盘教练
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
| `flow.js` | 对局各阶段推进状态机，协调夜晚步骤、警长竞选、发言轮次与秘密加权投票 | `runGame(game, opts)`, `validatePayload` |
| `roles.js` | 注册所有角色静态属性（阵营、类别、技能阶段）与 12 人板型配比清单 | `ROLES`, `BOARDS`, `validateBoard` |
| `rules.js` | 校验并合并房间自定义规则选项，按当前板型角色过滤夜晚行动顺序 | `DEFAULT_RULES`, `mergeRules`, `describeRules` |
| `damage.js` | 仲裁夜晚各角色技能交汇后的最终死亡名单，处理女巫自救限制与摄梦/魅惑连锁 | `resolveNightDamage`, `triggersCharm` |
| `claims.js` | 从自然语言发言中扫描身份宣称（自认、报金水、查杀、报药等）并沉淀为公开账本 | `claimScan`, `mergeClaims` |
| `visibility.js` | 声明每个系统/玩家事件的可见受众，杜绝秘密信息串号 | `EVENT_VISIBILITY`, `visibleEvents` |
| `score.js` | 基于胜负结果、查验命中率、解药救人价值、投票准确率等多维度计算终局评分 | `computeScores(game)` |
| `review.js` | 格式化整局事实证据时间线，提取胜负归属与人类座位关键转折点 | `reviewFacts`, `humanSeatOf` |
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
