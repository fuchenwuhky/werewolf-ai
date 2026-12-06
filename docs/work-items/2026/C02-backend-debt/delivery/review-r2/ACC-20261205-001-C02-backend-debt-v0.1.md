# C02 后端结构债收口 · 独立 R2 验收报告（ACC）

| 项目 | 内容 |
|---|---|
| 文档编号 | ACC-20261205-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-05，Asia/Shanghai |
| 状态 | **R2 独立验收：PASS**（无阻塞项；15 项限期例外与 DEC-20261205-005 逐项完全对应） |
| 受测分支 | `codex/c01-backend-debt` |
| 受测 HEAD | `57e2930`（`docs(c02): record structure debt exceptions and delivery`）；C02 业务代码批 `eae53c2` |
| 验收执行方 | 独立 R2 验收子代理（`r2-acc`），**非施工方**；施工方未参与本报告 |
| 依据 | [DEC-20261205-004](../../../../../decisions/DEC-20261205-004-启动C02后端结构债收口决定-v1.0.md)、[DEC-20261205-005](../../../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md)、[PLN](../../PLN-20261205-001-C02-backend-debt-v0.1.md)、[CHK](../../CHK-20261205-001-C02-backend-debt-v0.1.md)、[DEL](../DEL-20261205-001-C02-backend-debt-v0.1.md)、[EVD](../EVD-20261205-001-C02-backend-debt-v0.1.md) |
| 边界 | 只读复验；只新增本 ACC 文件；未改业务代码、未改其他文档、未 commit、未 push、未打包 |

> 本文件是独立 R2 验收结论，由独立验收方在受测 HEAD 上实际重跑得出；所有“通过”均对应本报告记录的命令与退出码。施工方自述（DEL/EVD）不作为验收依据，只作为对照对象。原始命令输出保存在本机临时目录 `%TEMP%\c02-npm-test.log`、`%TEMP%\c02-npm-lint.log`、`%TEMP%\c02-npm-gate.log`、`%TEMP%\c02-structure-gate.json`（非仓库文件）。

## 1. 受测对象与工作区状态

执行时间：2026-12-05 21:0x–21:2x（Asia/Shanghai）。

| 检查 | 命令 | 实测输出 | 退出码 |
|---|---|---|---|
| 工作区（验收前） | `git status --porcelain=v2` | 空输出（干净） | 0 |
| 当前分支 | `git branch --show-current` | `codex/c01-backend-debt` | 0 |
| HEAD | `git rev-parse HEAD` | `57e2930b0fa6416f97a50b54375ddf70cd31060b` | 0 |
| 最近提交 | `git log --oneline -3` | `57e2930 docs(c02): record structure debt exceptions and delivery` / `eae53c2 refactor(c02-final): clear remaining easy engine debt` / `b12823b refactor(c02-p3): clear root/server, gate and ai gateway debt` | 0 |
| 工作区（全部复验后） | `git status --porcelain=v2` | 空输出（干净；本 ACC 写入前） | 0 |

结论：分支与 HEAD 与派工要求（`57e2930`）一致，工作区干净，无暂存/未跟踪残留、无 stash。受测 HEAD 中业务代码与 EVD 记录的 `eae53c2` 相同，`eae53c2..HEAD` 只增加文档与结构基线数据（见 §6 观察项 1）。

**C02 提交范围**：`git rev-list --count 1c9e60c^..HEAD` = **15** 个提交，无 merge commit（`git log --merges --oneline 1c9e60c^..HEAD` 为空）；共改 **57** 个文件：`docs` 10、`scripts` 4、`server.js` 1、`src` 42。

## 2. 独立复验命令与结果

### 2.1 结构门禁（`structure:check` 同源脚本）

```powershell
node scripts/checks/backend/structure-gate.js --json
```

- **退出码：0**（`problems=15` 全部为基线内历史债，`fresh=0` → 不红）。
- 实测 JSON 摘要：

```text
files=407   byKind={tooling:4, production:155, test:248}
problems=15   historical=15   fresh=0   advisory=0   obsolete=0
freshItems=[]   advisoryItems=[]
```

- 基线文件 `scripts/checks/baseline/structure-baseline.json` 实测：`version=3`、`violations=15` 条、`counts=0` 条、`countRules=["ast:local/function-comment"]`，与门禁报告的 15 项一致，无多无少。
- 结论：**基线外新增 0**；15 项为 DEC-005 登记的存量例外（逐项对照见 §3）。

### 2.2 全量测试

```powershell
npm test
```

- **退出码：0**；墙钟 52.5s（测试自报 `duration_ms 51468.2511`）。
- 实测尾部：

```text
ℹ tests 2462
ℹ suites 0
ℹ pass 2462
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

### 2.3 Lint

```powershell
npm run lint
```

- **退出码：0**。
- 实测：

```text
检查 537 个 JS 文件，9 条规则
✓ 全部通过（537 文件）
```

### 2.4 完整门禁

```powershell
npm run gate
```

- **退出码：0**；墙钟 186.3s。输出含 18 个 `> werewolf-ai@1.5.4 …` 头 = `gate` 包装 1 个 + **17 个步骤**，全部通过。关键结果（本机原始日志逐行核对）：

| # | 步骤 | 本机实测关键结果 |
|---:|---|---|
| 1 | `lint` | 537 文件 / 9 规则全部通过 |
| 2 | `eslint` | 0 error / 7 warning（全部在顶层打包／发布链路脚本，属已批准豁免） |
| 3 | `rules:check` | 通过（64 个可证身份＋警长、36 板型、11 预设、10 争议条目） |
| 4 | `i18n:check` | 通过（1513 个双语键） |
| 5 | `audio:check` | 准备有效性通过；完整语音包未交付（门禁设计如此） |
| 6 | `coverage` | 全局 94.71/88.25/92.50（阈值 92/84/86）、API 家族 96.19/88.48（阈值 85/75）全部达标 |
| 7 | `eval` | mock 3 配置 × 30 局；隔离审计通过；9 项基线对比全部在容差内 |
| 8 | `eval:contract` | 通过（退出 0；JSON `mode` 契约输出） |
| 9 | `eval:speech` | 通过（`speech-guard-1`，离线显式断言） |
| 10 | `eval:quality` | 128 个实例化用例；合规样本通过率 100%；10 项必需指标全部达标 |
| 11 | `brand:check` | 通过（manifest/派生图标/EOL 钉版全量核对） |
| 12 | `version:check` | 一致：`productVersion=1.5.4 androidVersionCode=11` |
| 13 | `guards` | 守卫通过；pin 敏感 4 文件通过；无豁免 |
| 14 | `structure:check` | 407 文件；违规 15（基线内历史 15、基线外新增 0）→ 通过 |
| 15 | `discovery:check` | 248 个测试文件 / 2341 静态用例 / 6 夹具，发现契约通过 |
| 16 | `e2e` | 21 项端到端检查全部 ✔（含 pending 流程、非法提交 400 与不消耗回合、上帝视角/玩家视角泄漏检查、存档） |
| 17 | `tmp:residue` | 子进程测试 `pass 2462 / fail 0`（退出 0）；沙箱顶层新增 0 项 |

> 说明：`package.json` 的 `gate` 链本身没有单独的 `npm test` 步骤（见 §6 观察项 3）；全量测试由本报告 §2.2 单独执行，且 `tmp:residue` 的子进程测试也实测 2462/0，两者与 EVD §2 一致。

### 2.5 “164 → 15”起始债务的独立复现（额外核对）

为核对施工方“从 164 降到 15（已清 149）”的声明，本次在**临时 git worktree**（`%TEMP%\c02-wt-baseline`，detached `f42f57a`，即 DEC-004 候选基线 / 代码 `e3c3168`）上重跑同一门禁；因该 worktree 不装依赖，仅以 `NODE_PATH` 指向主工作区 `node_modules`（C02 未改 `package.json`/依赖）：

```powershell
git worktree add --detach "$env:TEMP\c02-wt-baseline" f42f57a
# 在 worktree 内：$env:NODE_PATH="D:\werewolf-ai\node_modules"
node scripts/checks/backend/structure-gate.js --json
```

- 实测：**退出码 0**（当时基线已登记全部存量，故不红）；`problems=164 historical=164 fresh=0 obsolete=162`。
- 分布与 PLN §2“当前债务 164”表**完全一致**：`src/ai=103`、`src/engine=44`、`src/static.js=7`、`server.js=3`、`test` 密度 6（backend 5 + frontend 1）、`scripts/checks=1`；按规则：注释 93、复杂度 49、参数 6、行数 6、嵌套 4、密度 6。
- 与当前 15 项相减：164 − 15 = **149**，与“已清 149”一致。
- 基线收缩核对：`f42f57a`/`eae53c2` 的基线为 **233 条指纹 + 75 条计数**；HEAD 为 **15 条指纹 + 0 条计数**（移除 218 条指纹 + 75 条计数，与 README/DEL 表述一致）；末提交对基线文件 `git diff --numstat eae53c2..HEAD` = **+39 / −1941** 行，属数据收缩，非业务代码。
- 复验后已执行 `git worktree remove --force` 并 `git worktree prune`；主工作区未受任何改动，`git worktree list` 只剩主工作区。

## 3. 15 项限期例外逐项核对（DEC-005 §2 vs 门禁实测）

核对方法：解析 `structure-gate.js --json` 的 `historicalItems`，与 DEC-20261205-005 §2 表格逐行比对（文件路径 + 规则 + 当前值），并做**双向**检查（DEC 有而门禁无 = 缺失；门禁有而 DEC 无 = 多出）。程序化比对结果：**15/15 命中，缺失 0、多出 0，退出码 0**。

| # | 文件／目录 | 规则 | 门禁实测值 | DEC-005 登记值 | 一致 |
|---:|---|---|---|---|---|
| 1 | `test/backend/ai` | density | `32 > 8` | `32 > 8` | ✓ |
| 2 | `test/backend/api` | density | `36 > 8` | `36 > 8` | ✓ |
| 3 | `test/backend/contracts` | density | `17 > 8` | `17 > 8` | ✓ |
| 4 | `test/backend/data` | density | `25 > 8` | `25 > 8` | ✓ |
| 5 | `test/backend/engine` | density | `47 > 8` | `47 > 8` | ✓ |
| 6 | `test/frontend` | density | `78 > 8` | `78 > 8` | ✓ |
| 7 | `src/ai/agent/decision/decision-evidence.js` | complexity | `build` = 29（第 142 行） | `build` 29 | ✓ |
| 8 | `src/ai/agent/decision/decision-evidence.js` | complexity | `render` = 30（第 202 行） | `render` 30 | ✓ |
| 9 | `src/ai/agent/prompts/prompts.js` | max-lines | `taskInstruction` 118 行（第 45 行） | `taskInstruction` 118 行 | ✓ |
| 10 | `src/ai/agent/prompts/prompts.js` | complexity | `taskInstruction` = 64（第 45 行） | `taskInstruction` 64 | ✓ |
| 11 | `src/engine/game/decision-history.js` | complexity | `replay` = 34（第 73 行） | `replay` 34 | ✓ |
| 12 | `src/engine/phases/flow.js` | complexity | `runGameInner` = 23（第 94 行） | `runGameInner` 23 | ✓ |
| 13 | `src/engine/resolution/flow-death.js` | complexity | `settleDeath` = 26（第 110 行） | `settleDeath` 26 | ✓ |
| 14 | `src/engine/resolution/review-assessment.js` | max-lines | `evaluateAssessments` 79 行（第 26 行） | `evaluateAssessments` 79 行 | ✓ |
| 15 | `src/engine/resolution/review-assessment.js` | complexity | `evaluateAssessments` = 39（第 26 行） | `evaluateAssessments` 39 | ✓ |

补充核对：

- 门禁 `historical=15`、`fresh=0`、`obsolete=0`；基线文件恰好登记这 15 条，**没有多出第 16 项**，也没有任何一项以“已清零”名义被漏掉。
- DEC-005 的截止日期（L18）：**2027-03-31（C03 周期内）**，并写明“到期前每项必须有 C03 的施工提交与结构门禁复测；未关闭的项不得再次以‘存量’名义顺延”——已写清。
- DEC-005 的 RF-C7 C 例外（L19、§3 L42–48）：`scripts/checks/**` 已纳入治理、顶层 `scripts/*.js` 豁免、`scripts/eval/**` 推迟到 C03（会新增 171 项未登记存量）、当前分母明确只含 `src/**`、`server.js`、`test/**`、`scripts/checks/**`——已写清。实测 `scripts/checks/backend/structure.js`：`AREAS` 含 `scripts/checks`（L51–56），`OUT_OF_SCOPE` 含 `scripts`、`eval` 并引用 DEC-005（L58–71），与 DEC 口径一致。

## 4. 交付物与“施工方不自签”核对

| 检查 | 证据 | 结果 |
|---|---|---|
| P5 R1 `DEL` 是否存在 | `docs/work-items/2026/C02-backend-debt/delivery/DEL-20261205-001-C02-backend-debt-v0.1.md`（已跟踪） | ✓ 存在 |
| P5 R1 `EVD` 是否存在 | `docs/work-items/2026/C02-backend-debt/delivery/EVD-20261205-001-C02-backend-debt-v0.1.md`（已跟踪） | ✓ 存在 |
| DEL/EVD 是否冒充验收 | DEL L14“本文件是施工方自述，不是验收结论”；EVD L12“不是验收结论”；两者均写“R2 待独立验收” | ✓ 未冒充 |
| 是否已有施工方自签 ACC | 本 ACC 前，`Get-ChildItem docs/work-items/2026/C02-backend-debt -Recurse -Filter *ACC*` 无结果；CHK §1 验收列全部“未开始” | ✓ 未自签 |
| DEC-004/005 是否登记 | `docs/decisions/README.md` 有两条记录；两份 DEC 均已跟踪且在本周期提交内 | ✓ |
| 例外是否被逐项登记而非整体豁免 | DEC-005 §2 逐项含“当前值／不修理由／关闭判据”；门禁仍打印这 15 项历史债 | ✓ |

## 5. 边界核对

| 边界项 | 命令 | 实测结果 | 判定 |
|---|---|---|---|
| C02 未改前端 | `git diff --name-only 1c9e60c^..HEAD -- web` | **空输出**，退出 0 | ✓ |
| C02 改动范围 | `git diff --name-only 1c9e60c^..HEAD` | 57 文件：docs 10、scripts 4、server.js 1、src 42；`app`/`web`/`package.json`/`package-lock.json`/`release-version.json`/`desktop` 改动为空 | ✓ 在 DEC-004 允许范围内 |
| 未推送 | `git rev-list --count origin/codex/c01-backend-debt..HEAD` | **16**（C02 15 提交 + `f42f57a` 盘点文档） | ✓ 未推送 |
| 远端核对（只读） | `git ls-remote --heads origin codex/c01-backend-debt main` | `origin/codex/c01-backend-debt = bc03f15`；`origin/main = 670de3f`；本地 HEAD `57e2930` 不在远端 | ✓ 未推送、main 未动 |
| 未合并 main | `git merge-base --is-ancestor HEAD main` → 退出 1（非祖先）；`git log -1 main` = `670de3f`；`git rev-list --count main..HEAD`=125、`HEAD..main`=4 | HEAD 未进入 main；125 条差异继承自 C01 候选基线，不属于 C02 施工内容（C02 范围见上一行） | ✓ 未合并 |
| 未打包 | `git diff 1c9e60c^..HEAD -- app release-version.json package.json` 为空；`release/` 内最新制品时间 2026-10-07（早于 C02）；`version:check` 一致 1.5.4 | 无新安装包／无版本变更 | ✓ 未打包 |
| 无新依赖 | C02 范围 `package.json` diff 为空；`dependencies={}` | 未新增依赖 | ✓ |
| 无合并/改写历史 | `git log --merges 1c9e60c^..HEAD` 为空；`git tag --contains 1c9e60c` 为空；范围为线性本地提交 | 未见合并或 tag 改写迹象 | ✓ |

> 背景说明（不改变判定）：`git diff --name-only main..HEAD -- web` 有 33 个文件，这是 C01 候选基线继承的前端差异（DEC-004 §1.4、EVD §5 已声明前端不在 C02）；C02 自身范围为 `1c9e60c^..HEAD`，该范围为**空**，符合本次派工的边界口径。

## 6. 观察项（非阻塞，建议后续文档批顺手修正）

以下 4 项均**不影响**门禁、测试、边界与 DEC 对照结论，故不构成 FAIL；但为证据严谨性建议在后续文档提交中修正，本验收方未代改：

1. **EVD L10 措辞不精确**：EVD 写“受测 HEAD `eae53c2`（本 EVD 记录时；随后只提交文档）”，但末提交 `57e2930`（`git show --name-only HEAD`）除 8 个文档外还包含 `scripts/checks/baseline/structure-baseline.json`（`git diff --numstat eae53c2..HEAD` = +39/−1941）。该文件是结构基线数据、不参与业务行为；`git diff --name-only eae53c2..HEAD -- src test server.js package.json` 为空，且本报告在 HEAD `57e2930` 上重跑全部门禁均通过，故证据不受影响；建议把 EVD 该句改为“随后仅提交文档与结构基线收缩”。
2. **`docs/work-items/README.md` L10 的 C02 行已过期**：仍写“**施工中（P1）**；候选基线 `f42f57a`；结构债 159”，与 HEAD 实际（施工完成、15 项）不一致。该文件不在本次 P5 交付物清单内，属全局索引滞后；建议计划方在出 ACC 后统一更新。
3. **DEL §2 把 `npm test` 列为 gate 行**：`npm run gate` 的 17 步本身不含独立 `npm test`（其链为 lint…tmp:residue）；全量测试证据在 EVD §2 与本次 §2.2 单独记录，`tmp:residue` 子进程实测 2462/0。不影响通过结论，建议措辞区分“gate 步骤”与“并行执行的测试”。
4. **覆盖率数值与 DEL/EVD 记录有极小漂移**：DEL 记全局 94.68/88.21/92.50、API 分支 88.38；本次实测全局 94.71/88.25/92.50、API 分支 88.48（均高于阈值、gate 退出 0）。建议未来证据固定引用单次原始输出的完整日志，避免手抄漂移。

## 7. 验收结论

**PASS。**

判定依据（全部为本报告实测，可复现）：

1. 受测 HEAD = `57e2930`，分支 `codex/c01-backend-debt`，工作区干净，与派工要求一致。
2. 结构门禁 `problems=15 / fresh=0`；15 项与 DEC-20261205-005 §2 **逐项完全对应（15/15，缺失 0、多出 0）**，且基线文件恰好登记 15 条。
3. `npm test` 2462/0（退出 0）；`npm run lint` 537 文件全通过（退出 0）；`npm run gate` 退出 0，17 个步骤全部通过。
4. 边界成立：C02 范围未改 `web/**`；未推送（领先 origin 16 提交，远端核对一致）；未合并 `main`（main 仍 `670de3f`）；未打包、未升版本、未新增依赖。
5. P5 的 R1 `DEL`/`EVD` 存在且不自称验收；本 ACC 之前无施工方自签 ACC；DEC-005 的期限（2027-03-31）与 RF-C7 C/eval 例外、分母口径均写清；“164 → 15”的起点 164 已独立复现（`f42f57a`：164 项，分布与 PLN §2 一致），164−15=149。

**本 PASS 的含义与限制**：C02 的“R1 施工 + 逐项限期例外”达到验收标准，R1 可视为通过独立 R2 验收；但 **15 项例外并未关闭**，按 DEC-005 须在 2027-03-31 前（C03 内）逐项关闭，未关闭项不得以“存量”名义再次顺延。本 ACC 不合并 `main`、不推送、不代表打包/发布/前端结论。

## 8. 未覆盖项（不冒充）

- 未运行真实付费模型调用；`eval`/`eval:quality` 为 mock/离线样本，不等于真实模型质量结论。
- 未做前端验收（`web/**` 不在 C02 边界；`main..HEAD` 继承的 33 个前端文件不并入本 ACC）。
- 未做打包、安装包、发布验证（按边界禁止）；未推送、未合并 `main`（无用户窗口）。
- 未逐项人工验证“已清 149 项”的行为等价性；其证据是结构门禁 + 全量 2462 测试 + 完整 gate 通过，而非逐文件语义审查。
- 未复核 C01 旧周期 99 个候选提交本身（旧周期未按 GOV v3.1 重新立项，是否继续由用户决定）；C02 仅把 `f42f57a` 作为候选基线并证明其 164 项起点。
- 未重新 `git fetch` 远端；未推送状态的远端侧核对使用只读 `git ls-remote`（2026-12-05 执行时结果）。

## 9. 复现命令清单（受测 HEAD `57e2930`）

```powershell
# 0. 定位
git status --porcelain=v2
git branch --show-current
git rev-parse HEAD
git log --oneline -3

# 1. 结构门禁
node scripts/checks/backend/structure-gate.js --json   # EXIT=0; problems=15 historical=15 fresh=0 obsolete=0

# 2. 测试 / lint / 完整门禁
npm test          # EXIT=0; tests 2462 pass 2462 fail 0
npm run lint      # EXIT=0; 537 文件 / 9 规则全通过
npm run gate      # EXIT=0; 17 步骤全通过（约 186s）

# 3. 逐项对照 DEC-20261205-005 §2
#    解析 structure-gate --json 的 historicalItems 与 DEC-005 表格两次比对：15/15 命中、缺失 0、多出 0

# 4. 边界
git diff --name-only 1c9e60c^..HEAD -- web                    # 空
git rev-list --count origin/codex/c01-backend-debt..HEAD     # 16
git ls-remote --heads origin codex/c01-backend-debt main     # c01=bc03f15; main=670de3f
git merge-base --is-ancestor HEAD main                        # EXIT=1 → 未合并
git diff --name-only 1c9e60c^..HEAD -- app release-version.json package.json   # 空

# 5. 起点 164 复现（临时 worktree，只读；完成后 remove）
git worktree add --detach "$env:TEMP\c02-wt-baseline" f42f57a
# 在 worktree 内（设置 NODE_PATH 复用主工作区依赖）：
#   node scripts/checks/backend/structure-gate.js --json   # problems=164 historical=164 fresh=0
git worktree remove --force "$env:TEMP\c02-wt-baseline"
git worktree prune
```
