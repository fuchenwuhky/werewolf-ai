# 双端共享前端模块 (web/shared/)

`web/shared/` 包含桌面端（`web/app.js`）与移动端（`web/m/m.js`）完全共用的核心功能逻辑。通过提取共享模块，消除了双端重复逻辑，确保国际化文案、网络同步、草稿保存和业务状态机在两个平台间严格对齐。

---

## 1. 架构定位

- **界面与逻辑解耦**：共享模块只处理状态模型（Model）与通用渲染助手，不强绑定特定界面的 DOM 结构；
- **全链路本地化（Zero Chinese Leak in English）**：集中管理双语词典，提供参数插值与事件渲染器；
- **可靠同步（Resilient Dual-Channel Sync）**：`view-sync.js` 统一实现 SSE 实时推送与 HTTP 轮询的优雅降级。

---

## 2. 树状功能结构

```
web/shared/
├── README.md                      # [当前文档] 共享模块架构说明文档
├── game-locale.js                 # 核心游戏事件、系统提示与通用动作双语词典 (GameLocale)
├── content-locale.js              # 角色名称、规则书、52 项打法与板型双语词典 (ContentLocale)
├── view-sync.js                   # 状态同步管理器：SSE 优先，自动断线转轮询与单飞重连
├── draft-store.js                 # 未发送发言自动保存与草稿恢复仓储 (DraftStore)
├── setup-wizard.js                # 双端共享的四步开局向导逻辑 (SetupWizard)
├── audio-player.js                # 法官台词双语播放器与生命周期控制
├── audio-catalog.js               # 音频素材哈希清单与元数据
├── audio-ui.js                    # 音量控制、静音开关与音频调试面板
├── avatar-badge.js                # 玩家圆形头像与角标渲染器
├── avatar-image.js                # 自定义头像加载、裁剪与回退显示
├── private-notes-ui.js            # 双端私人笔记抽屉控制器与乐观锁编辑
├── public-history-ui.js           # 公开对局历史与事件流水线列表渲染器
├── review-reader.js               # 局后 AI 复盘阅读器与逐段折叠组件
├── session-model.js               # 当前运行中对局会话与状态机抽象
├── profile-state.js               # 玩家档案切换器全局状态
├── profile-data-ui.js             # 档案详情卡片与统计图表渲染器
├── icons.js                       # 零依赖内嵌矢量 SVG 图标库
├── presentation.js                # 动效、页面转场与可达性焦点管理
├── timeline-reader.js             # 对局事件时间线流式读取助手
├── stats-bucket.js                # 胜率与胜负阵营聚合统计桶
├── request-guard.js               # 前端防重点击与并发锁保护
├── switch-guard.js                # 语言/档案快速切换状态隔离守卫
├── locale-state.js                # 本地化语言状态检测与偏好持久化
├── model-config-session.js        # 开局向导模型配置临时会话
├── entry-portal.js                # 统一弹窗与模态对话框容器
├── tokens.css                     # 暗黑主题设计变量与间距度量
├── nocturne.css                   # Nocturne 桌面端通用组件样式
└── nocturne-mobile.css            # Nocturne 移动端专用覆盖样式
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露对象/方法 |
|---|---|---|
| `game-locale.js` | 1500+ 个双语键与事件格式化器，实现对局事件和系统提示中英文转换 | `WWGameLocale` |
| `content-locale.js` | 17 个角色、52 项策略与官方板型的双语描述库 | `WWContentLocale` |
| `view-sync.js` | 双通道对局视图同步器（SSE 实时流 + HTTP 定时轮询后备） | `WWViewSync.create(...)` |
| `draft-store.js` | 实时捕获用户输入草稿并在断线/刷新后精准恢复 | `WWDraftStore` |
| `setup-wizard.js` | 管理四步开局流程（板子/角色/AI人物/模型）的状态与检验 | `WWSetupWizard` |
| `audio-player.js` | 播报法官台词语音，支持字幕同步与音量控制 | `WWAudioPlayer` |
| `private-notes-ui.js` | 渲染针对 1~12 号座位的私人笔记卡片与标记 | `WWPrivateNotesUI` |
| `icons.js` | 提供对局所需的各类矢量图标 SVG 字符串 | `ICONS` |
