# Mobile Web Client Architecture (`web/m`)

## 1. 概述 (Overview)
`web/m` 是 Werewolf AI 的移动端原生风格 Web 客户端，遵循单页应用（SPA）设计，无任何打包工具（Zero-Bundler）与第三方运行依赖。界面深度适配触控屏交互，继承 Nocturne 哥特视觉规范，与服务端通过双通道同步机制（SSE 优先 + 轮询兜底）保持实时响应。

---

## 2. 目录文件结构 (File Structure)

```
web/m/
├── index.html           # 移动端 HTML 宿主入口，包含视图挂载点与模态弹窗骨架
├── m.css                # 移动端专属样式表，包含视口适配、触摸热区与暗黑哥特主题
├── m.js                 # 移动端核心控制器：状态机、渲染管线、动作派发与网络同步
├── setup-roster-ui.js   # 对局创建与阵容配置面板：板子选择、角色分配与 AI 性格设定
└── README.md            # 本节点说明文档
```

---

## 3. 核心设计与交互规范 (Design & Interaction Specifications)

### 3.1 移动触控热区与无障碍 (Touch Targets & Accessibility)
- **最小触摸热区 (Touch Target Size)**：所有交互控件（操作按钮、座位卡片、头像点击区、菜单项等）最小有效点击区域均保证 $\ge 48 \times 48\text{px}$，避免误触。
- **安全区适配 (Safe Area Inset)**：全面支持 iOS/Android 全面屏凹槽与底部手势条，使用 `env(safe-area-inset-top)`、`env(safe-area-inset-bottom)` 等 CSS 原生变量保证边界布局完整。
- **高对比度与无闪烁 (Nocturne Gothic UI)**：采用深色背景搭配高辨识度身份标识与状态光晕，状态更新采用增量 DOM 补丁，杜绝整屏重绘闪烁。

### 3.2 动态动作底栏 (Dynamic Action Dock)
- **挂起任务响应 (Pending Task Lifecycle)**：当接收到服务端的 `pending` 动作请求（发言、投票、夜间技能、警徽移交、警长竞选等）时，动作底栏动态展开。
- **幂等保护与 pendingId**：每次动作提交严格绑定当前任务的 `pendingId`，防止重放或过期任务破坏局势。
- **即时打断入口 (Interrupt Controls)**：支持狼人自爆（`wolf_explode`）与骑士决斗（`knight_duel`）随时打断指令，具备前端二次确认弹窗与状态预校验。

### 3.3 双通道同步 (Dual-Channel Synchronization)
- **SSE 长连接优先**：优先建立 Server-Sent Events 连接，实时接收实时思考、内心独白与状态变迁。
- **退避重连与轮询兜底 (Backoff & Polling Fallback)**：当移动网络波动或 SSE 断开时，自动回退到带指数退避的 HTTP 短轮询，并在连接恢复后自动同步最新增量事件序列号（`after`）。

---

## 4. 模块依赖与职责边界 (Dependencies & Invariants)
- **与 `web/shared` 的复用关系**：直接依赖 `web/shared/` 下的统一国际化状态器、音频播放器组件、API 客户端封装与角色卡面渲染器。
- **私密信息安全防泄漏**：严格禁止在前端派生未经服务端授权的玩家身份数据，身份卡仅在显式获得揭示事件（`role_reveal`）后方可显示真实身份。
