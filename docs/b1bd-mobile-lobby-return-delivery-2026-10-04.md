# 手机离局、浏览器返回与发言草稿保护验收

日期：2026-10-04。批次：B1bd。版本仍为 `1.5.2`；源码位于工作区，没有提交、推送或重建安装包。总体施工目标继续进行中。

本批修复手机终局返回仍声称“可以恢复”、关闭弹层后浏览器返回无动作，以及离局刷新可能丢失未发送发言的问题。运行中与暂停中仍需确认；已结束直接返回。确认框按现有暗黑主题重新整理间距、按钮层级和小屏排版，不替换主题、美术或牌框。

## 先更正上一批的判断

B1bc 报告曾写“Matches 已 active，但截图仍金色高亮 Lobby”。重新打开其[原始最终截图](../output/playwright/b1bc-mobile-320-native-matches-final.png)后确认：图片实际正确高亮 Matches。它是审核时的视觉误读，不是产品缺陷，也不能列为本批修复成绩。原报告、项目说明和总体进度已更正。

本批导航新增的是读屏语义：四个主入口仅当前项有 `aria-current="page"`，子流程和对局隐藏底栏时移除该标记。视觉 active 与原有金色样式保持一致，没有重做高亮几何。

## 产品修改

### 返回必须符合对局状态

- 结束后的设置入口、浏览器返回及终局操作栏复用同一返回函数，不再打开恢复确认。
- 未结束时解释“返回不等于结束”；主操作为“留在对局 / Stay in match”，避免将取消误称为 Resume。暂停局取消返回仍暂停，不隐式恢复引擎。
- 确认框显示期间收到终局更新，会更新说明，不自动跳走，也不继续声称可以恢复。
- 关闭、替换确认框统一清理状态；重复返回点击只执行一次保存句柄、停止观察和刷新。
- 清理结束句柄前核对 gameId。另一窗口已经保存的不同对局句柄和电脑端存储键不会被删除；句柄损坏或存储不可访问也不阻挡结束后返回。

### 未发送发言不能静默消失

- 确认离开未结束对局前，读取真实输入，复用既有备份机制，按档案／对局／座位隔离，仅保存文字；不保存目标、令牌或额外身份信息。
- 回局后以“未发送的输入备份 / Saved unsent input”供查看，不自动填入下一轮，也不自动发送。目标仍需重新选择。
- 备份存储失败或容量已满时留在对局，明确要求先复制内容；不先刷新后报告失败。
- 去重和现有上限不变：最多 10 条、单条 5 万字、合计 20 万字。它使用同一标签页的 `sessionStorage`，不是跨浏览器关闭、APP 重启或云同步的持久草稿保证。
- 关闭确认回到当前局保留原输入节点、文字与待行动。自然终局的其他清场行为沿用 B1ba，不假称已结束时仍有可提交草稿。

### 一次浏览器返回必须有可见结果

实测发现，关闭翻牌、设置及确认弹层后，多个历史项可以具有相同的 UI 深度；旧逻辑仅比较深度，下一次 Back 因而无动作。本批将历史位置与界面深度分开，写入递增的 `mwwPosition`。

- 一次 Back 只关闭最上层活跃界面；对局其他页签先回发言，再询问离局。
- 草稿拒绝关闭时保留该层和历史守卫；结束后返回不新增无用的守卫。
- Forward 不重新打开已关闭编辑器，也不作为离局请求。
- 历史 API 不可用时仍保留内存栈和既有 Android 返回桥；本批没有真实 Android 硬件返回验证。

### 确认框与触区

按 frontend-design 技能沿用骨白正文、古金主动作和中性次动作，限定本确认框宽度、内边距、行距与安全区。320px 使用单列按钮，390px 及 844px 横屏使用双列。实际次按钮至少 48px、主按钮 52px，均完整可达；不压缩触区来换取紧凑布局。现有减少动态效果策略保留，本批不新增一套动效系统。

四个产品文件：`web/m/m.js`、`web/m/m.css`、`web/m/index.html`、`web/shared/game-locale.js`。没有新增后端接口、改存档结构或修改模型配置。

## 最终检查

| 检查 | 最终结果 |
| --- | --- |
| 全量测试与原门禁 | 2166/2166，净增 18；`npm run gate` 退出码 0，[最终日志](../output/playwright/b1bd-gate-delivery.log) |
| 专项回归 | 八个文件 92/92，[最终日志](../output/playwright/b1bd-focused-final.log) |
| 覆盖率 | 全局行 92.55%、分支 89.40%、函数 91.12%；api.js 行 97.06%、分支 89.22%，阈值未下调 |
| lint / ESLint | 411 个 JS 文件通过；0 error，仍有 7 条既有 warning |
| 严格完整 UI | `node scripts/ui-check.js --strict --full` 退出码 0；32 段、718 条真实断言，[最终日志](../output/playwright/b1bd-ui-delivery.log) |
| 专项浏览器 | 17 张最终图片逐张观察；英文、路由、视口、无可见汉字／横向溢出和四个产品源码哈希核对 |
| 专项控制台 | 0 error、0 warning，[记录](../output/playwright/b1bd-browser-console-final.log) |
| 外部调用 | 0；独立空密钥、Mock 夹具和禁止提供方出口 |

两份新增测试文件分别覆盖 12 项离局／草稿／导航契约及 6 项历史返回契约。既有桌面终局、手机弹层与资料返回夹具改为执行真实共享返回／历史 helper，不放宽原断言。

[修复前专项](../output/playwright/b1bd-before-tests.log)为 10/10 失败，其中包含新契约缺少 helper，不等于 10 个独立缺陷。两次中间 gate 曾因旧测试夹具没有加载真实 helper 失败，修正后才采用最终日志；不能把中间日志说成全绿。最终产品源码冻结后重新运行专项、gate 与严格 UI。

## 实际浏览器复验

独立服务为 `127.0.0.1:3650`，使用专属临时档案和存档。两局是明确构造的发言中、网络暂停 Mock 夹具，不冒称完整引擎自然打出的对局。全部浏览器交互通过实际页面控件和浏览器 Back 完成；测量只读 DOM／存储，不注入应用状态。

| 场景 | 最终截图 |
| --- | --- |
| 运行中返回确认，三档排版 | [320×568](../output/playwright/b1bd-mobile-320-running-confirm-final.png)、[390×844](../output/playwright/b1bd-mobile-390-running-confirm-final.png)、[844×390](../output/playwright/b1bd-mobile-landscape-running-confirm-final.png) |
| 一次返回关闭确认，原发言保留；下一次再次询问 | [保留输入](../output/playwright/b1bd-mobile-320-draft-kept-final.png)、[再次 Back](../output/playwright/b1bd-mobile-320-browser-back-final.png) |
| 确认回大厅，重新进入后查看备份且未提交 | [运行中大厅](../output/playwright/b1bd-mobile-320-running-lobby-final.png)、[回局备份](../output/playwright/b1bd-mobile-390-draft-recovered-final.png) |
| 实际确认提前结束，设置返回直接回大厅 | [Finished](../output/playwright/b1bd-mobile-390-terminal-final.png)、[返回后大厅](../output/playwright/b1bd-mobile-390-ended-lobby-final.png) |
| 对局列表当前项与状态区分 | [320×568](../output/playwright/b1bd-mobile-320-matches-final.png)、[390×844](../output/playwright/b1bd-mobile-390-matches-final.png)、[844×390](../output/playwright/b1bd-mobile-landscape-matches-final.png) |
| 四个主入口逐项切换 | [资料](../output/playwright/b1bd-mobile-390-reference-final.png)、[我的](../output/playwright/b1bd-mobile-390-me-final.png)、[大厅](../output/playwright/b1bd-mobile-390-lobby-final.png)；对局见上一行 |
| 暂停局询问返回，取消仍为 Paused | [320px 确认](../output/playwright/b1bd-mobile-320-paused-confirm-final.png)、[390px 留在暂停局](../output/playwright/b1bd-mobile-390-paused-kept-final.png) |

输入原文为 `I will compare only speeches that have already happened.`。终止之前两个 pending 与各 18 条事件未变，游戏 POST 为 0；回局输入框空、Send disabled、备份原文可读。实际提前结束只发出一次 terminate POST，结果 `winner:'none'`、`terminated:true`，pending 已清。暂停局直到最终仍保持同一个 pending、18 条事件和暂停状态，没有暗中 resume 或发言提交。

同名主干 `-final.log` 是只读测量记录。图片均在最终产品源码之后生成，不将旧图片作为新源码证明。

## 证据、清理与下一步

- [结束前状态](../output/playwright/b1bd-before-end-status.json)、[最终状态](../output/playwright/b1bd-status-final.json)、[四文件哈希](../output/playwright/b1bd-source-hashes.json)。
- [证据复核脚本](../output/playwright/b1bd-evidence-check.cjs)、[最终复核日志](../output/playwright/b1bd-evidence-check.log)、[服务日志](../output/playwright/b1bd-server.log)。

本批浏览器与隔离服务最后关闭，核对 `QA_CLEANED`、退出码 0、专属临时目录不存在、3650 不再可访问。清理仅删除可重新生成的 QA 档案和存档，没有删除用户数据；真实 3210 服务和密钥配置没有触碰。

当时新发现的未关闭项：共享 `pauseNotice()` 对未知的 `kind:'network'` 默认给出“套餐／权限受限”，不能据此断言真实鉴权或额度故障。本批暂停截图只证明取消不恢复和返回布局，不证明故障原因正确。后续[暂停分类与恢复事务](b1be-paused-recovery-delivery-2026-10-04.md)已关闭默认误判并统一暂停恢复，损坏点评任务诊断与 AI 提示词时间线、记忆隔离和调用稳定性仍继续推进。

完整英文和旧自由文本译文、手机逐座位编辑、完整提供方适配与设备跨任务费用、真实 AI 质量仍待推进。正式音频仍为 0/96；官方待核角色板型、决策 skills、真机、物理键盘、弱网、后台与全性能没有关闭。视口与 Mock 验证不能代替这些项目，也不代表所有页面精美度完成。

总体计划：[研究与施工计划](research-and-construction-plan-2026-10-01.md)。上一批：[结果与阶段提示](b1bc-result-phase-presentation-delivery-2026-10-04.md)。
