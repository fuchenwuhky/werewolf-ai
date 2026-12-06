# C04 前端遗留验收与收口交接单（STA）

| 项目 | 内容 |
|---|---|
| 文档编号 | STA-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **已签发（供人工转交，待签收）** |
| 接收角色 | **前后端衔接施工**（由用户转交外部 AI；接班时请在交付首行登记实际工具与模型） |
| 起点分支 | 从 `codex/c03-backend-structure-zero`（起点提交见当前分支 `HEAD`）切出新分支 `codex/c04-web-closure` |
| 依据 | [DEC-20261206-005](../../../decisions/DEC-20261206-005-C04计划批准决定-v1.0.md)、[PLN-20261206-002](PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](RMP-20261206-002-C04-web-closure-v0.1.md)、[CHK-20261206-002](CHK-20261206-002-C04-web-closure-v0.1.md) |

---

## 1. 改什么 / 查什么（先读 `AGENTS.md` → `GOV-0001` → `GOV-0005`）

1. **建分支**：从 `codex/c03-backend-structure-zero` 最新提交切出 `codex/c04-web-closure`。
2. **F0 核对与定向修复**：核对 `main..HEAD` 中遗留的 33 个 `web/` 文件（[RES-20261206-001](RES-20261206-001-方向B只读盘点-v0.1.md)），检查 `web/sw.js`、`src/static.js` CSP 白名单、静态资源引用与 `web/m/` 手机端样式/脚本；**仅在发现缺陷、台账不一致或布局/交互问题时做定向修复**。
3. **F1 真浏览器实测**：启动 `NO_OPEN=1 node server.js`，在真实浏览器用**桌面视口**与**手机视口（`/m/`）**实测首页、建局、规则书、角色图鉴、Mock 对局、复盘与中英切换，确认控制台 0 error、网络 0 404/500、布局无遮挡，并保留关键截图。
4. **交付物**：提交本地变更，更新 `CHK-20261206-002` 施工状态为 `施工完成`，编写 `delivery/DEL-20261206-002-C04-web-closure-v0.1.md` 与 `EVD-20261206-002-C04-web-closure-v0.1.md`（状态写 `提交待验收`）。

## 2. 禁止清单（严禁触碰）

- **严禁破坏已清零的后端结构债**：`node scripts/checks/backend/structure-gate.js --json` 必须保持 `problems=0, historical=0, fresh=0`。
- **严禁新增 npm 依赖**（`package.json`、`package-lock.json` 不许改）；**严禁打包与升版本**（`app/`、`desktop/`、`release/`、`release-version.json` 不许改）。
- **严禁执行真实付费模型调用**（只允许离线/Mock 对局）；**严禁私自新增交接外页面或示例数据**。
- **严禁合并 `main`、严禁推送远端、严禁自签 `ACC`**。

## 3. 复制即跑验收命令（交付前全量实跑并贴原文与退出码）

```powershell
node scripts/checks/backend/structure-gate.js --json   # 期望: EXIT=0, problems=0, historical=0, fresh=0
npm test                                               # 期望: EXIT=0, pass>=2462, fail=0, skip=0
npm run gate                                           # 期望: EXIT=0, 17 步全通过
git status --porcelain=v2                              # 期望: 空输出（全部成果已本地提交）
```
