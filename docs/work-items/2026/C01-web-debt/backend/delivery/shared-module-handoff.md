# 前端共享模块交接说明（BE-X01 基线）

| 文档属性 | 内容 |
|---|---|
| 任务／文档 | TASK-20261008-002／后端交付件 `shared-module-handoff.md`（BE-X01 阶段） |
| 日期、角色 | 2026-10-08，Asia/Shanghai；施工方（后端） |
| 状态 | **BE-X01 基线已交**；BE-X02（随 B3／B4 每次消费者迁移）与 BE-X03（最终重扫与交接）未完成 |
| 依据 | [PLN v1.1 §1／§10](../planning/PLN-20261008-002-backend-v1.1.md)、[RMP 共享模块交接增补](../planning/RMP-20261008-002-shared-import-addendum-v1.0.md)、[DEC-20261008-002-import-path-scope](../issues/DEC-20261008-002-import-path-scope-v1.0.md)、[ISS-20261008-002](../issues/ISS-20261008-002-shared-module-boundary-v1.0.md) |
| 受测源码 | 见本文末尾「交接 SHA」小节 |

## 1 边界（本阶段只读，不改 web）

后端**直接 `require`** 五个前端共享模块。本阶段只做**只读复核与基线记录**：

- **不移动、不修改** `web/**` 下这五个模块本身（属前端主责）；
- 不新增动态路径兜底、不吞加载错误、不做双份实现、不留永久转发层；
- 后端侧只调整**自己文件里指向这五个模块的相对路径**，取用的导出名与返回形状保持不变。

## 2 五个模块与 Node 导出快照（`window`／`document` 均不存在时实测）

| 模块（旧路径） | Node 加载 | 导出数 | 导出快照（字典序） |
|---|---|---|---|
| `web/ai-cast.js` | OK | 16 | `COPY, ENGLISH, NAMES, NAMES_EN, OTHER_NAMES_EN, PORTRAITS, assignPortraits, bindNavigation, createSetupRoster, decorate, displayName, displayProfile, namePool, persona, profileForName, referenceUrl` |
| `web/shared/content-locale.js` | OK | 15 | `BOARDS_EN, PHASES_EN, ROLES_EN, ROLE_COPY_EN, RULES_EN, STRATEGIES_EN, board, boardCaption, composition, date, phase, role, roleName, rule, strategy` |
| `web/shared/locale-state.js` | OK | 9 | `AUDIO_DEFAULTS, DEFAULT_PREFS, LOCALES, audioPreferences, createProfileLocaleController, detectLocale, normalizeLocale, normalizePrefs, profileLocales` |
| `web/shared/game-locale.js` | OK | 33 | `CAUSE_EN, COPY, NIGHT_EN, ROLE_SHORT_EN, SCORE_EN, SYSTEM_EN, TARGET_EN, TARGET_ZH, TASK_EN, TASK_ZH, dictionary, event, legacySystem, nightSequence, nightStep, pauseNotice, phaseHeader, phaseTitle, playerName, reason, reviewReason, reviewText, scoreDetail, seatName, short, sourceText, t, targets, task, validEnglishDisplay, winner, witchAntidoteUsable, witchSelfSaveBlocked` |
| `web/shared/stats-bucket.js` | OK | 10 | `BUCKETS, BUCKET_CN, bucketOf, factionOf, formatAggregate, isJudged, isTerminated, rateText, resultKey, summarize` |

结论：五个模块都能在**无 `window`／`document`** 的 Node 下加载，且导出集合已冻结为快照
（`test/shared-module-handoff-contract.test.js` 逐字核对）。前端迁移时**不得**改变这些导出名与返回形状。

## 3 消费者交接表（BE-X01 基线 ＋ BE-X02 回填：27 处引用，23 个不同后端文件）

一行只描述一个**真实消费者**（不写「src 全部」）。`消费者交接路径` 一列由 **BE-X02** 随每次消费者迁移
回填：目前是 STEP-011（`src/api` 分层）后的真实路径，其余未迁移的消费者仍等于迁移前路径。

| 模块（旧路径） | 消费者（迁移前路径） | 消费者交接路径（BE-X02 已回填） | 使用的导出 |
|---|---|---|---|
| `web/ai-cast.js` | `src/ai/agent/names.js` | `src/ai/agent/persona/names.js` | `NAMES` |
| `web/ai-cast.js` | `src/ai/personalities.js` | `src/ai/agent/persona/personalities.js` | `profileForName` |
| `web/ai-cast.js` | `src/ai/system-en.js` | `src/ai/agent/prompts/system-en.js` | `整模块` |
| `web/ai-cast.js` | `src/api/routes/system-routes.js` | `src/api/domains/configuration/system-routes.js` | `displayName` |
| `web/shared/content-locale.js` | `src/ai/coach-en.js` | `src/ai/agent/persona/coach-en.js` | `整模块` |
| `web/shared/content-locale.js` | `src/ai/system-en.js` | `src/ai/agent/prompts/system-en.js` | `整模块` |
| `web/shared/content-locale.js` | `src/ai/context-facts.js` | `src/ai/context/context-facts.js` | `整模块` |
| `web/shared/content-locale.js` | `src/ai/context-snapshot.js` | `src/ai/context/context-snapshot.js` | `整模块` |
| `web/shared/content-locale.js` | `src/profiles/public-history.js` | `src/profiles/display/public-history.js` | `整模块` |
| `web/shared/game-locale.js` | `src/ai/coach-en.js` | `src/ai/agent/persona/coach-en.js` | `整模块` |
| `web/shared/game-locale.js` | `src/engine/render.js` | `src/engine/render/render.js` | `整模块` |
| `web/shared/game-locale.js` | `src/profiles/private-displays.js` | `src/profiles/display/private-displays.js` | `整模块` |
| `web/shared/game-locale.js` | `src/profiles/private-history.js` | `src/profiles/display/private-history.js` | `整模块` |
| `web/shared/game-locale.js` | `src/profiles/public-history.js` | `src/profiles/display/public-history.js` | `整模块` |
| `web/shared/locale-state.js` | `src/ai/journal.js` | `src/ai/context/journal.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/creation-helpers.js` | `src/api/domains/games/creation/creation-helpers.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/creation-routes.js` | `src/api/domains/games/creation/creation-routes.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/game-crud-routes.js` | `src/api/domains/games/play/game-crud-routes.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/game-runtime-routes.js` | `src/api/domains/games/play/game-runtime-routes.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/profile-stats-routes.js` | `src/api/domains/profiles/profile-stats-routes.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/routes/profile-transfer-routes.js` | `src/api/domains/profiles/profile-transfer-routes.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/api/common/game-route-dispatcher.js` | `src/api/routing/game-route-dispatcher.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/engine/game-init.js` | `src/engine/game/game-init.js` | `normalizeLocale` |
| `web/shared/locale-state.js` | `src/profiles/store.js` | `src/profiles/catalog/store.js` | `normalizePrefs／DEFAULT_PREFS` |
| `web/shared/locale-state.js` | `src/profiles/transfer.js` | `src/profiles/transfer/transfer.js` | `normalizeLocale` |
| `web/shared/stats-bucket.js` | `src/api/routes/profile-stats-routes.js` | `src/api/domains/profiles/profile-stats-routes.js` | `bucketOf／isTerminated` |
| `web/shared/stats-bucket.js` | `src/engine/game-serialization.js` | `src/engine/game/game-serialization.js` | `isTerminated` |

> 该表**由机器核对**：`test/shared-module-handoff-contract.test.js` 逐行验证「交接路径的文件存在、
> 该行的 require 目标确实等于该行的模块路径」，并核对表格行数等于全仓真实引用数——表一旦过期就判红，
> 不靠人工同步。

## 4 调用／数据合同（迁移时必须保持）

| 模块 | 合同要点 |
|---|---|
| `web/ai-cast.js` | 纯数据与纯函数（名称池、头像映射、英文显示名）；无 IO、无状态。`NAMES`／`NAMES_EN` 是**共享常量对象**，调用方不得就地改写 |
| `web/shared/content-locale.js` | 英文文案投影（板型／角色／规则／策略），按 `contentLocale` 取用；**不覆盖原文**，只提供副本 |
| `web/shared/locale-state.js` | 档案语言偏好归一（`normalizePrefs`／`DEFAULT_PREFS`／`normalizeLocale`）与语言状态机；`DEFAULT_PREFS` 是默认值真值，改它等于改存档语义 |
| `web/shared/game-locale.js` | 对局事件／阶段／结算的显示投影（`t`／`event`／`phaseTitle` 等）；纯投影，不改写事件事实 |
| `web/shared/stats-bucket.js` | 统计分桶与终局判定（`bucketOf`／`isTerminated`／`summarize`）；`isTerminated` 决定"该局是否计入统计"，语义变化会影响历史统计 |

**共同约束**：同步纯函数；无网络；无 `window`／`document` 依赖；不写盘；默认值与返回形状不变。

## 5 回归入口

| 层次 | 入口 |
|---|---|
| 五模块的 Node 加载与导出快照 | `node --test test/shared-module-handoff-contract.test.js` |
| 表格与真实引用一致性（防表过期） | 同上 |
| 语言／档案偏好回归 | `npm run i18n:check`、`node --test test/profiles-api.test.js test/pace.test.js` |
| 历史显示／统计回归 | `node --test test/history-displays.test.js test/private-displays.test.js` |
| 人物名与英文显示 | `node --test test/system-prompt-english.test.js test/content-locale-game.test.js` |
| 全量 | `npm run gate`（含 `npm run coverage`） |

## 6 交接 SHA

| 阶段 | 提交 | 说明 |
|---|---|---|
| BE-X01 基线 | 本文件所在提交（见 CHK 增补清单回填） | 27 处引用／23 个消费者文件；导出快照 |
| BE-X02 | 随 STEP-011／012／014／015 的每次消费者迁移回填 | 迁移后路径与回归结果 |
| BE-X03 | B6 交接提交 | 最终重扫、最终导出快照、前端可直接使用的交接路径 |

**前端注意**：本阶段后端**没有**提前指向尚不存在的目标路径——「拟去向」只是目录级计划。
前端迁移这五个模块时，按已批准的 [DEC-20261008-002-import-path-scope](../issues/DEC-20261008-002-import-path-scope-v1.0.md)
可在**同一可运行提交**内同步本表列出的后端消费者引用路径与对应测试，但**不得改后端业务逻辑**。
