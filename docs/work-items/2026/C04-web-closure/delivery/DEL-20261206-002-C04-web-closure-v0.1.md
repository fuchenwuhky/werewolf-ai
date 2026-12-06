# C04 前端遗留验收与收口 · 交付说明（DEL）

> 接班登记：实际智能体 **DeepSeek Harness**；工具 **pwsh / Node.js v24.14.0 / Chrome DevTools Protocol**；模型 **deepseek-flash（未独立核验）**。收到交接：[STA-20261206-002](../STA-20261206-002-C04-web-closure-v0.1.md)。

| 项目 | 内容 |
|---|---|
| 文档编号 | DEL-20261206-002 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **提交待验收**（施工方自述，不是验收结论） |
| 起点分支／提交 | `codex/c03-backend-structure-zero` @ `17b74d9` → 新分支 `codex/c04-web-closure` |
| 依据 | [DEC-20261206-005](../../../../decisions/DEC-20261206-005-C04计划批准决定-v1.0.md)、[PLN-20261206-002](../PLN-20261206-002-C04-web-closure-v0.1.md)、[RMP-20261206-002](../RMP-20261206-002-C04-web-closure-v0.1.md)、[CHK-20261206-002](../CHK-20261206-002-C04-web-closure-v0.1.md) |
| 证据 | [EVD-20261206-002](EVD-20261206-002-C04-web-closure-v0.1.md)、[截图目录](../../../../evidence/C04-web-closure/README.md) |

## 1. 结论

- **F0**：对 33 个遗留 `web/` 文件做静态核对，未发现需要改代码的缺陷；本次 **未改 `web/**` 业务代码**。
- **F1**：真实 Chrome（headless CDP）实测桌面与手机端核心页面，`npm run ui:check -- --full` **退出码 0**；浏览器控制台 **0 未捕获异常 / 0 console.error**；桌面 1440/1024/960、手机 390×844/320×568 断言全过。
- **门禁**：`npm test` 2462 过／0 失败／0 跳过；结构门禁 0/0/0；`npm run gate` **复跑退出码 0，17 步全过**。
- **边界**：未改 `package.json`／依赖／`app/`／`desktop/`／`release/`；未合并 `main`、未推送、未打包、未自签 `ACC`。
- 本批只新增交付文档与截图证据，未新增前端示例项目或示例数据。

## 2. 门禁与实测（本次运行）

| 命令 | 本次观察 | 退出码 |
|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `npm test` | `tests 2462 / pass 2462 / fail 0 / skipped 0` | 0 |
| `npm run ui:check -- --full` | 全部界面断言通过；控制台 0 异常；截图 51 张 | 0 |
| `npm run gate` | 17 步全过（lint 538 文件、eslint 0 error/7 豁免 warning、coverage 94.75/88.24/92.59、structure 0/0/0、e2e 全过、tmp:residue 2462/0） | 0 |

**首跑说明（如实记录）**：第一次 `npm run gate` 在 `tmp:residue` 步出现 1 项失败——`R05：归档与建局/开始共用同一串行边界` 并发用例在满载下偶发失败；单独复跑该文件 6/6 通过，`npm test` 2462/0，随后完整 gate 复跑 17 步全过。没有通过改测试、跳过或放宽断言来消除该失败；独立验收方应复核这一条是否接受为环境性偶发。

## 3. F0 核对结果

| 检查 | 结果 |
|---|---|
| HTML 本地 `src/href` | 120 条，缺失 0 |
| CSS `url(...)` | 29 条；2 条为 data URI/注释中的假阳性，真实缺失 0 |
| `web/sw.js` SHELL | 80 项，缺失 0 |
| CSP 内联脚本哈希 | 桌面 index、手机 index、offline 三处 3/3 匹配 `src/static.js` 白名单 |
| `web/**/*.js` 语法 | 44 文件，`node --check` 失败 0 |
| guards／brand | 通过（见 gate） |

结论：无需定向修复，未改 `web/`。

## 4. F1 真浏览器实测与截图

`npm run ui:check -- --full` 覆盖并实测通过：

- 桌面：首页/设置/建局向导、角色图鉴、对局屏（列表/圆桌、笔记两栏/三栏/抽屉）、Mock 观战与玩家视角、终局结算、AI 复盘、存档恢复卡、中英切换。
- 手机：390×844 与 320×568 的首页、板子/参与、图鉴分页、对局、设置、总结、档案管理；无横向溢出。
- 规则书：ui-check 打开/关闭路径通过；另用 CDP 补拍桌面与手机规则书截图。
- 控制台：0 未捕获异常、0 console.error/warning。

关键截图（完整清单与 SHA-256 见[截图目录](../../../../evidence/C04-web-closure/README.md)）：

- 桌面：`desktop/01-home-setup-1440x900.png`、`desktop/02-codex-1440x900.png`、`desktop/04-review-coach-1440x900.png`、`desktop/07-english-1440x900.png`、`desktop/08-rulebook-1440x900.png`。
- 手机：`mobile/01-boards-390x844.png`、`mobile/04-midgame-390x844.png`、`mobile/08-home-320x568.png`、`mobile/10-rulebook-390x844.png`。

## 5. 改动与提交

本批新增/修改仅：

- `docs/work-items/2026/C04-web-closure/delivery/DEL-20261206-002-...md`
- `docs/work-items/2026/C04-web-closure/delivery/EVD-20261206-002-...md`
- `docs/work-items/2026/C04-web-closure/CHK-20261206-002-...md`（施工状态）
- `docs/evidence/C04-web-closure/`（20 张关键截图 + README/SHA-256 清单）

本地提交：`8f932bbb1903ff19f53bbb0e28675c6674589253`（`docs(c04): record F0/F1 evidence and delivery`）；起点 `17b74d9`。未推送、未合并 `main`。

## 6. 未做／不冒充

- 未运行真实付费模型调用；Mock 局不产生费用。
- 未做安装包、桌面壳、Android 壳、发布、推送。
- 自测不等于验收；R2 ACC 由计划方独立重跑，施工方不代签。
