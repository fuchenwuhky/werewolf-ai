# C04 前端遗留验收与收口 · 施工证据（EVD）

| 项目 | 内容 |
|---|---|
| 文档编号 | EVD-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | 施工方证据，**不是验收结论** |
| 交接 | [STA-20261206-002](../STA-20261206-002-C04-web-closure-v0.1.md) |
| 依据 | [DEC-20261206-005](../../../../decisions/DEC-20261206-005-C04计划批准决定-v1.0.md)、[PLN-20261206-002](../PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](../RMP-20261206-002-C04-web-closure-v0.1.md)、[CHK-20261206-002](../CHK-20261206-002-C04-web-closure-v0.1.md) |
| 受测分支 | `codex/c04-web-closure`，起点 `17b74d9`（从 `codex/c03-backend-structure-zero` 切出）；施工提交 `8f932bbb1903ff19f53bbb0e28675c6674589253` |
| 环境 | Windows；Node `v24.14.0`；Chrome `C:\Program Files\Google\Chrome\Application\chrome.exe`（headless DevTools Protocol）；隔离数据目录 `%TEMP%\c04-web-closure-data`，未打开真实玩家数据 |

> 本文件只记录本次实际执行的命令、退出码与关键输出。未运行项已点名，不写成通过。

## 1. F0：遗留 33 文件静态核对

| 检查 | 命令／方法 | 结果 | 退出码 |
|---|---|---|---|
| HTML 本地引用 | Node 只读扫描 `web/**/*.html` 的 `src/href`（排除 http/data/#） | 120 条，缺失 **0** | 0 |
| CSS `url(...)` | Node 只读扫描 `web/**/*.css` | 29 条；2 条为内嵌 SVG / 注释中的假阳性，真实缺失 **0** | 0 |
| `sw.js` 预缓存清单 | 逐项映射到 `web/` 文件 | 80 项，缺失 **0** | 0 |
| CSP 内联脚本哈希 | 对 `web/index.html`、`web/m/index.html`、`web/offline.html` 的内联脚本算 SHA-256，与 `src/static.js` 白名单比对 | 3/3 一致 | 0 |
| JS 语法 | `node --check` 遍历 `web/**/*.js` | 44 文件，语法失败 **0** | 0 |
| 缓存/安全检查 | `npm run guards`、`npm run brand:check`（gate 内） | 全通过 | 0 |

结论：未发现需要改代码的缺陷；**F0 不做 web 代码修复**，只补真浏览器证据与交付文档。

## 2. F1：真浏览器实测

主命令：

```powershell
$env:WW_CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
npm run ui:check -- --full
```

观察（2026-12-06）：

```text
浏览器内核：C:\Program Files\Google\Chrome\Application\chrome.exe
...
=== 浏览器控制台 ===
✓ 全程无未捕获 JS 异常 — 共 0 条
✓ 无 console.error/warning
截图：logs\ui-shots
✓ 界面验收全部通过
UI_EXIT=0
```

覆盖页面与行为（本次实际执行）：

- 桌面 1440/1024/960：首页、设置/建局向导、角色图鉴、对局屏、笔记三栏/抽屉、Mock 观战与玩家视角、终局结算与 AI 复盘、存档恢复卡、中文/英文切换。
- 手机 390×844 与 320×568：首页、板子/参与、角色图鉴分页、对局屏、设置、总结、档案管理；无横向溢出断言通过。
- 网络与控制台：0 个未捕获 JS 异常、0 条 console.error/warning；ui-check 的页面断言全部通过。
- 规则书：ui-check 打开并关闭规则书（含 Esc/遮罩/按钮三条关闭路径）；另用一次性 CDP 脚本补拍桌面与手机规则书截图（见 §3）。

## 3. 截图证据

截图目录：[`docs/evidence/C04-web-closure/`](../../../../evidence/C04-web-closure/README.md)。

- 桌面 1440×900：首页/设置、角色图鉴、对局、终局复盘、AI 点评、恢复卡、英文界面、规则书、玩家中心。
- 手机 390×844：板子、参与、图鉴、对局、设置、总结、规则书。
- 手机 320×568：首页、对局、玩家中心。

截图由真实 Chrome 渲染（ui-check 的 CDP 截图 + 一次性 CDP 规则书补拍），使用隔离临时数据目录；不含真实 Key。

## 4. 全量门禁

| 命令 | 观察 | 退出码 |
|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `npm test` | 2462 过 / 0 失败 / 0 跳过 | 0 |
| `npm run gate` | 17 步全通过（lint/eslint/rules/i18n/audio/coverage/eval×4/brand/version/guards/structure/discovery/e2e/tmp:residue） | 0 |
| `git status --porcelain=v2` | 提交后空输出 | 0 |

## 5. 未运行／未覆盖

- 未运行真实付费模型调用；Mock 局不产生费用。
- 未做安装包、桌面壳、Android 壳、发布与推送。
- 未合并 `main`、未自签 `ACC`。
- 独立 R2 验收由计划方另出，本文件不替代。
