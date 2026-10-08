# 共享模块迁移的跨端权限缺口

任务：TASK-20261008-002，关联 TASK-20261008-003。文档：ISS-20261008-002 v1.0。日期：2026-10-08，Asia/Shanghai。上报方：计划方。状态：等待用户裁决；未实施迁移。

## 1 问题和影响

这是计划方在 RMP 逐文件映射时发现的**原计划边界遗漏**，不是认定施工方新造成了产品故障。

两份已批准 PLN 要求重组 `web/shared` 和页面模块；前端 PLN §1 同时只允许前端调整后端 `src/static.js` 的静态加载／CSP，不允许其他后端文件改动。但后端当前直接 require 五个前端共享模块。前端迁移后，需要同步这些调用位置，否则可能出现 MODULE_NOT_FOUND、错误回退或 Node／浏览器结果不一致。

仅更新 HTML、SW 和静态资源路由不能修复 Node 的文件引用。永久保留大量旧路径转发文件也不符合本周期临时桥接删除及目录密度要求，不能拿它自动替代裁决。

影响级别：施工方案阻断，尚未因本次操作导致运行故障。需要明确前端串行阶段的最小后端路径调整权限；不是重新讨论云账号、技术栈或玩法。

## 2 已确认的源码证据

核对基线：`f986084` 加继承工作区。下表路径是迁移前路径，实际开工需再核对；行号随施工变化。

| 前端共享模块 | 已确认的后端调用者 |
|---|---|
| `web/ai-cast.js` | `src/names.js`、`src/ai/personalities.js`、`src/ai/system-en.js`、`src/api/routes/system-routes.js` |
| `web/shared/content-locale.js` | `src/ai/coach-en.js`、`src/ai/context-facts.js`、`src/ai/context-snapshot.js`、`src/ai/system-en.js`、`src/profiles/public-history.js` |
| `web/shared/locale-state.js` | `src/profiles/store.js`、`src/profiles/transfer.js`、`src/engine/game-init.js`、`src/ai/journal.js`、`src/api/common/game-route-dispatcher.js`，以及 API routes 内 creation-helpers、creation-routes、game-crud-routes、game-runtime-routes、profile-stats-routes、profile-transfer-routes |
| `web/shared/game-locale.js` | `src/ai/coach-en.js`、`src/engine/render.js`、`src/profiles/private-displays.js`、`src/profiles/private-history.js`、`src/profiles/public-history.js` |
| `web/shared/stats-bucket.js` | `src/engine/game-serialization.js`、`src/api/routes/profile-stats-routes.js` |

只读复现方式：在 `src` 中搜索上述五个文件名的 `require`，核对真实代码而非 README。例如 `store.js:16` 读取 locale-state 的 normalizePrefs／DEFAULT_PREFS；`game-serialization.js:167` 读取 stats-bucket 的 isTerminated；`system-en.js:4–5` 读取 content-locale／ai-cast。

这些模块目前具有 Node 调用者，不应按“只是浏览器文件”自由加入 DOM 依赖。静态检索仅证明以上直接引用，不声称覆盖所有动态或间接消费者；施工仍须有 Node 与浏览器合同测试。

## 3 已采取的保全与暂停范围

- 只读取文件、导出提示及依赖线索，没有运行项目模块或移动源码。
- 保留批准版本，另记 DEC，不改写既有 PLN。
- 暂停本轮 RMP／CHK 定稿；不在未裁决状态给受影响迁移步骤标记可开工。
- 本线程不实施业务代码、不打包、不推送；不把工作区其他施工者生成的 B0 文件纳入本次提交。
- 没有向其他 agent 发停工指令，不声称其已停止；请用户按自身协作安排转交此问题。

并发协作说明：上报期间观察到其他施工者在同一后端分支完成 `ea1e5f1`（B0 继承基线）及 `19370b8`（B1 HTTP 失败反例），并生成了后端 RMP／CHK。本线程不覆盖这些文件或验收它们；其中引用边界应在本问题裁决后协调更新。以上提交不是本线程的施工成果，不从提交标题推导业务已修复。审批记录独立保存，避免把其他施工者的状态表覆盖回“未开工”。

## 4 需要裁决的选项

推荐：批准 [CHG-20261008-002](CHG-20261008-002-import-path-scope-v1.0.md)，允许前端在迁移这五个模块时，同一提交内同步修改列明的后端引用路径及对应测试；保持所有导出、业务、数据和权限语义不变。后端先交付调用者映射，前端仍在后端验收后串行进行。

备选：暂停这些模块迁移，保留旧路径，另行批准明确的结构例外及后续清理任务。该选项会留下本周期结构债务，不能由施工方自行选择后称技术债全部清零。

不推荐：为躲避文件权限造双份实现、永久转发层，或静默改后端代码后补手续。

恢复条件：用户明确选择，记录 DEC；如采纳推荐方案，产生仅修改边界条款的 PLN v1.1 并清楚列明承接批准范围，随后完成 RMP／CHK。本文不是变更批准，也不是新的产品验收报告。
