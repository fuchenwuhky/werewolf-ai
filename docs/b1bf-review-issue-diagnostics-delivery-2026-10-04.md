# 点评异常诊断与旧点评只读验收

日期：2026-10-04。面向项目所有者和后续施工方。本批补齐手机优先的点评异常提示与安全阅读路径，区分任务记录损坏、存储暂不可读和对局来源变化；不自动重新调用模型，不删除记录，也不将旧点评冒充当前任务的完成结果。整体施工目标继续进行，工作区未重新打包、提交或推送。

## 产品改动

点评存储读取将非法 JSON 明确归为 `REVIEW_JOB_CORRUPT`，文件系统故障归为 `REVIEW_JOB_UNAVAILABLE`；来源不一致保持 `REVIEW_SOURCE_CHANGED`。本局授权 GET 与档案历史 GET 继续返回 503 或 409，增加白名单 `errorCode` 与 `reviewIssue`。鉴权和对局归属检查仍先执行；普通网络错误不被猜成文件损坏。当前进程已知的在途任务不会因自己的临时写入被误报损坏。

异常任务之外，如果独立存档中存在完成点评，服务端核验档案归属、终局状态、点评座位及对局事实哈希，才附带只读旧点评。旧格式仅在锚点保存的事件流也参与一致核验。来源变化、缺失或坏存档不提供猜测结果；响应不带任务内部凭证、原始文件路径或请求恢复权限。读取不修文件、不启动引擎、不调用模型。

共享阅读组件保留结构化异常，双端说明原因与处理方向。存储故障提示检查空间及权限；损坏或来源变化提示保留原记录，完整本地数据备份与普通档案导入不是同一种恢复能力。没有实现自动备份恢复或一键修复，用户仍需保留文件等待安全处理，不能据此宣称损坏任务已经修好。

有独立完成结果时，以“读取存档中的已完成点评”折叠区展示，明确它不确认受影响任务的完成状态。已知异常时隐藏生成、重新生成和同步按钮，检查状态只走 GET；成功明确读取后才解除这一状态。桌面残留的重存事件也受状态守卫约束。关闭、换局、切档与同局重新进入后的迟到结果不能更新新界面。原始点评通过文本绑定显示，不执行模型输出的 HTML。

按 frontend-design 技能保留墨黑面板、古金边线和清晰焦点，错误说明不再仅显示一个泛化失败。手机正文独立滚动、关闭操作保持可达，旧点评使用原生折叠交互。英文异常文案完整；旧中文点评无有效英文副本时显示“需要翻译”的英文说明，不漏中文、不伪造翻译，因此完整旧内容英文仍未关闭。

七个产品文件为 `src/reviews/jobs.js`、`src/api.js`、`web/shared/review-reader.js`、`web/shared/game-locale.js`、`web/m/m.js`、`web/app.js`、`web/shared/nocturne.css`。没有新增接口路由、存档格式、依赖或美术资产。

## 最终检查

| 检查 | 结果与证据 |
| --- | --- |
| 全量及原门禁 | 2211/2211，净增 14；`npm run gate` 退出码 0，[最终日志](../output/playwright/b1bf-gate-accepted.log) |
| 点评及终局专项 | 七份测试文件 95/95，[日志](../output/playwright/b1bf-focused-final-accepted.log) |
| 覆盖率 | 全局行 92.59%、分支 89.45%、函数 91.17%；api.js 行 97.09%、分支 89.20%，阈值未降低 |
| lint 与 ESLint | 415 个 JS 文件通过；0 error、7 条既有 warning |
| 严格完整 UI | 退出码 0，32 段、719 条断言，[日志](../output/playwright/b1bf-ui-accepted.log) |
| 专项浏览器 | 15 张最终源码截图逐张检查，英文无汉字、无横向溢出，手机操作至少 48px，关闭按钮尺寸与命中检查通过 |
| 数据与调用 | 四份隔离对局的存档和任务共八个文件哈希不变；18 次点评 GET、零点评 POST、零模型调用、零活动点评任务 |

新增九项存储与真实 HTTP 测试，三项实际手机适配与共享阅读组件测试，两项桌面实际函数回归。覆盖坏主文件／临时文件、只读旧结果、锚点旧格式、来源变化、权限错误注入、白名单、只读锁、关闭迟到与同局代次变化。DOM 替身验证行为，不作为浏览器布局证据。

中间失败均保留。最初新增契约尚未实现，[失败基线](../output/playwright/b1bf-before.log)不能计为多个独立产品缺陷。第一轮完整门禁发现桌面测试仅替换 `create`、漏了新组件出口；已保留完整替身出口，普通未知状态也不再挂载无用的隐藏异常组件，超时与迟到断言未放宽。[首轮门禁](../output/playwright/b1bf-gate-first.log)和[独立诊断](../output/playwright/b1bf-desktop-diagnostic.log)可复查。第一轮截图重放把静态隐藏身份弹层也算作残留；现仅计可见弹层，关闭和焦点断言仍保留，[手机记录](../output/playwright/b1bf-mobile-initial-replay.log)、[桌面记录](../output/playwright/b1bf-desktop-initial-replay.log)保留。上一批 SSE 100ms 截止测试偶发失败的根因仍待查，不能用本批门禁通过宣称已经修复。

## 浏览器场景

服务在 `127.0.0.1:3652`，全部为独立临时档案与合成终局，不是真实付费 AI 对局。坏 JSON 为实际测试文件；来源变化为明确构造；存储不可读是注入异常，单测另覆盖 EPERM，不等同于实体设备权限故障。先按原生入口手工探索，再用浏览器原生点击、滚动、调整视口和 Enter 重放。没有注入应用状态或替换渲染器。

| 场景 | 截图 |
| --- | --- |
| 点击读取前，不自动生成 | [手机 390×844](../output/playwright/b1bf-mobile-390-before-read.png)、[桌面 1440×900](../output/playwright/b1bf-desktop-1440-before-read.png) |
| 损坏提示与只读检查 | [手机](../output/playwright/b1bf-mobile-390-corrupt.png)、[桌面](../output/playwright/b1bf-desktop-1440-corrupt.png) |
| 旧结果独立展开，键盘可操作 | [390px](../output/playwright/b1bf-mobile-390-archive.png)、[320×568](../output/playwright/b1bf-mobile-320-archive.png)、[844×390 横屏](../output/playwright/b1bf-mobile-844-archive.png)、[1440px](../output/playwright/b1bf-desktop-1440-archive.png)、[1024×768](../output/playwright/b1bf-desktop-1024-archive.png) |
| 来源不同，不借用旧存档点评 | [手机](../output/playwright/b1bf-mobile-390-source-changed.png)、[桌面](../output/playwright/b1bf-desktop-1024-source-changed.png) |
| 暂不可读不等于损坏或调用失败 | [手机](../output/playwright/b1bf-mobile-390-storage.png)、[桌面](../output/playwright/b1bf-desktop-1024-storage.png) |
| 旧中文点评不漏入英文界面 | [手机](../output/playwright/b1bf-mobile-390-old-locale.png)、[桌面](../output/playwright/b1bf-desktop-1024-old-locale.png) |

长提示和旧结果需要滚动，截图分别展示首屏与阅读位置，不声称全部正文同时位于首屏。四个历史弹层关闭后均没有可见残留、焦点回到 History 入口；桌面记录明确对应四个原行 ID。手机终局总结和桌面本局点评的异常接线及迟到防护由实际函数测试覆盖，本批专项截图主要验收历史读取，不能替代真实终局整局体验。

累计控制台有 18 条明确登记的 HTTP 错误，全部对应这 18 次故意失败的点评 GET，503 与 409 数量和服务端记录相符。不是“全程零错误”。[手机累计记录](../output/playwright/b1bf-mobile-console-aggregate.log)和[桌面累计记录](../output/playwright/b1bf-desktop-console-aggregate.log)保留；桌面还有浏览器密码框不在 form 内的既有 verbose 提示，不作为 JS 异常。完整 UI 的正常场景检查没有 error 或 warning。

## 证据和清理

[原生手机重放](../output/playwright/b1bf-mobile-accepted.log)、[原生桌面重放](../output/playwright/b1bf-desktop-accepted.log)、[页面测量汇总](../output/playwright/b1bf-page-evidence.json)、[服务最终状态](../output/playwright/b1bf-status-final.json)、[七份产品及三份测试哈希](../output/playwright/b1bf-source-hashes.json)、[复核脚本](../output/playwright/b1bf-evidence-check.cjs)和[复核结果](../output/playwright/b1bf-evidence-check.log)。每张交付图均在最终产品修改之后采集；此前探索用单图测量日志不作为最终汇总。

最终关闭本批浏览器和隔离服务，复核两轮服务 `QA_CLEANED`、退出码 0、3652 关闭及专属临时目录消失。[最终服务日志](../output/playwright/b1bf-server-final.log)保留。清理的是可重新生成的 QA 档案和存档，没有删除真实用户数据、重启真实 3210、修改模型配置或读取真实密钥。

## 下一步和未完成范围

损坏点评的可见诊断与只读旧结果路径已关闭；自动修复或完整备份恢复工具没有交付。下一批回到手机逐座位来客编辑和旧自由文本的可读英文，而非继续仅补验收脚本；随后推进 AI 提示词时间线、记忆隔离、调用截止与失败稳定性，补查偶发 SSE 截止失败。

正式配音仍为 0/96，Gemini 制作与导入基础不等于已生成声音。官方待核规则、未实现角色板型、决策 skills 实验、真实模型质量与费用、Android 真机、后台、软键盘、弱网和全性能继续保留。整体英文与精美度没有宣布完成，也未重新发布安装包。按 write-page 技能将完成事实、模拟范围和未验证事项分开记录。

总体计划：[研究与施工计划](research-and-construction-plan-2026-10-01.md)。上一批：[暂停分类与恢复事务](b1be-paused-recovery-delivery-2026-10-04.md)。
