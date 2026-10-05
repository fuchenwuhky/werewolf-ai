# 手机对局阅读空间和目标选择交付记录

日期：2026-10-03。本批改善手机对局页头、阅读空间和投票目标排版，保留哥特主题、现有角色美术与 V3 牌框。新增 5 项回归，全量 2015/2015 及常规门禁通过；另行运行的旧版 `ui:check` 失败，不能把本批或整个界面标成全部验收完成。没有重打安装包。

## 已实施的改动

- 小屏页头把日期和阶段放在同一行，归属另起一行。320px 隐藏重复的小徽记，保留设置与规则书的 48px 触区；长阶段允许换行，归属全文仍可通过原有 title 查看。
- 页签上下留白减少，底部操作区不再强制保留 142px 空间，按身份牌、提示、输入和按钮的实际内容确定高度；安全区处理保留。
- “回到最新”仍有独立的 48px 行，未改成覆盖正文的浮层，只去掉多余外边距。输入框、历史和恢复备份没有被它覆盖。
- 投票提示下方采用目标摘要与选择入口并排。标签和值分别建节点，上下留 4px；未选值为辅助色，已选座位为金色，不再出现“SelectedNot selected”。
- “选择玩家”按钮去掉冗余人物图标，320px 下英文按单词正常换行，不再出现“Choos / e”。选择更新通过 status 和 aria-live 提供可访问反馈。
- 没有更改投票载荷、候选资格、冻结回合凭据、笔记或存档结构，也没有新增后端接口。

主要文件：[手机样式](../web/m/m.css)、[手机主题排版](../web/shared/nocturne-mobile.css)、[手机交互](../web/m/m.js)。前端设计技能用于保留现有视觉方向和触控下限；浏览器技能用于实际几何、截图与交互复验。

## 实际浏览器验收

使用两份独占假数据目录、真实 Api 和 Mock 引擎，端口 3636、3637。未读取真实玩家档案、配置或密钥，没有更动 3210 服务；模型调用始终为 0。进入和揭示身份使用真实界面，投票由真实行动路由接受。

| 场景 | 改动前阅读区高度约 | 改动后阅读区高度约 |
| --- | ---: | ---: |
| 320×568 发言且上翻历史 | 166px | 226px |
| 390×844 发言且上翻历史 | 474px | 502px |
| 320×568 投票且上翻历史 | 139px | 201px |
| 390×844 投票且上翻历史 | 415px | 477px |

这些是本机 Chrome 的近似 DOM 高度，细边框和取整存在约 1px 差异；不是物理手机指标。两份 Mock 的发言正文可能不同，截图用于同视口布局检查，不是逐像素内容比较。

已复验：选择 2 号后切到笔记、返回发言和旋转，目标及 pendingId 不变，过程中没有行动 POST；“回到最新”恢复跟随。最后点击投票，真实 HTTP 200，载荷目标为 2，仅增加一次行动请求，观察段没有 pageerror，模型调用 0。没有通过选人自动投票，也没有自动弃票。

发言覆盖 320×568、360×800、390×844、844×390 及 390px 大字号；投票另覆盖 430×932、568×320 和 320px 大字号。列明页面无非预期横向滚动或可见汉字，按钮中心命中自身，普通触区至少 48×48，主确认至少 52px。输入草稿在布局变化中保持原文。

恢复栏另做 404、SSE 中断及 session 响应故障注入，不是本批真实重启。320×568 标准字号下阅读区约 106px，大字号约 85px；恢复与检查、输入及禁用的旧提交仍可见。这个极端场景阅读空间仍不足，保留优化项，不以尺寸检查通过宣称精美度完成。真实进程重启的证据沿用[上批记录](b1ao-runtime-recovery-delivery-2026-10-03.md)。

## 长历史性能基线

隔离服务构造 100、1000、3000 条合成公开发言，通过实际 Api.buildView 的玩家授权过滤和手机 applyView 渲染。另加入只对 2 号可见的私密哨兵，三次响应均不包含它；DOM 事件数量与公开数量一致，同一观察代次内草稿不变。测试建立合成观察代次后再填写新草稿，没有要求旧代次输入跨越任务边界自动复用。

以下是移除网络故障注入、恢复就绪后最后一轮测量。每个样本重建全部事件 DOM，并跟随到底部；预先加载过页面和 100 条合成基线，属于热页面顺序采样，不是冷启动。

| 公开事件 | 响应字节 | 服务端构造 | 手机 applyView | 从渲染开始至后续第二帧 |
| --- | ---: | ---: | ---: | ---: |
| 100 | 41960 | 4.08ms | 17.1ms | 28.6ms |
| 1000 | 404657 | 47.80ms | 206.4ms | 274.1ms |
| 3000 | 1222469 | 113.58ms | 587.4ms | 860.3ms |

其他试跑的 3000 条渲染约 632–737ms、后续画面约 1 秒，说明结果存在波动。以上不是统计分位数、性能提升比例或实际对局模型质量，也不测 HTML/资源首载、冷缓存、网络延迟、整体堆内存或真机。浏览器 fetch 时长还受本机调度影响，不把它当服务端纯处理时间。

可确认的下一步方向是避免全量长列表长时间占用主线程。先量化 DOM 建立、布局和展示刷新各阶段，再比较分批挂载或有阅读锚点的窗口化；必须保留完整事件索引、夜间播报顺序、私人授权、独立译文入口及恢复草稿，禁止以静默删掉旧历史换取速度。

## 自动检查和未通过项

新增 [目标预览行为测试](../test/mobile-target-preview.test.js) 3 项：独立文字节点和可访问更新、选择入口不提交、幂等与候选复制；[布局契约](../test/mobile-layout.test.js) 新增 2 项。原来的“底部必须超过 138px 才有分量”断言改为内容决定高度，同时保留身份牌比例、输入及触控下限，不删除功能保护。

- 相关布局、目标、运行恢复、视图同步测试 72/72。
- 完整 `npm run gate` 退出 0；残留门禁的隔离全量测试 2015/2015，净增 5 项。
- 覆盖率：全局行 92.11%、分支 89.54%、函数 90.55%；api.js 行 95.94%、分支 89.58%。
- lint 391 文件；ESLint 0 error，7 条既有 warning；品牌 71 项通过。版本仍为 1.5.2，Android code 9，正式音频仍为 0/96。
- 新测试的断言导入分行后，额外重跑 guards 退出 0、违规与豁免均 0。仍有上批 runtime-recovery-ui 的一个断言绑定识别提示，未假报它已清零。

证据：[完整门禁日志](../output/playwright/b1ap-gate-final.log)、[最终守卫日志](../output/playwright/b1ap-guards-final.log)。

额外 `node scripts/ui-check.js` 退出 1。已观察到默认思考强度期望 medium 而当前为 low、旧单页板子编辑器在新向导中不可见、旧档案弹窗选择器找不到节点，随后检查因页面求值异常中断。不能把这些全部自动归为误报，也不能把后续未执行段落算通过。该脚本不在当前 gate 链中，因此“常规门禁通过”不代表它通过；下一批须先更新真实流程并逐项排查剩余失败。临时脚本自己的 finally 关闭了其独占浏览器和服务。

## 截图证据

20 张最终截图逐张人工检查，另保留 8 张改动前截图。文件在本机 output/playwright，默认忽略，不会随文档自动上传。改动前投票图含阶段过渡，不能当成最终页面。

| 场景 | 改动前 | 最终截图 |
| --- | --- | --- |
| 390×844 发言 | [前](../output/playwright/b1ap-mobile-390-before-speech-en.png) | [后](../output/playwright/b1ap-mobile-390-after-speech-en.png) |
| 320×568 发言 | [前](../output/playwright/b1ap-mobile-320-before-speech-en.png) | [后](../output/playwright/b1ap-mobile-320-after-speech-en.png) |
| 360×800 发言 | [前](../output/playwright/b1ap-mobile-360-before-speech-en.png) | [后](../output/playwright/b1ap-mobile-360-after-speech-en.png) |
| 844×390 发言 | [前](../output/playwright/b1ap-mobile-844-before-speech-en.png) | [后](../output/playwright/b1ap-mobile-844-after-speech-en.png) |
| 390×844 大字号发言 | [前](../output/playwright/b1ap-mobile-390-large-before-speech-en.png) | [后](../output/playwright/b1ap-mobile-390-large-after-speech-en.png) |
| 390×844 投票 | [前](../output/playwright/b1ap-mobile-390-before-vote-en.png) | [后](../output/playwright/b1ap-mobile-390-after-vote-en.png) |
| 320×568 投票 | [前](../output/playwright/b1ap-mobile-320-before-vote-en.png) | [后](../output/playwright/b1ap-mobile-320-after-vote-en.png) |
| 844×390 投票 | [前](../output/playwright/b1ap-mobile-844-before-vote-en.png) | [后](../output/playwright/b1ap-mobile-844-after-vote-en.png) |
| 360×800 投票 | — | [截图](../output/playwright/b1ap-mobile-360-after-vote-en.png) |
| 430×932 投票 | — | [截图](../output/playwright/b1ap-mobile-430-after-vote-en.png) |
| 568×320 投票 | — | [截图](../output/playwright/b1ap-mobile-568-after-vote-en.png) |
| 390×844 大字号投票 | — | [截图](../output/playwright/b1ap-mobile-390-large-after-vote-en.png) |
| 320×568 大字号投票 | — | [截图](../output/playwright/b1ap-mobile-320-large-after-vote-en.png) |
| 320×568 已选 2 号 | — | [截图](../output/playwright/b1ap-mobile-320-selected-vote-en.png) |
| 844×390 已选 2 号 | — | [截图](../output/playwright/b1ap-mobile-844-selected-vote-en.png) |
| 390×844 恢复故障 | — | [截图](../output/playwright/b1ap-mobile-390-recovery-en.png) |
| 320×568 恢复故障 | — | [截图](../output/playwright/b1ap-mobile-320-recovery-en.png) |
| 844×390 恢复故障 | — | [截图](../output/playwright/b1ap-mobile-844-recovery-en.png) |
| 320×568 大字号恢复故障 | — | [截图](../output/playwright/b1ap-mobile-320-large-recovery-en.png) |
| 390×844 合成 3000 条历史 | — | [截图](../output/playwright/b1ap-mobile-390-long-history-en.png) |

## 环境和后续任务

专用 b1ap 浏览器和两个隔离 Node 服务已关闭。两份假数据目录 C:\Users\35539\AppData\Local\Temp\ww-b1ap-browser-j9GUS8 与 C:\Users\35539\AppData\Local\Temp\ww-b1ap-browser-FRudJH 的一次原生清理命令被策略拒绝，仍保留，没有绕过或重试；没有清理先前被拒的目录，也没有删除用户资料。

下一批先修正旧界面验收脚本的当前流程，逐项定位失败，再对长历史 DOM 和真正冷首载作专项优化。小屏恢复、大字号、长阶段、座位键盘可访问性和实机软键盘仍需继续检查。本批无全页面交互、弱网矩阵或 Android 验收结论。

没有提交、推送或重打 APK、Windows 包。完整英文、旧历史译文、提供方适配、AI 调用质量及记忆预算、双语配音、官方待核玩法、决策 skills 仍按[总体施工计划](research-and-construction-plan-2026-10-01.md)持续推进，不缩减为本批布局交付。
