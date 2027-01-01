# C05 真模型实战问题修复 · 独立验收报告（ACC · 返工复验）

| 项目 | 内容 |
|---|---|
| 文档编号 | ACC-20261206-004（编号沿用 [RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md) S5 约定；实际验收在 T-0017 返工复验下执行） |
| 版本 | v0.1 |
| 日期 | 2027-01-01，Asia/Shanghai |
| 状态 | **独立验收：通过（离线门禁与返工项全部满足）；付费真实模型复测未运行、未合并 `main`、未推送** |
| 受测分支 | `codex/c05-rework-01`（隔离 worktree `D:/opc/worktrees/T-0017`） |
| 受测 HEAD | `5bdd0245445841706337b494ae643d37f33a9cc3`（R2 返工提交 `fix(c05): rework ISS-C05-01/05 and close review findings`） |
| 起点基线 | `6ede3d9bbf3f8146f4e2b85e0be346b6eafdf45c`（R1 交付，ACC-20261206-003 未通过时的受测 HEAD）；`main` @ `729f19f49f067775c59d049f02035479ea1be2f1` |
| 前轮验收 | `ACC-20261206-003`（2027-01-01，独立验收**未通过**，T-0016）：B-1（阻断，ISS-C05-01）、M-1（重大，ISS-C05-05）及 m-1～m-6/F1/F3、文档纠偏退回返工；原文件位于 `D:/werewolf-ai/docs/work-items/2026/C05-live-combat-fixes/delivery/ACC-20261206-003-C05-live-combat-fixes-v0.1.md`，本次未修改 |
| 验收执行方 | OPC 独立验收员 `opc-verifier`（role-play fallback，T-0017；非施工方、非测试方，独立重跑） |
| 依据 | [DEC-20261206-008](../../../../decisions/DEC-20261206-008-C05计划批准决定-v1.0.md)、[PLN-20261206-003](../PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](../CHK-20261206-003-C05-live-combat-fixes-v0.1.md)、[STA-20261206-003](../STA-20261206-003-C05-live-combat-fixes-v0.1.md)、[ISS-20261206-001](../ISS-20261206-001-真模型实战发现问题清单-v0.1.md)、[DEL-20261206-003](DEL-20261206-003-C05-live-combat-fixes-v0.1.md)、[EVD-20261206-003](EVD-20261206-003-C05-live-combat-fixes-v0.1.md)；OPC 工单 `D:/opc/tasks/T-0017.md` |
| 关联 OPC 证据 | `D:/opc/evidence/T-0017/VERDICT.md`（本次）、`CHANGES.md`、`TEST.md`；`D:/opc/evidence/T-0016/VERDICT.md`、`TEST.md` |
| 边界 | 本验收会话未改业务代码/测试/配置；未修改 ACC-20261206-003；未合并 `main`；未推送远端；未打包；未调用付费真实模型；项目内唯一新增文件为本 ACC 文档（仅在 worktree 本地提交，不推送） |

---

## 1. 判定结论

**通过（pass）。**

ACC-20261206-003 退回返工的两项缺陷与随返工项均已闭环，并经独立重跑验证：

1. **B-1（ISS-C05-01）已修复**：`claimScan`（12 人局）对 ISS 原文与带空格/逗号/冒号/引号转述——「3 号给 4 号发金水」「1号引用「3 号给 4 号发金水」」「1号说：3 号给 4 号发金水」「听3号说，4号金水」「3号说，4号金水」等 18 种写法——全部输出 `[]`；「4号金水」「我是预言家，昨晚验了4号好人」等本人宣称保留；并列座位「3号和4号都是金水」「3号4号金水」「我验了3号和4号，都是金水」均记 3 号与 4 号。基线 `6ede3d9` 的 `claims.js` 只读探针复现原缺陷（ISS 三条均输出 `seer:4:good`），先红前提成立。
2. **M-1（ISS-C05-05）已修复**：`web/app.js:2225,2228,6291-6294` 把含 `onUsage: showUsage` 的统一 `env` 透传给 `historyPager` 并合并进 `paginate` 的 env，桌面历史弹层用量行显示；`web/m/m.js:1530-1537,1556-1559` 手机历史弹层新增同口径用量行并同法透传；`desktop-public-history.test.js:44`、`mobile-history-flow.test.js:34`、`fin07-contracts.test.js:399` 三条自动化断言实跑通过。基线 `6ede3d9` 代码核对该链路在两处均断（`historyPager` 丢弃 `onUsage`、手机无用量行），先红前提成立。
3. **随返工项**：m-1 非先红用例已替换；m-3 `publicUsageStats`/`usageStatsOf` 去重到 `src/profiles/display/usage-stats.js`；m-4 决策预算断言与 `agent.js` 导出常量同源并精确等值；m-5 英文反思提示词已同步；m-6/F1 并列座位已处理；F3 女巫禁自救面板与 400 透传补有桌面/手机接线断言（基线即绿，已如实标注为回归钉子、不冒充先红）；CHK/DEL/EVD 过度声明与 `D:/opc/evidence/T-0016/TEST.md` §4-F1 括注已更正。
4. **门禁**：本次独立重跑 `structure-gate --json` 0/0/0（415 文件）、`npm test` 2475/2475/0 失败/0 跳过、`npm run gate` 退出 0 且 17/17 步全过、`npm run ui:check -- --full` 退出 0（730 条 ✓ / 0 条 ✗，0 未捕获异常，无 console.error/warning）。

**未覆盖/未执行（如实声明）**：付费真实模型复测未运行（需用户另行开窗）；未合并 `main`；未推送；未打包。ISS-C05-02/03/05 的“真实模型链路”维度仍为**等待验证**，不因本次离线通过而视为已证实。

---

## 2. 前轮未通过项（ACC-20261206-003 / T-0016）逐条闭环核对

| ACC-20261206-003 返工要求 | T-0017 处理 | 独立核对结果 |
|---|---|---|
| 返工 1：B-1（阻断，ISS-C05-01）前置语境识别转述/引用，补带空格/逗号/冒号/引号先红后绿用例，保留本人宣称、并列座位不回退，更新 EVD/CHK/DEL | `src/engine/resolution/claims.js:72-87,90-177,224-234`：中文扫描前去空白；`REPORT_BEFORE`/`REPORT_INSIDE`/`insideQuote`/`reportedBefore`/`reportedInMatch`/`reportedMatch` 识别转述与引用；`recordFact`、`recordParallelCheck`、`PARALLEL_BEFORE`、`PARALLEL_CHECK` 处理并列座位；`claim.test.js:64-84` 重写断言并删除非先红用例 | **已闭环**（探针与测试见 §3、§4） |
| 返工 2：M-1（重大，ISS-C05-05）修复 `historyPager` 丢弃 `onUsage`；明确手机端口径并同步实现或修订；补历史弹层与历史路由 `usageStats` 断言 | `web/app.js:2204-2210,2225-2228,6291-6294`；`web/m/m.js:1530-1537,1556-1559,5729-5732`；测试 `desktop-public-history.test.js:44`、`mobile-history-flow.test.js:34`、`fin07-contracts.test.js:399`；DEL/EVD 口径统一为“桌面/手机历史弹层同步展示同口径用量行，无用量时隐藏” | **已闭环** |
| 随返工 3：m-1 替换非先红用例 | `claim.test.js` 删除基线即绿的「听3号说4号好人」，换为 7 条真红写法 | **已完成** |
| 随返工 3：m-3 `publicUsageStats`/`usageStatsOf` 去重 | 新增 `src/profiles/display/usage-stats.js`（41 行）；`view-builder.js:19,418` 与 `profile-history-routes.js:12,269` 改用；原两处重复函数删除；`src/profiles/display/README.md` 登记 | **已完成** |
| 随返工 3：m-4 决策预算断言同源/更名 | `src/ai/agent/agent.js:38-39,519` 导出 `CHEAP_RETRY_MAX_TOKENS=2000`/`CHEAP_RETRY_HARD_CAP=3000`；`decision-budget.test.js:67` 改名并精确等值；`decision-evidence.test.js`、`speech-guard.test.js` 同步 | **已完成**（基线未导出，断言必红） |
| 随返工 3：m-5 同步英文反思提示词 | `src/ai/agent/prompts/prompts-en.js:388` 加入 “Think through your reasoning silently first and output only the final JSON; do not print your reasoning, headings or Markdown.”；`reflection.test.js:113-114` 断言 | **已完成**（基线缺该句） |
| 随返工 3：m-6/F1 并列座位边界 | `claims.js` 多座位记账；探针「3号和4号都是金水」「3号4号金水」「我验了3号和4号，都是金水」均记 3 与 4 | **已完成** |
| 随返工 3：F3 女巫禁自救与 400 透视 UI 断言 | `desktop-game-language.test.js:282,296`（桌面 `buildActionUI` 女巫面板 + 桌面/手机 `afterActionFailure` 400 透传）、`mobile-decision-dialog.test.js:48`（手机 `buildActionUI` 女巫面板）；三者为基线即绿回归钉子，CHK/DEL/EVD 已如实标注 | **已完成** |
| 随返工 3：更正 TEST 括注与 CHK/DEL/EVD 过度声明 | 重写 worktree 内 CHK/DEL/EVD；更正 `D:/opc/evidence/T-0016/TEST.md` §4-F1 括注并追加 §7 返工勘误（未改历史结论） | **已完成** |
| 门禁阻塞项（T-0017 披露的额外修复）：既有 SSE 截止竞态 | `src/ai/gateway/llm/llm-attempt.js:136-140,175` 取消截止/中止后迟到响应体；`decision-hard-limits.test.js:28` 新增确定性用例（基线必红） | **在允许路径内且已披露**；属门禁阻塞最小修复，不构成隐藏夹带 |

---

## 3. 独立重跑实测结果（受测 HEAD `5bdd024`）

环境层级：**Unit**（定向 `node --test`、`npm test`）、**Local-Real**（`npm run gate` 内服务端 e2e、`ui:check -- --full` 真 Chrome）、**Prod-Gate**（`structure-gate` 与 `gate` 全链）。执行环境：Windows 11；Git Bash；Node v24.14.0；npm 11.9.0；Chrome `C:/Program Files/Google/Chrome/Application/chrome.exe`；工作目录 `D:/opc/worktrees/T-0017`。

| # | 检查项 | 命令 | 退出码 | 本次实测结果 |
|---:|---|---|---:|---|
| 1 | 工作区与提交 | `git branch --show-current`；`git status --porcelain=v2 --untracked-files=all`；`git rev-parse HEAD`；`git log -3` | 0 | 工作区空输出（干净）；分支 `codex/c05-rework-01`；HEAD `5bdd0245445841706337b494ae643d37f33a9cc3 2027-01-01 18:02:33 +0800`；近 3 条 `5bdd024`、`6ede3d9`、`3b86c92` |
| 2 | 结构门槛 | `node scripts/checks/backend/structure-gate.js --json` | 0 | `files: 415`（tooling 10 / production 157 / test 248）；`problems: 0, historical: 0, fresh: 0, advisory: 0, obsolete: 0`；三个明细数组为空 |
| 3 | 定向返工用例 | `node --test` 12 个相关测试文件（claim、decision-budget、decision-evidence、decision-hard-limits、reflection、speech-guard、fin07-contracts、desktop-public-history、desktop-game-language、mobile-history-flow、mobile-decision-dialog、content-locale-game） | 0 | `tests 162 / pass 162 / fail 0 / cancelled 0 / skipped 0 / todo 0` |
| 4 | 全量单测 | `npm test` | 0 | `tests 2475 / pass 2475 / fail 0 / cancelled 0 / skipped 0 / todo 0`（较 6ede3d9 的 2467 新增 8 个用例：desktop/mobile/fin07/reflection/hard-limits 各 1、desktop-game-language 2、mobile-decision-dialog 1） |
| 5 | 综合门禁 | `npm run gate`（Bash timeout 600000） | 0 | 17/17 步通过、0 跳过：lint 539 文件；eslint `0 errors, 7 warnings`（均既有）；rules:check；i18n:check（1516 键）；audio:check；coverage 全局行 94.70% / 分支 88.19% / 函数 92.56%（阈值 92/84/86）、API 家族行 96.19% / 分支 88.43%（阈值 85/75）；eval（隔离审计通过、指标在容差内）；eval:contract；eval:speech；eval:quality 128/128；brand:check；version:check；guards“守卫通过”；structure:check 0/0/0；discovery:check（248 个 .js、静态用例 2354）；e2e 全部通过；tmp:residue 子进程 pass 2475 / fail 0、沙箱顶层新增 0 项 |
| 6 | 真浏览器界面 | `WW_CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe" npm run ui:check -- --full`（Bash timeout 600000） | 0 | 行首 `✓` 730 条、行首 `✗` 0 条、无跳过/未执行；`全程无未捕获 JS 异常 — 共 0 条｜预期外 0 条`；`无 console.error/warning`；FIX-16 检测器自证通过；结尾“界面验收全部通过” |
| 7 | 跑后工作区 | `git status --porcelain=v2 --untracked-files=all`；`git check-ignore -v logs/ui-shots output/playwright` | 0 | 空输出；`logs/` 命中 `.gitignore:5`，`output/playwright/` 命中 `.gitignore:15`（运行产物/被忽略目录未入库） |
| 8 | 独立探针：`claimScan` | `node -e '<claimScan 探针>'`（12 人局） | 0 | 见 §4.1 |
| 9 | 基线只读对照 | `git show 6ede3d9:<file>` + 只读运行基线 `claims.js` 探针 | 0 | 见 §4.1：B-1、m-4、m-5、M-1 的基线缺陷均复现，先红前提成立 |

> 与施工方记录的数值差异：施工方提交前/后记录覆盖率全局 94.73/88.21/92.56、94.74/88.23/92.58，API 96.19/88.47、96.19/88.43；本次独立重跑为 94.70/88.19/92.56、API 96.19/88.43。两次均高于阈值，差异属并发计时浮动，不判失实。

---

## 4. ISS-C05-01..05 逐项核对（R2 返工后）

### 4.1 ISS-C05-01 — 离线通过；真实模型链路：等待验证

- **实现**：`src/engine/resolution/claims.js:72-87` 定义转述/引用/并列模式；`:90-92` `compactZh` 去除半角/全角空白（英文仍在原文扫描）；`:95-115` `clauseBefore`/`insideQuote`/`reportedBefore` 识别引号内与前置转述；`:118-137` `reportedInMatch`/`matchSeats`/`reportedMatch` 识别片段内「座位+转述/查验动词+另一座位」及「座位在前 + 验了/查杀」；`:140-163` `pushFact`/`recordFact`/`recordParallelCheck` 多座位记账并跳过否定/转述；`:166-177` 统一走 `ctx`（过结构门禁）；`:224-234` `claimScan` 中文前先 `compactZh`。
- **独立探针（当前 HEAD `5bdd024`，`claimScan(text, 12)`；退出码 0）**：

| 输入 | 当前实测输出 | 判定 |
|---|---|---|
| `3 号给 4 号发金水` / `3 号给 4 号发查杀` / `3号给 4 号发 金水` | 均 `[]` | 通过 |
| `1号引用「3 号给 4 号发金水」` / `1号引用“3 号给 4 号发金水”` | 均 `[]` | 通过 |
| `1号说：3 号给 4 号发金水` / `1号说: 3 号给 4 号发金水` | 均 `[]` | 通过 |
| `听3号说，4号金水` / `听3号说, 4号金水` / `听 3 号说，4 号金水` | 均 `[]` | 通过 |
| `3号说，4号金水` / `3号说：4号金水` / `3号说，4号是金水` / `3号说：4 号金水` | 均 `[]` | 通过 |
| `3号给4号发金水` / `1号引用「3号给4号发金水」` | 均 `[]` | 通过 |
| `4号金水` / `4 号 金水` | `seer:4:good` / `seer:4:good` | 通过（保留） |
| `我是预言家，昨晚验了4号好人` / `我是预言家，昨晚验了 4 号好人` | 均 `seer:0:self` + `seer:4:good` | 通过（保留） |
| `3号和4号都是金水` / `3号、4号都是金水` / `3号4号金水` | 均 `seer:3:good` + `seer:4:good` | 通过（并列区分） |
| `我验了3号和4号，都是金水` / `我验了 3 号和 4 号，都是金水` | 均 `seer:3:good` + `seer:4:good` | 通过（并列区分） |
| `3号是金水，4号是金水` / `我第一晚验了3号好人，第二晚验了4号好人` | 均 `seer:3:good` + `seer:4:good` | 通过 |
| `3号查杀，7号金水。` | `seer:3:wolf` + `seer:7:good` | 通过 |

- **基线对照（`6ede3d9` 只读提取 `claims.js` 运行）**：`3 号给 4 号发金水` → `seer:4:good`；`1号引用「3 号给 4 号发金水」` → `seer:4:good`；`听3号说，4号金水` → `seer:4:good`；`3号和4号都是金水` → `seer:4:good`；`3号4号金水` → `[]`；`我验了3号和4号，都是金水` → `[]`；本人宣称两条与修后一致——与 ACC-20261206-003 的 B-1 复现及 TEST/EVD §2.1 一致，先红前提成立；修复后 162/162（含 `claim.test.js` 6/6）通过。

### 4.2 ISS-C05-02 — 离线通过；真实模型链路：等待验证

- **实现（R1）**：反思 `maxTokens 4000 / hardCap 6000`、中文反思提示词、决策轻量补救 `2000/3000`。
- **R2 返工**：`src/ai/agent/agent.js:38-39,519` 导出 `CHEAP_RETRY_MAX_TOKENS=2000`/`CHEAP_RETRY_HARD_CAP=3000`；`test/backend/engine/decision/decision-budget.test.js:67` 用例改名并断言 `maxTokens === CHEAP_RETRY_MAX_TOKENS`、`hardCap === CHEAP_RETRY_HARD_CAP`，`decision-evidence.test.js`、`speech-guard.test.js` 同步精确等值；`src/ai/agent/prompts/prompts-en.js:388` 同步英文 JSON-only 句；`reflection.test.js:113-114` 断言英文同步且无汉字。
- **测试**：基线 `agent.js` 未导出常量、`prompts-en.js` 缺句 → m-4 三处与 m-5 英文断言在基线必红；本次定向与全量 `npm test` 均通过。`LLM_OUTPUT_LIMIT` 在真实 `deepseek-chat` 下的实际频率未复测（付费真实模型复测未运行）。

### 4.3 ISS-C05-03 — 离线通过；真实模型链路：等待验证

- **实现（R1）**：女巫禁自救时桌面/手机不渲染可用自救按钮并标注原因；`afterActionFailure` 在 400 时优先透传服务端具体原因。
- **R2 返工（F3 接线断言）**：`test/frontend/desktop/desktop-game-language.test.js:282` 实跑桌面 `buildActionUI` 女巫面板（禁自救无可用解药按钮+显示 “Self-save is not allowed in this match”；救他人/允许自救仍有按钮）；`:296` 实跑桌面/手机 `afterActionFailure` 400 透传服务端原因「本局规则不允许女巫自救」；`test/frontend/mobile-flow/mobile-decision-dialog.test.js:48` 实跑手机 `buildActionUI`（解药键 disabled、无提交回调；救他人/允许自救提交 `{antidote:true,poison:0}`）。三条在基线即绿，属回归钉子，CHK/DEL/EVD 已如实标注不冒充先红；本次定向与全量均通过。`ui:check -- --full` 未新增“女巫禁自救待行动”真浏览器场景。

### 4.4 ISS-C05-04 — 离线通过（R2 未改动，回归通过）

- R2 未修改连接指纹相关代码与测试；全量 `npm test` 2475/2475 通过（含 `model-connection.test.js`），`npm run gate` 退出 0。R1 的离线核对结论见 ACC-20261206-003 §3.4。

### 4.5 ISS-C05-05 — 离线通过；真实模型链路：等待验证

- **实现**：`src/profiles/display/usage-stats.js:9,20,37,41` 统一 `publicUsageStats`/`usageStatsOf`；`src/api/domains/games/review/view-builder.js:19,418` 终局视图附 `usageStats`；`src/api/domains/profiles/profile-history-routes.js:12,269` 历史分页附同结构 `usageStats`。
- **M-1 桌面**：`web/app.js:2204-2210` 创建 `usageLine` 与 `showUsage`（仅 `active && u && u.calls` 时显示）；`:2225` 统一 `env` 含 `onUsage: showUsage`；`:2228` `pager: options => historyPager(options, env)`；`:6291-6294` `historyPager(options, extra)` 将 `extra` 合并进 `WWPublicHistoryUI.paginate` 的 env；`web/shared/public-history-ui.js:173` 回调 `env.onUsage(r.usageStats)`。
- **M-1 手机**：`web/m/m.js:1530-1537` 新增 `usageLine`（`hint pc-history-usage`，初始 `hidden = true`）与 `showUsage`（与桌面同键 `review.usageSummary`、同显隐口径）；`:1556-1559` 同法构造 `env` 并经 `historyPager(options, extra)`（`:5729-5732`）透传；`:1559` 与 `web/app.js:2228` 走同一共享 `reader`。
- **测试**：`test/frontend/desktop/desktop-public-history.test.js:44`（收到 `usageStats` 后 `hidden === false`、文案精确、无用量保持隐藏）、`test/frontend/mobile-flow/mobile-history-flow.test.js:34`（手机节点存在、文案与显隐）、`test/backend/api/core/fin07-contracts.test.js:399`（历史路由返回四计数、无 `llmStats`、不泄露 `NEVER-EXPOSE`）。基线 `6ede3d9` 代码核对：桌面 `historyPager` 丢弃 `onUsage`、手机无用量行 → 前两条在基线必红；历史路由用例为回归钉子（R1 已实现），DEL/EVD 已如实标注。
- **口径一致**：DEL 第 26 行与 EVD §3-M-1 均表述桌面/手机历史弹层同步渲染同一用量行、无用量时隐藏，与实现及断言一致。

---

## 5. 范围 / 夹带 / 凭证 / 依赖 / 分支 / 推送核查

- **改动清单**：`git show --stat 5bdd024` → 24 文件，+504 / −172。构成：`src/` 8（含新增 `src/profiles/display/usage-stats.js`、`src/profiles/display/README.md` 与门禁阻塞修复 `src/ai/gateway/llm/llm-attempt.js`）、`web/` 2、`test/` 11、`docs/` 3（CHK/DEL/EVD）。`git diff --name-only 6ede3d9..5bdd024` 全部位于 `src/`、`web/`、`test/`、`docs/`，均在 T-0017 允许路径内。
- **披露的非枚举项**：`llm-attempt.js` 迟到响应体取消 + `decision-hard-limits.test.js:28` 确定性用例属 T-0017 枚举项之外的门禁阻塞修复，但均在允许路径内、已在 CHK/DEL/EVD/TEST 与 `CHANGES.md` 显式披露、改动最小且带先红测试（基线无 `discardLateResponse`，断言必红）；判定为可接受的门禁阻塞修复，非隐藏夹带。建议计划/集成侧知悉该项已进入返工提交。
- **依赖与构建面**：`package.json`、`package-lock.json`、`web/sw.js`、`src/static.js`、`web/index.html`、`web/m/index.html`、`scripts/check-guards.js` 在 diff 中 0 改动 → 无新增 npm 依赖；无打包产物、无版本改动。
- **凭证与敏感文件**：diff 新增行、C05 文档、T-0017 证据密钥模式扫描命中 0；根级禁止路径（`config.json`、`connection-check.json`、`logs/`、`saves/`、`profiles/`、`migrations/`、`release/`、`create-requests/`、`.play-state.json`、`.play-log*`）已跟踪匹配 0；1531 个已跟踪文件。本验收未读取任何禁止路径内容，未输出凭证、Key、wxid 或聊天正文。
- **分支 / 合并 / 打包 / 推送**：`main` = `origin/main` = `729f19f`；`git rev-list --left-right --count main...HEAD` = `0 3`；`6ede3d9..HEAD` 无合并提交 → **未合并 `main`**；无打包产物。`git show-ref` 无远端 `codex/c05-rework-01`；本分支 reflog 仅 `16:44:49` 创建与 `18:02:33` 本地 commit，无 push 记录；`origin/codex/c05-live-combat-fixes` 仍为 `6ede3d9`（2027-01-01 16:21:28 历史推送，早于 T-0016/T-0017）→ **本次返工未推送**。本验收会话亦未推送、未合并。
- **工作区**：验收开始、每次门禁/UI 检查后 `git status --porcelain=v2 --untracked-files=all` 均空；主工作区 `D:/werewolf-ai` 未改动（仅保留验收前既有的未跟踪 `ACC-20261206-003`，sha256 `ec1b3859…74e933e` 未变）；证据目录仅新增 `T-0017/{CHANGES,TEST,VERDICT}.md` 并按允许路径更正 `T-0016/TEST.md`。

---

## 6. CHK / DEL / EVD / TEST 一致性核对与偏差记录

| 文档表述 | 本次独立实测 | 结论 |
|---|---|---|
| CHK 第 16、20 行：B-1、M-1 修复与先红后绿 | 探针、基线对照与 162/162 定向测试一致 | 一致（“7 条断言真红”措辞见偏差 1） |
| CHK 第 18、24 行：m-4/m-5/F3/ISS-C05-04 | 代码、断言与全量通过一致 | 一致 |
| CHK 第 27 行 / DEL 第 33 行 / EVD 第 163 行：`npm test` 2475 过 / 0 失败 / 0 跳过（+8） | 本次 2475/2475/0/0/0，新增用例数 8 与 2467 基线吻合 | 一致 |
| CHK 第 28 行 / DEL 第 34 行 / EVD 第 164 行：gate 17 步全过；coverage 94.73/88.21/92.56、API 96.19/88.47 | 本次 17 步全过；94.70/88.19/92.56、API 96.19/88.43，均高于阈值 | 一致（小数浮动） |
| CHK 第 29 行 / DEL 第 35 行 / EVD 第 165 行：ui:check 730 ✓ / 0 ✗、0 未捕获异常、0 console 异常 | 本次 730 条 ✓ / 0 条 ✗、0 未捕获异常、0 console.error/warning、“界面验收全部通过” | 一致 |
| DEL 第 22、26 行 / EVD §1、§2.2、§3：过度声明已更正；F3/历史路由用例不冒充先红 | 与代码、测试及 ACC-20261206-003 核对一致 | 一致 |
| 付费真实模型复测未运行、未合并 `main`、未推送、未打包 | 属实；本次验收亦未运行 | 一致（列入未覆盖项） |
| `D:/opc/evidence/T-0016/TEST.md` §4-F1、§7 | 括注已更正为如实表述，§7 追加返工记录且未改历史结论 | 一致 |

**偏差记录（不影响结论，按规则如实列出）**：

1. CHK 第 16 行“在 6ede3d9 上 7 条断言真红”：实际基线定向运行失败的是 7 个测试用例（claim 1 + desktop 1 + mobile 1 + reflection 1 + decision 3）；`claim.test.js` 单个用例在首条失败断言即中止，静态核对新增断言中基线会失败的至少 10 条。EVD §2.1/§2.2 与 TEST §1 的“7 项失败”表述正确，主结论（先红后绿）不受影响。
2. EVD 第 96 行“另两项定位探针”实际列出 6 条输入探针，属措辞不精确；所列输出经本次基线复测一致。
3. `CHANGES.md` 第 31 行写 `p.hint.pc-history-usage`，代码实为 `el('p', 'hint pc-history-usage')`，属描述性笔误。
4. 施工方记录与本次独立重跑的覆盖率小数差异见 §3 注，属运行浮动，不判失实。
5. 证据类报告 `CHANGES.md`/`TEST.md` 与 CHK/DEL/EVD 未使用 `path:line` 引用格式（正则抽取 0 条）；本 ACC 与 VERDICT 引用的代码行均逐条打印核对，未发现行号错位导致对象不符。

---

## 7. 未覆盖项（如实声明）

- **付费真实模型复测未运行**：本验收与 T-0017 返工均未调用真实模型（无 `--live`、未读 `config.json`/Key）；`LLM_OUTPUT_LIMIT` 在真实 `deepseek-chat` 下的频率、真实模型对局中 5 项修复的端到端闭环、真实女巫禁自救交互、真实发言的声称抽取准确度均未验证；ISS-C05-02/03/05 的“真实模型链路”维度为**等待验证**，需用户在明确窗口内跑 1 局确认。
- **未合并 `main`**（`main` 仍为 `729f19f`）；**未推送**远端；**未打包**（EXE/APK/ZIP）；未安装/卸载；未重启常驻服务。
- `ui:check -- --full` 未新增“女巫禁自救待行动”“历史弹层用量行”真浏览器场景（由 vm 接线断言覆盖）；未在真机手机浏览器验证（桌面 Chrome 模拟移动视口/UA）。
- 未更新 `docs/IDX-0001-文档总台账-v1.0.md` 与 `NOW-0001`（超出 T-0017 允许路径）；本次新增 ACC 仅在 `codex/c05-rework-01` 本地提交，未推送、未合并。

---

## 8. 后续事项（非返工项）

1. **付费真实模型复测**：由用户在明确窗口内另行安排（真实模型 1 局，核对 C05 五项闭环与 `LLM_OUTPUT_LIMIT` 频率）。
2. **集成到 `main`**：需用户明确授权，由计划/集成侧在合并前决定是否保留随返工的门禁阻塞修复（`llm-attempt.js` 迟到响应体取消 + 其确定性用例）并按需补记；本次验收不执行合并或推送。

---

*独立验收声明：本报告由 OPC `opc-verifier` 角色（role-play fallback，工单 T-0017）在独立重跑全量门禁、定向测试、`claimScan` 探针与基线只读对照后出具；未修改任何业务代码、测试、配置或既有 ACC-20261206-003；本文件为本次唯一新增项目文件。*
