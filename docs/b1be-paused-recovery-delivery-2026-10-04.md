# 对局暂停分类与恢复事务验收

日期：2026-10-04。面向项目所有者和后续施工方。手机优先，电脑端复用同一恢复协议；本批关闭未知暂停默认误判为套餐限制、恢复结果不确定时可能重复驱动、以及小屏暂停说明被按钮遮挡的问题。总目标继续进行，源码尚未重新打包、提交或推送。

## 已实施内容

共享 `pauseNotice()` 明确区分存储历史、网络、额度、策略、鉴权和未知原因；`JOURNAL_*` 优先按历史问题解释，网络故障不等于额度或密钥失效，未知原因不再默认指向套餐权限。中文和英文说明一致，重置时间仅用于明确的额度类别。这里没有修改提供方错误识别器，不能据此宣称真实 401 已完成独立鉴权分类。

双端暂停恢复统一调用 `SessionModel.preparePaused()`。先读取服务端会话和完整授权视图，核对对局、归属、语言、凭证和运行版本；其他档案需要确认，真实非 Mock 对局还需明确同意恢复可能产生调用费用。每次共享事务至多主动发起一次恢复 POST，前端操作锁防止重复点击，等待期间取消旧轮询。旧上下文、切档或返回后的迟到结果不会接管当前界面。

恢复前先保护非空未发送发言，沿用按档案、对局、座位隔离的同标签页备份；备份失败留在原局。恢复后复用完整重同步，只有收到新授权视图才完成切换，不自动发言或提交目标。响应丢失、409、5xx 或无有效回执时先只读核对；无法确认则显示“检查恢复状态”，该按钮不重发恢复 POST。确认当前仍暂停后，用户可以再次明确恢复；这不是声称先前请求绝不可能迟到。

现有 `/resume` 请求新增可选 `expectedEpoch`，在凭证校验后、重建引擎或处理历史之前校验运行版本。不匹配返回 409，防止同版本的迟到请求在新运行实例再次暂停时重新驱动。旧客户端省略该字段仍兼容，不享有这一新增保护；没有新增路由或修改存档结构。

手机暂停面板改为独立可滚动正文与不重叠的操作区。320px 保留至少 52px 确认触区，短横屏将正文和按钮分列。按 frontend-design 技能保留古金主动作、中性次动作和现有哥特主题，移除旧粘性按钮遮挡及未定义背景变量；未新增美术或动效系统。

七个产品文件为 `src/api.js`、`web/shared/session-model.js`、`web/shared/game-locale.js`、`web/m/m.js`、`web/app.js`、`web/m/m.css`、`web/shared/nocturne-mobile.css`。严格 UI 脚本另补“失败提示出现后等待回收站重新渲染结束”，保留原空状态、条数、文本和尺寸断言，增加一个明确完成条件。

## 最终检查

| 检查 | 结果及证据 |
| --- | --- |
| 全量测试和原门禁 | 2197/2197，净增 31；`npm run gate` 退出码 0，[最终日志](../output/playwright/b1be-gate-accepted.log) |
| 专项回归 | 七个文件 90/90，[日志](../output/playwright/b1be-focused-accepted.log) |
| 覆盖率 | 全局行 92.57%、分支 89.39%、函数 91.18%；api.js 行 97.06%、分支 89.11%，阈值未降低 |
| lint 与 ESLint | 414 个 JS 文件通过，0 error、7 条既有 warning；断言卫生仍有四份既有导入识别提示，三份新增测试已被正确识别 |
| 严格完整 UI | 退出码 0，32 段、719 条断言，[日志](../output/playwright/b1be-ui-delivery.log) |
| 专项浏览器 | 18 张最终源码截图逐张观察；英文、视口、路由、无汉字与横向溢出、正文和操作区不相交、源码哈希复核 |
| 提供方调用 | 0；空密钥、隔离 Mock 和禁止真实提供方出口 |

三份新增测试含 13 项共享事务、15 项双端适配与样式契约、3 项真实 HTTP 回归。HTTP 用实际 API、有效锚点和可计数的驱动替身，覆盖并发同版本恢复、鉴权先于版本校验、成功一次后立即再暂停的旧请求拒绝；它不是自然引擎整局测试。

中间失败保留：早期专项因新 helper 尚未存在而失败，不计为多个独立产品缺陷；完整 UI 曾过早读取仍在 loading 的回收站。修改正文滚动容器后，旧横屏测试仍要求父容器滚动，现改为检验正文独立滚动和按钮明确网格位置。另一轮全量曾失败于 SSE 100ms 截止测试；单独带覆盖率 16/16 与后续完整复跑通过，根因尚未确认，不能宣称已修复这一偶发失败。[第一次最终尝试](../output/playwright/b1be-gate-delivery.log)、[截止测试失败轮](../output/playwright/b1be-gate-verified.log)、[独立诊断](../output/playwright/b1be-deadline-diagnostic.log)保留。没有为消除失败放宽预算或截止断言。

## 实际浏览器场景

服务位于 `127.0.0.1:3651`，独立临时档案。四个已暂停的 Mock 夹具、暂停类别、锚点和故障是明确构造；恢复后运行真实 Mock 引擎到等待人类发言。交互通过原生按钮、揭牌、页面返回及鼠标滚动完成，测量只读 DOM，不注入应用状态。

| 场景 | 最终截图 |
| --- | --- |
| 网络提示与展开详情 | [390×844](../output/playwright/b1be-mobile-390-network.png)、[320×568](../output/playwright/b1be-mobile-320-network.png)、[844×390](../output/playwright/b1be-mobile-landscape-network.png) |
| 小屏滚动说明，按钮保持可达 | [320px 滚动后](../output/playwright/b1be-mobile-320-network-scrolled.png) |
| 响应丢失后只读确认已恢复 | [390px](../output/playwright/b1be-mobile-390-reconciled.png)、[320px](../output/playwright/b1be-mobile-320-reconciled.png) |
| 未知原因与恢复结果待确认 | [原状态](../output/playwright/b1be-mobile-390-unknown.png)、[390px 待确认](../output/playwright/b1be-mobile-390-unknown-result.png)、[320px 待确认](../output/playwright/b1be-mobile-320-unknown-result.png) |
| 检查状态不提交，再明确恢复 | [只读检查后](../output/playwright/b1be-mobile-390-status-checked.png)、[明确重试后](../output/playwright/b1be-mobile-390-retried.png) |
| 明确额度类别才显示重置时间 | [390px](../output/playwright/b1be-mobile-390-quota.png)、[320px](../output/playwright/b1be-mobile-320-quota.png) |
| 旧历史兼容说明 | [手机](../output/playwright/b1be-mobile-390-legacy.png)、[桌面 1440×900](../output/playwright/b1be-desktop-1440-legacy.png)、[桌面 1024×768](../output/playwright/b1be-desktop-1024-legacy.png) |
| 桌面实际恢复 | [恢复前](../output/playwright/b1be-desktop-1440-quota.png)、[恢复后等待发言](../output/playwright/b1be-desktop-1440-recovered.png) |

网络夹具在 API 成功后销毁响应连接。浏览器对这一连接中断透明重送一次 POST，服务端共见两次，一次成功驱动、第二次 409；页面共享事务只调用一次 POST，随后读取新状态。不能将“主动一次请求”写成网络层永不重送。[网络之后记录](../output/playwright/b1be-status-network.json)和[控制台累计记录](../output/playwright/b1be-mobile-console-aggregate.log)保留该 409。

未知夹具首次在应用前返回 503，服务端同版本仍暂停。第一次为一次 POST、零驱动；随后点击“检查恢复状态”请求和驱动清单都未增加，事件、暂停与版本均不变。再明确点击恢复，累计两次 POST、一次有效驱动。[待确认状态](../output/playwright/b1be-status-unknown.json)与[只读检查之后](../output/playwright/b1be-status-checked.json)可直接比较。

桌面恢复额度夹具为一次 POST、一次驱动。三个已恢复局均停在等待玩家发言，各 26 条事件；未提交 action、start 或 terminate。手机空输入的 Send disabled，桌面沿用现有允许空发言的行为，不冒称双端都禁用。历史夹具只检查展示，最终仍暂停，未执行“重检历史”，不证明真实损坏历史已经兼容。

累计控制台恰有两条已登记的恢复 HTTP 错误：网络重送的 409 和故障注入的 503，不写“全程零错误”。后续刷新会重置当前页面计数，[手机最终页计数](../output/playwright/b1be-mobile-console-final.log)不能替代累计记录；[桌面记录](../output/playwright/b1be-desktop-console-final.log)没有 error 或 warning。

## 证据和清理

[最终服务状态](../output/playwright/b1be-status-final.json)、[七个产品文件及 UI 检查脚本哈希](../output/playwright/b1be-source-hashes.json)、[复核脚本](../output/playwright/b1be-evidence-check.cjs)、[复核结果](../output/playwright/b1be-evidence-check.log)以及[最终服务日志](../output/playwright/b1be-server-final.log)。每张图片同主干的 `-final.log` 为测量记录；更早探索用的额外 `-final.png` 不在本次交付图片清单内。

最终关闭本批两个浏览器和隔离服务，复核 `QA_CLEANED`、退出码 0、3651 关闭及两轮专属临时目录不存在。删除的是可再生成的 QA 档案和存档，没有删除用户数据、重启真实 3210、改模型配置或读取用户密钥。

## 未完成范围和下一步

上一批记录的未知暂停误判已在本批关闭。下一批优先做损坏点评任务的可见诊断与明确处理路径，继续 AI 提示词时间线、记忆隔离、请求截止与失败稳定性；偶发 SSE 截止测试需带完整错误证据复查。随后回到完整英文和手机逐座位编辑，避免只累积验收脚本而不改善产品。

真实付费模型恢复确认目前由适配器回归验证，本轮没有真实提供方、物理断网、Android 后台或软键盘。英文旧自由文本、自然语言事实忠实度、全性能与所有页面精美度未完成。正式音频仍 0/96，官方待核玩法、决策 skills 和真机仍未关闭。遵守 write-page 技能，将完成结论、故障注入范围和外部依赖分别记录，不把局部通过当总目标完成。

总体计划：[研究与施工计划](research-and-construction-plan-2026-10-01.md)。上一批：[手机返回与草稿保护](b1bd-mobile-lobby-return-delivery-2026-10-04.md)。
