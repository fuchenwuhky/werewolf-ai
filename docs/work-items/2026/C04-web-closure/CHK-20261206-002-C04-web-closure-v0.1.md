# C04 检查清单（CHK）

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **待施工方签收** |
| 依据 | [PLN-20261206-002](PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](RMP-20261206-002-C04-web-closure-v0.1.md) |

## 1. 前端遗留 33 文件核查与真浏览器实测

| # | 检查项 | 目标 | 施工状态 | 验收状态 |
|---:|---|---|---|---|
| 1 | `web/assets/**` 25 个美术资源（徽章/背景/立绘） | 无 404、路径与 `sw.js`/`brand:check` 一致 | 未开始 | 未开始 |
| 2 | 桌面端首页 / 建局 / 对局 / 复盘（`/`） | 控制台 0 error、布局无遮挡、Mock 对局可走通 | 未开始 | 未开始 |
| 3 | 手机端网页（`/m/`，`web/m/index.html`、`m.js`、`nocturne-mobile.css`） | 手机视口下控制台 0 error、交互正常、无横向溢出 | 未开始 | 未开始 |
| 4 | 规则书、角色图鉴与中英切换（`rulebook.js`、`codex.js`、`i18n.js`、`app.js`） | 翻页、检索与中英切换无报错、无中文/英文串味 | 未开始 | 未开始 |
| 5 | 缓存与安全（`web/sw.js`、`guards`、CSP） | `npm run guards` 与 `brand:check` 全通过 | 未开始 | 未开始 |

## 2. 全量门禁与边界

| 检查项 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | 退出码 0；`problems=0, historical=0, fresh=0` | 未开始 | 未开始 |
| `npm test` | 退出码 0；pass ≥ 2462 / fail 0 / skip 0 | 未开始 | 未开始 |
| `npm run gate` | 退出码 0；17 步全过 | 未开始 | 未开始 |
| 边界：后端非必须不动、无新依赖、无打包、不合并 `main`、不推送 | 符合红线 | 未开始 | 未开始 |
