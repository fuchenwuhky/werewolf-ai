# 对局结果与阶段提示验收记录

日期：2026-10-04。批次：B1bc。基线版本仍为 `1.5.2`；修改位于工作区，未提交、推送或重建安装包。总体目标仍进行中。

本批修复英文角色历史被误判为未翻译、提前结束被显示为平局，以及夜间流程播报被误当作真实行动进度的问题。浏览器复验中又修复了人类待行动时仍显示“等待其他玩家”的矛盾提示。保留现有哥特主题、牌框、布局与触区，主要通过更准确的文字层级改善反馈，没有增加后端接口或改动存档格式。

## 修复范围与边界

### 英文角色历史

旧检查把英文正文中任意大小写的 `NaN`、`undefined` 子串当成错误值，导致内置昵称 `Burnt Covenant` 中的 `Covenant` 被误判，公开或已获授权的私人角色历史因而显示空白／未译提示。

- 共享 `validEnglishDisplay()` 只判断有效字符串、非空、无汉字及两个完整占位句；不扫描姓名或自然语言中的错误词子串。
- 保留事件类型、角色、座位和查看者授权的白名单校验。无效角色／非数值座位仍不展示，未授权私人事件仍拒绝，不以“可读英文”代替权限检查。
- 217 个内置英文昵称 × 15 个角色，共 3255 组，分别遍历公开与授权私人投影；不修改事件原文，不泄漏未公开身份。
- 这不是全部旧内容的翻译器。缺少独立英文内容的旧自由文本仍不能算完整英文。

### 提前结束与平局

共享 `resultKey()` 先判断提前结束，再判断狼人胜／好人胜／平局。手机“对局”列表、手机玩家中心和电脑玩家中心均传入完整记录，而不是只传 `winner`。旧的仅 winner 调用仍兼容。

- 手动结束、预算终止等显示 `Ended early`／“提前结束”；自然平局显示 `Draw`／“平局”。显式 `terminated:false` 优先于旧文本猜测。
- 统计分桶和真实对局胜率分母不变。试玩提前结束仍属于试玩统计，不把结果标签的变化误当作统计口径变化。
- 英文公开 `game_over` 支持有效的 `winner:'none'`，手动结束不再变成空事件；终止布尔字段仍经类型检查。

### 夜间播报与当前行动

引擎在夜晚开始时按固定规则顺序播报角色流程，不代表某个角色实际完成行动，也不能用它推断场上隐藏身份。本批没有改变引擎时间线、四条播报或每条 12 秒的展示间隔。

- 夜间事件明确标为 `Night sequence`／“夜间流程播报”，保留原有图标与顺序编号。
- 页头只显示阶段。身份已揭示且服务端仍有有效人类 pending 时，显示 `Night · Your turn`；未翻牌时不显示私人待行动信息。
- 结束、暂停状态优先；旧的最后一条女巫播报不会把仍待守卫行动的页头写成已完成的 4/4 进度。
- 翻牌后立即更新手机页头；行动按钮、阅读锚点、目标状态及提交流程保持原有逻辑。
- 双端等待区使用中性的 `Night in progress`，不再一边提供 Protect 按钮、一边告诉玩家在等别人。测试核对 pending 未被消费。

## 最终检查

| 项目 | 最终结果与证据 |
| --- | --- |
| 全量测试与原门禁 | 2148/2148，较 B1bb 净增 14 项；[最终 gate 日志](../output/playwright/b1bc-gate-verified.log) |
| 专项回归 | 117/117；[专项日志](../output/playwright/b1bc-focused-final.log) |
| 覆盖率 | 全局行 92.64%、分支 89.49%、函数 91.12%；api.js 行 97.01%、分支 89.17%，原门槛未下调 |
| 静态检查 | lint 409 个 JS 文件；ESLint 0 error，仍有 7 条既有 warning |
| 严格完整浏览器检查 | 32 段、718 条真实断言通过；未捕获异常、console.error/warning 均为 0；[最终 UI 日志](../output/playwright/b1bc-ui-verified.log) |
| 本批浏览器专项 | 15 张最终截图逐张观察；配对只读测量无可见汉字及横向溢出；7 个产品源码哈希一致 |
| 外部模型调用 | 0；空密钥、Mock 对局、专属禁止提供方请求出口 |

修复前日志 [before-tests](../output/playwright/b1bc-before-tests.log) 为 11/11 失败，其中包含新契约缺少 helper 的失败，不能说成 11 个独立产品缺陷。首轮门禁和中间专项曾因旧 emoji 文案基线失败，已按新播报语义更新断言，原 emoji 和检查强度保留。只以上表最终日志作为通过证据。

## 实际浏览器场景

服务运行于独立 3649 端口，使用临时档案和临时存档；没有读写真实 3210 服务的数据、密钥或配置。

前三个场景由隔离服务准备：守卫待行动、非提前结束的平局、手动提前结束。角色与事件通过真实产品投影和页面展示，但平局是明确构造的终局夹具，不冒称完整引擎自然打出平局。

第四局由浏览器原生走完整四步开局并点击确认创建，冻结英文，Mock 模式。引擎实际运行第一夜至人类警长竞选待行动，翻牌后经提前结束确认终局，再进入对局列表。仅记录创建、start、terminate 三次 POST；只创建一局，终局为 `winner:'none'`、`terminated:true`，81 条事件。没有注入浏览器应用状态或消费守卫夹具 pending。

守卫夹具在揭示前后、手机两档和桌面观察期间，`pendingId`、`night_guard` 任务及 22 条事件均不变。Protect 按钮在手机实测不低于 52px、桌面不低于 40px，均可见可达且未禁用。

| 场景 | 最终截图 |
| --- | --- |
| 未揭示，不显示 Your turn／身份提示 | [手机 320×568](../output/playwright/b1bc-mobile-320-unrevealed-final.png)、[桌面 1440×900](../output/playwright/b1bc-desktop-1440-unrevealed-final.png) |
| 女巫播报 4/4，但人类守卫仍待行动 | [手机 320×568](../output/playwright/b1bc-mobile-320-pending-final.png)、[手机 390×844](../output/playwright/b1bc-mobile-390-pending-final.png)、[桌面 1440×900](../output/playwright/b1bc-desktop-1440-pending-final.png) |
| 手机对局列表区分提前结束与平局 | [320×568](../output/playwright/b1bc-mobile-320-matches-final.png)、[390×844](../output/playwright/b1bc-mobile-390-matches-final.png) |
| 玩家中心沿用统计口径、区分结果 | [手机 390×844](../output/playwright/b1bc-mobile-390-record-final.png)、[桌面 1440×900](../output/playwright/b1bc-desktop-1440-record-final.png) |
| Burnt Covenant 的公开身份可读 | [手机 320×568](../output/playwright/b1bc-mobile-320-history-final.png)、[手机 390×844](../output/playwright/b1bc-mobile-390-history-final.png)、[桌面 1024×768](../output/playwright/b1bc-desktop-1024-history-final.png) |
| 原生新建试玩局提前结束 | [手机 320×568 终局](../output/playwright/b1bc-mobile-320-native-ended-final.png)、[390×844 总结](../output/playwright/b1bc-mobile-390-native-ended-final.png)、[320×568 返回列表](../output/playwright/b1bc-mobile-320-native-matches-final.png) |

测量记录使用相同文件主干的 `-final.log`。截图源路由、视口、英文 locale 与最终产品源码一致；没有把修复前图片当作修复后证明，也没有假造一组修改前截图。

## 证据与清理

- [状态记录](../output/playwright/b1bc-status-final.json)：四局均为英文 Mock、提供方调用 0、真实创建请求及守卫 pending 保留。
- [源码哈希](../output/playwright/b1bc-source-hashes.json)：七个产品文件；不把未追踪文件遗漏在源码核对之外。
- [证据复核脚本](../output/playwright/b1bc-evidence-check.cjs)：核对日志计数、截图尺寸／源码时间、哈希、记录语义、文档链接与临时目录清理；[最终复核日志](../output/playwright/b1bc-evidence-check.log)。
- [服务日志](../output/playwright/b1bc-server-final.log)：独立服务及最终清理。

初次夹具误用 `guard` 而非实际 `night_guard`，已经改正并清理旧测试服务；该错误不计为产品缺陷。一次 PowerShell Unicode 参数和一次匹配多个隐藏容器的浏览器定位失败也不采信为产品通过／失败证据，后续改用明确原生定位与只读辅助脚本复验。

本批专属浏览器会话和服务最终关闭，核对 `QA_CLEANED`、退出码 0、两份测试临时目录不存在。删除的仅是可重新生成的隔离档案／存档，不是用户真实数据。没有重启真实 3210 服务、改配置或重新打包。

## 未完成与下一批

本节在 2026-10-04 经 B1bd 原图复核更正。不能把局部通过当作全部交互或精美度合格：

1. **手机已结束对局的返回提示错误。** 本批原生新局已 Finished，点击返回仍弹出“可恢复”说明和 Resume；电脑端则直接返回。此问题随后由 [B1bd](b1bd-mobile-lobby-return-delivery-2026-10-04.md)统一返回语义并复验，原 B1bc 截图保留为历史证据。
2. **撤回底栏视觉不同步判断。** 重看本批原始 320px 最终截图，其金色当前项实际是 Matches，与 DOM 一致。之前将其写成 Lobby 是审核视觉误读，不是产品缺陷。B1bd 新增当前页读屏语义并复验四入口，不能说成修复了不存在的视觉高亮问题。

完整英文、用户自己的中文昵称与旧 AI 原文、手机逐座位编辑、损坏点评任务诊断、暂停／异常恢复、AI 提示词与记忆质量、完整提供方适配和设备跨任务费用仍待推进。正式配音仍为 0/96；Gemini 素材、官方待核角色板型、决策 skills、真机、物理软键盘、弱网、后台和全性能尚未关闭。没有收费模型验证，不宣称真实 AI 质量达标。

总体计划：[研究与施工计划](research-and-construction-plan-2026-10-01.md)。上一批：[开局来客双语配置与草稿恢复](b1bb-setup-ai-roster-delivery-2026-10-04.md)。
