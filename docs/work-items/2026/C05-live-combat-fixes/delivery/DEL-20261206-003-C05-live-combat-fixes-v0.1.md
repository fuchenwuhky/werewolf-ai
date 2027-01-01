# C05 真模型实战问题修复 · 交付说明（DEL）

> 接班登记：R1 实际智能体 **DeepSeek Harness**（2026-12-06）；R2 返工实际智能体 **opc-integration-engineer（role-play fallback，工单 T-0017）**（2027-01-01），工具 Git Bash / Node.js v24.14.0 / Chrome（ui:check），隔离 worktree `D:/opc/worktrees/T-0017`。

| 项目 | 内容 |
|---|---|
| 文档编号 | DEL-20261206-003 |
| 版本 | v0.1（R2 返工修订；文件名沿用 v0.1 以保持既有引用） |
| 日期 | 2027-01-01（R2 返工，原 2026-12-06），Asia/Shanghai |
| 状态 | **R2 返工提交待复验**（施工方自述，不是验收结论） |
| 起点分支／提交 | R1：`main` @ `729f19f` → `codex/c05-live-combat-fixes`；R2：`codex/c05-rework-01` @ `6ede3d9` |
| 依据 | [PLN-20261206-003](../PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](../CHK-20261206-003-C05-live-combat-fixes-v0.1.md)、T-0016/ACC-20261206-003 返工要求 |
| 证据 | [EVD-20261206-003](EVD-20261206-003-C05-live-combat-fixes-v0.1.md)；OPC 侧 `D:/opc/evidence/T-0017/{CHANGES,TEST}.md` |
| 边界 | 未改 `main`、未推送、未合并、未打包；未写入 `config.json` 或 API Key；无新依赖 |

## 1. 交付结论

5 项 ISS 已按“先写会红的测试、再改代码”完成 R1 施工；R2 依据 T-0016/ACC-20261206-003 返工 B-1、M-1 与随返工建议项：

| 问题 | 修复结果（R2 后） |
|---|---|
| `ISS-C05-01` | `claims.js` 改为**前置语境+片段关系**识别转述/引用：中文匹配先归一空白，识别 `听X说`、`X号说/引用/报`、引号内、「某座位+转述动词+另一座位」等转述；ISS 原文「3 号给 4 号发金水」「1号引用「3 号给 4 号发金水」」「听3号说，4号金水」等均输出 `[]`。保留本人直接宣称（「4号金水」「我是预言家，昨晚验了4号好人」）；并列座位（「3号和4号都是金水」「3号4号金水」「我验了3号和4号，都是金水」）逐个记账，不再被“第二个座位号”误伤。`claim.test.js` 新断言在 6ede3d9 真红、修复后 6/6 绿 |
| `ISS-C05-02` | reflection `maxTokens 2000→4000`、`hardCap 2000→6000`；中文提示词禁输出推理，**R2 同步英文反思提示词**（m-5，先红后绿）；决策轻量补救预算 `2000/3000`，**R2 将三处断言改为与 `agent.js` 导出常量同源精确断言**（m-4，基线导出缺失真红） |
| `ISS-C05-03` | 女巫禁自救时桌面/手机不渲染可用自救按钮并标注原因；动作失败优先透传服务端具体原因。R2 补 **F3 接线层断言**：实跑桌面/手机 `buildActionUI` 女巫面板与 `afterActionFailure` 400 透传（基线即绿，属回归钉子） |
| `ISS-C05-04` | 连接指纹只认 `baseUrl/apiKey/apiKeys/model/modelFast`；改节奏/预算/超时不再清空已验证状态。`model-connection.test.js` 修前红、修后 4/4 绿（R2 未改动） |
| `ISS-C05-05` | 终局视图与历史分页附四计数 `usageStats`；**R2（M-1）**：`web/app.js` 的 `historyPager` 透传 `onUsage`，桌面历史弹层用量行真正显示；`web/m/m.js` 手机历史弹层同步渲染同一用量行（与桌面/DEL/EVD 口径一致）；**m-3**：`publicUsageStats`/`usageStatsOf` 统一到 `src/profiles/display/usage-stats.js`。桌面/手机用量行断言在 6ede3d9 真红，历史路由 `usageStats` 新增契约断言 |

## 2. 全量门禁（R2 返工本次实跑，退出码均为 0）

| 命令 | 结果 | 退出码 |
|---|---|---:|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `npm test` | **2475 过 / 0 失败 / 0 跳过**（较基线 +8 条；连续 3 次全绿） | 0 |
| `npm run gate` | **17 步全过**（lint 539 文件；eslint 0 error / 7 既有 warning；coverage 全局 94.73/88.21/92.56，API 96.19/88.47；structure 0/0/0；e2e 全过；tmp:residue 2475/0） | 0 |
| `WW_CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe" npm run ui:check -- --full` | 界面验收全部通过；730 条 ✓ / 0 条 ✗；**0 未捕获异常、0 console.error/warning** | 0 |
| `git status --porcelain=v2`（提交后） | 空输出（被忽略的运行产物 `logs/`、`output/playwright/` 不进工作区） | 0 |

> 实测异常记录：`npm test`／`npm run gate` 先前在既有用例 `decision-hard-limits.test.js`（SSE 停滞取消时序）上偶发失败，基线 `6ede3d9` 同样复现（见 EVD §4）。本轮定位到迟到响应体在截止后未被取消的竞态并做最小修复：`src/ai/gateway/llm/llm-attempt.js` 取消迟到响应体，`decision-hard-limits.test.js` 新增确定性先红用例（基线红 → 修后绿）。两文件均在 T-0017 允许路径内，属门禁阻塞项，特此披露（详见 EVD §2.4）。修复后 `npm test` 连续 3 次 2475/2475、`npm run gate` 一次 17 步全过。

## 3. 改动文件

- 后端：`src/engine/resolution/claims.js`、`src/ai/agent/agent.js`、`src/ai/agent/prompts/prompts-en.js`、`src/api/domains/games/review/view-builder.js`、`src/api/domains/profiles/profile-history-routes.js`、新增 `src/profiles/display/usage-stats.js`（`src/profiles/display/README.md` 同步文件表）；门禁阻塞项：`src/ai/gateway/llm/llm-attempt.js`（迟到响应体取消）。
- 前端：`web/app.js`、`web/m/m.js`。
- 测试：`claim`、`reflection`、`decision-budget`、`decision-evidence`、`speech-guard`、`fin07-contracts`、`desktop-public-history`、`mobile-history-flow`、`desktop-game-language`、`mobile-decision-dialog` 共 10 个测试文件新增/收紧断言；门禁阻塞项：`decision-hard-limits.test.js` 新增迟到响应体取消用例（共 11 个测试文件）。
- 文档：C05 的 CHK / DEL / EVD；`D:/opc/evidence/T-0016/TEST.md` 附 §4-F1 返工勘误；未改 `shared-module-handoff.md`（未改 `web/shared` 导出）。
- 未新增 npm 依赖；`package.json`／`package-lock.json` 未改。

## 4. 本地提交

- R1 施工提交：`3b86c9236b60ea1da9d9775ebc1f181c11e87b31`（`fix(c05): close five live-combat defects with red-first tests`），位于 `codex/c05-live-combat-fixes`。
- **R2 返工提交**：分支 `codex/c05-rework-01`（基于 `6ede3d9`），提交信息 `fix(c05): rework ISS-C05-01/05 and close review findings`；确切 SHA 见 `D:/opc/evidence/T-0017/CHANGES.md`（仓库外证据，避免文档自引用哈希）。
- 未推送、未合并 `main`、未自签 ACC。

## 5. 未运行／不冒充

- **未运行真实模型付费复测**：需独立验收方在用户窗口内用真实模型跑 1 局，重点复核 5 项是否闭环、`LLM_OUTPUT_LIMIT` 频率是否下降；施工方不冒充。
- 未打包、未升版本、未安装/停宿主、未写真实业务库。
- 真浏览器通过覆盖桌面/手机、离线、Mock 与 UI 断言；不等于真实模型质量或真实付费链路的完整结论。
- `ui:check --full` 未新增“女巫禁自救待行动”“历史弹层用量行”真浏览器场景；二者由本次新增的 vm 接线断言覆盖（见 EVD §3-F3、§3-M-1）。
