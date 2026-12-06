# C04 前端遗留验收与收口 · 独立验收报告（ACC）

| 项目 | 内容 |
|---|---|
| 文档编号 | ACC-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **独立验收：通过（PASS）** |
| 受测分支 | `codex/c04-web-closure` |
| 受测 HEAD | `49b22e8`（起点 `17b74d9`，含 `8f932bb`、`49b22e8`） |
| 验收执行方 | 计划与验收（独立重跑全量门禁与真浏览器检查，非施工方） |
| 依据 | [DEC-20261206-005](../../../../decisions/DEC-20261206-005-C04计划批准决定-v1.0.md)、[PLN-20261206-002](../PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](../RMP-20261206-002-C04-web-closure-v0.1.md)、[CHK-20261206-002](../CHK-20261206-002-C04-web-closure-v0.1.md)、[DEL-20261206-002](DEL-20261206-002-C04-web-closure-v0.1.md)、[EVD-20261206-002](EVD-20261206-002-C04-web-closure-v0.1.md) |
| 边界 | 未改业务代码、未合并 `main`、未推送远端、未打包、未执行付费真实模型调用 |

---

## 1. 判定结论

**通过。**

C01 遗留的 33 个 `web/` 前端文件经核查无阻断缺陷、静态资源/CSP/缓存台账完整一致，真浏览器（Chrome CDP）桌面与手机视口实测全过且控制台 0 报错；全量测试、17 项综合门禁与 `0/0/0` 结构债门禁全部独立复跑通过。

## 2. 独立复跑实测结果（受测 HEAD `49b22e8`）

| 检查项 | 命令 | 退出码 | 实测结果 |
|---|---|---:|---|
| 工作区状态 | `git status --porcelain=v2` | 0 | 空输出（干净） |
| 结构门禁 | `node scripts/checks/backend/structure-gate.js --json` | 0 | `files=414`（`tooling=10, production=156, test=248`），`problems=0, historical=0, fresh=0, advisory=0, obsolete=0` |
| 全量测试 | `npm test` | 0 | `tests 2462 / pass 2462 / fail 0 / cancelled 0 / skipped 0 / todo 0`（50.7s） |
| 综合门禁 | `npm run gate` | 0 | 一次通过，17 项全过：覆盖率全局行 `94.70%`/分支 `88.21%`/函数 `92.57%`、API 行 `96.19%`/分支 `88.48%`；`guards` 77/77；`e2e` 21/21；`tmp:residue` 2462/0 |
| 真浏览器界面 | `$env:WW_CHROME='...chrome.exe'; npm run ui:check -- --full` | 0 | 桌面与手机（390×844 / 320×568）全路径通过，0 未捕获异常、0 `console.error/warning` |
| 视觉证据抽检 | 人工抽检 `docs/evidence/C04-web-closure/` 截图 | — | 抽检桌面大厅与手机对局截图，排版清晰、无遮挡/溢出 |
| 禁区边界 | `git diff --name-only 17b74d9..HEAD` | 0 | 仅 `DEL`/`EVD`/`CHK` 与 `docs/evidence/C04-web-closure/`（20 张截图 + README）；`web/**`、`package.json`、`app/`、`desktop/`、`release/`、`release-version.json` 零改动 |

## 3. 未覆盖项（如实声明）

- 未执行真实付费模型调用（UI 与 e2e 使用 Mock 对局）。
- 未做安装包、桌面壳、Android 壳、发布与推送。
- 尚未合并进 `main`（当前 `main` 仍为 `670de3f`，需用户明确授权后合并）。
