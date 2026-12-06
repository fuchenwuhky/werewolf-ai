# C04 检查清单（CHK）

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **验收通过**（[ACC-20261206-002](delivery/ACC-20261206-002-C04-web-closure-v0.1.md)） |
| 依据 | [PLN-20261206-002](PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](RMP-20261206-002-C04-web-closure-v0.1.md)、[STA-20261206-002](STA-20261206-002-C04-web-closure-v0.1.md) |

## 1. 前端遗留 33 文件核查与真浏览器实测

| # | 检查项 | 目标 | 施工状态 | 验收状态 |
|---:|---|---|---|---|
| 1 | `web/assets/**` 25 个美术资源（徽章/背景/立绘） | 无 404、路径与 `sw.js`/`brand:check` 一致 | 施工完成：HTML 120 引用 0 缺失、CSS 真实缺失 0、`sw.js` SHELL 80 项 0 缺失、`brand:check` 通过 | 通过 |
| 2 | 桌面端首页 / 建局 / 对局 / 复盘（`/`） | 控制台 0 error、布局无遮挡、Mock 对局可走通 | 施工完成：`npm run ui:check -- --full` 退出 0；1440/1024/960 窄档断言通过；Mock 观战/玩家局/复盘/恢复卡全过；0 未捕获异常、0 console.error | 通过 |
| 3 | 手机端网页（`/m/`，`web/m/index.html`、`m.js`、`nocturne-mobile.css`） | 手机视口下控制台 0 error、交互正常、无横向溢出 | 施工完成：390×844 与 320×568 实测通过；scrollWidth=视口宽；触区/弹层/图鉴分页/档案件全过 | 通过 |
| 4 | 规则书、角色图鉴与中英切换（`rulebook.js`、`codex.js`、`i18n.js`、`app.js`） | 翻页、检索与中英切换无报错、无中文/英文串味 | 施工完成：图鉴筛选/检索/详情、规则书桌面+手机、中英切换均实测通过；截图见证据目录 | 通过 |
| 5 | 缓存与安全（`web/sw.js`、`guards`、CSP） | `npm run guards` 与 `brand:check` 全通过 | 施工完成：guards 通过；CSP 三处内联脚本哈希 3/3 匹配；SHELL 80 项存在；brand:check 通过 | 通过 |

## 2. 全量门禁与边界

| 检查项 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | 退出码 0；`problems=0, historical=0, fresh=0` | 施工完成：实测 0/0/0，退出码 0 | 通过 |
| `npm test` | 退出码 0；pass ≥ 2462 / fail 0 / skip 0 | 施工完成：2462 过 / 0 失败 / 0 跳过，退出码 0 | 通过 |
| `npm run gate` | 退出码 0；17 步全过 | 施工完成：复跑退出码 0，17 步全过（首跑因 R05 并发用例在满载下偶发 1 失败，单跑与复跑均通过，见 DEL §2） | 通过 |
| 边界：后端非必须不动、无新依赖、无打包、不合并 `main`、不推送 | 符合红线 | 施工完成：`17b74d9..HEAD` 仅新增 docs/截图；`package.json` 未改；未合并/未推送/未自签 ACC | 通过 |
