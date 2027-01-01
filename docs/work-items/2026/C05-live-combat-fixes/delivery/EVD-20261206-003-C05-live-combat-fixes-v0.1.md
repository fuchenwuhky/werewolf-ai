# C05 真模型实战问题修复 · 施工证据（EVD）

| 项目 | 内容 |
|---|---|
| 文档编号 | EVD-20261206-003 |
| 版本 | v0.1（R2 返工修订；文件名沿用 v0.1 以保持既有引用） |
| 日期 | 2027-01-01（R2 返工，原 2026-12-06），Asia/Shanghai |
| 状态 | 施工方证据，**不是验收结论** |
| 交接 | [STA-20261206-003](../STA-20261206-003-C05-live-combat-fixes-v0.1.md)；R2 返工依据 T-0016/ACC-20261206-003 |
| 依据 | [ISS-20261206-001](../ISS-20261206-001-真模型实战发现问题清单-v0.1.md)、[PLN-20261206-003](../PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](../CHK-20261206-003-C05-live-combat-fixes-v0.1.md) |
| 起点分支／提交 | R1：`main` @ `729f19f` → `codex/c05-live-combat-fixes`；R2：`codex/c05-rework-01` @ `6ede3d9` |
| 环境 | Windows 11；Git Bash；Node `v24.14.0`；npm `11.9.0`；Chrome `C:/Program Files/Google/Chrome/Application/chrome.exe`；隔离 worktree `D:/opc/worktrees/T-0017`（`node_modules` 链接到主工作区，未读其内容）；未使用 `config.json` 真实 Key |
| 受测提交 | R1 `3b86c9236b60ea1da9d9775ebc1f181c11e87b31`；R2 返工提交见 `D:/opc/evidence/T-0017/CHANGES.md`（基于 `6ede3d9`） |

> 本文件只记录本次实际执行的命令、退出码与关键观察；未运行项已点名。R2 对 R1 中与实测不符的表述逐条更正，并记录 T-0017 的复现与返工证据。

## 1. R1 先红后绿逐项证据（2026-12-06，保留并标注更正）

### ISS-C05-01 · 转述他人查验误记成本人跳预言家

R1 新增测试（`test/backend/engine/rules/claim.test.js`，基线 `729f19f`）：

```js
assert.deepStrictEqual(kinds('3号给4号发金水'), []);        // 基线红：['seer:3:good']
assert.deepStrictEqual(kinds('1号引用3号给4号发金水'), []); // 基线红：['seer:3:good']
assert.deepStrictEqual(kinds('3号说4号金水'), []);          // 基线红：['seer:3:good']
assert.deepStrictEqual(kinds('听3号说4号好人'), []);        // 基线即绿（无事实模式命中）→ m-1，R2 已替换
assert.deepStrictEqual(kinds('4号金水'), ['seer:4:good']);
assert.deepStrictEqual(kinds('我是预言家，昨晚验了4号好人'), ['seer:0:self', 'seer:4:good']);
```

R1 记录的修前红输出（只对无空格句式成立）：

```text
AssertionError: 转述他人发金水不得记账
+ actual: [ 'seer:3:good' ]
- expected: []
```

**R2 更正**：R1 的修法（`hasOtherSeatInMatch` 只看正则匹配片段）未覆盖 ISS 原文「3 号给 4 号发金水」与带空格/逗号/引号写法，在 `6ede3d9` 仍误记（B-1，实测见 §2）；R1 “修后 6/6 绿”只代表当时 6 条断言通过，不代表 ISS 原文已修。R2 已在 6ede3d9 上重新先红并修复，见 §2.1。

### ISS-C05-02 · reflection / 决策撞 `LLM_OUTPUT_LIMIT`

R1 `reflection.test.js` 修前失败：反思 maxTokens 至少 4000，实际 2000（基线红）；修后 13/13 绿。

R1 修法：reflection 首发 `maxTokens 4000`、`hardCap 6000`；“先在心里推理，只输出最终 JSON”写入中文反思提示词；决策轻量补救 `1200/2000 → 2000/3000`。

**R2 更正**：(1) R1 称“决策预算断言同步”，实际只是把 `<=1200/<=2000` 上界放宽到 `<=2000/<=3000`，在 `729f19f` 同样成立，不构成决策侧先红证据；R2 改为与 `agent.js` 导出常量同源精确断言（m-4，见 §2.2）。(2) 英文反思提示词 R1 未同步；R2 已同步并补先红断言（m-5，见 §2.2）。

### ISS-C05-03 · 禁自救仍可点、错误只显示笼统文案

R1 `coach-locale.test.js` 修前失败：`Display.witchAntidoteUsable is not a function`；`i18n.test.js` 修前失败：`I18N.actionErrorMessage is not a function`；修后通过。

R1 修法：`web/shared/game-locale.js` 新增 `witchAntidoteUsable`/`witchSelfSaveBlocked`；`web/app.js`/`web/m/m.js` 女巫面板接线；`web/i18n.js` 新增 `actionErrorMessage` 并在桌面/手机 `afterActionFailure` 接上。

**R2 更正**：R1 仅有纯函数单测，接线层无直接断言（F3）；R2 补桌面/手机 `buildActionUI` 女巫面板与 `afterActionFailure` 400 透传的实跑断言，见 §3-F3（基线即绿，属回归钉子）。

### ISS-C05-04 · 改节奏重置已验证连接

修改 `model-connection.test.js`：连接字段变化作废 verified；非连接字段（`reasoningEffort/keepAlive/maxTokens/fastMaxTokens/temperature/llmChannels`）变化必须保留。修前红：

```text
AssertionError: 非连接字段不应作废已验证状态：{"reasoningEffort":"high"}
```

修法：`src/ai/gateway/transport/model-connection.js` 指纹只哈希 `CONNECTION_FIELDS`。修后 4/4 通过（R2 未改动，回归实跑通过）。

### ISS-C05-05 · 结算/历史展示 Token 与缓存

R1 新增 `fin07-contracts.test.js` 终局视图 `usageStats` 契约：修前红（字段缺失），修后绿。修法：`view-builder.js` 终局视图附四计数；`profile-history-routes.js` 历史分页附同结构；前端结算/手机总结/历史弹层展示。

**R2 更正**：R1 所称“历史弹层展示”在桌面端不成立——`historyPager` 重建 env 时丢弃 `onUsage`，用量行永不显示；手机端历史弹层无用量行（M-1）。R2 已修复并删除重复投影实现（m-3），补桌面/手机用量行与历史路由 `usageStats` 断言，见 §2.1、§3-M-1。

## 2. R2 返工先红后绿证据（2027-01-01，worktree @ 6ede3d9）

### 2.1 先红（只改测试、未改业务代码时实跑）

命令：

```bash
cd D:/opc/worktrees/T-0017 && node --test test/backend/engine/rules/claim.test.js test/frontend/desktop/desktop-public-history.test.js test/frontend/mobile-flow/mobile-history-flow.test.js test/backend/engine/decision/decision-budget.test.js test/backend/engine/decision/decision-evidence.test.js test/backend/ai/speech/speech-guard.test.js test/backend/ai/speech/reflection.test.js
```

结果：**退出码 1**；`ℹ tests 72 / pass 65 / fail 7`。7 项失败（6ede3d9 真红）：

| 用例 | 失败断言（实际输出） | 对应项 |
|---|---|---|
| `ISS-C05-01：转述他人查验不记成发言者本人跳预言家` | `AssertionError: 带空格转述不得记账`，actual `['seer:4:good']` expected `[]` | B-1 |
| `ISS-C05-05 桌面历史弹层用量行显示本局四计数…` | `AssertionError: 收到 usageStats 后用量行必须显示`（`hidden` 仍为 `true`） | M-1 |
| `ISS-C05-05 手机历史弹层同步展示本局聚合用量行…` | `AssertionError: 手机历史弹层必须渲染用量行节点`（actual `undefined`） | M-1 |
| `ISS-C05-02：中英文反思提示词都要求只输出最终 JSON…` | `AssertionError: 英文反思提示词必须同步「只输出最终 JSON」` | m-5 |
| `E1：轻量补救真的把档位压到最低、预算等于轻量补救档常量…` | `AssertionError: 补救重试预算必须等于 agent.js 的 CHEAP_RETRY_MAX_TOKENS，实际 2000`，expected `undefined` | m-4 |
| `real flow rejects invalid support, makes one bounded cheap correction…` | `actual 2000 expected undefined`（`CHEAP_RETRY_MAX_TOKENS` 未导出） | m-4 |
| `real flow corrects an explicit timeline contradiction once…` | `actual 2000 expected undefined`（同上） | m-4 |

另两项定位探针（`node -e` 直接调 `claimScan`，6ede3d9；退出码 0）：`"3 号给 4 号发金水" → ["seer:4:good"]`；`"1号引用「3 号给 4 号发金水」" → ["seer:4:good"]`；`"听3号说，4号金水" → ["seer:4:good"]`；`"3号和4号都是金水" → ["seer:4:good"]`（漏 3 号）；`"3号4号金水" → []`；`"我验了3号和4号，都是金水" → []`。该结果与 T-0016/VERDICT.md 的 B-1 复现一致。

### 2.2 修后绿（实跑）

命令（同一组测试 + 新增断言所在文件）：

```bash
cd D:/opc/worktrees/T-0017 && node --test test/backend/engine/rules/claim.test.js test/backend/engine/decision/decision-budget.test.js test/backend/engine/decision/decision-evidence.test.js test/backend/ai/speech/speech-guard.test.js test/backend/ai/speech/reflection.test.js test/frontend/desktop/desktop-public-history.test.js test/frontend/mobile-flow/mobile-history-flow.test.js test/frontend/desktop/desktop-game-language.test.js test/frontend/mobile-flow/mobile-decision-dialog.test.js test/backend/api/core/fin07-contracts.test.js test/frontend/cards-locale/content-locale-game.test.js
```

结果：**退出码 0**；`ℹ tests 145 / pass 145 / fail 0 / skipped 0`。

修复后 `claimScan` 定向探针（退出码 0，12 人局）：

| 输入 | 输出 |
|---|---|
| `3 号给 4 号发金水` | `[]` |
| `1号引用「3 号给 4 号发金水」` | `[]` |
| `听3号说，4号金水` | `[]` |
| `1号引用“3 号给 4 号发金水”` | `[]` |
| `1号说：3 号给 4 号发金水` | `[]` |
| `3号说，4号金水` | `[]` |
| `3号给4号发金水` | `[]` |
| `3号查杀，7号金水。` | `["seer:3:wolf","seer:7:good"]` |
| `4号金水` | `["seer:4:good"]` |
| `我是预言家，昨晚验了4号好人` | `["seer:0:self","seer:4:good"]` |
| `我是预言家，昨晚验了 4 号好人` | `["seer:0:self","seer:4:good"]` |
| `3号和4号都是金水` | `["seer:3:good","seer:4:good"]` |
| `3号4号金水` | `["seer:3:good","seer:4:good"]` |
| `我验了3号和4号，都是金水` | `["seer:3:good","seer:4:good"]` |
| `3号是金水，4号是金水` | `["seer:3:good","seer:4:good"]` |

### 2.3 修法摘要

- `src/engine/resolution/claims.js`：中文扫描前 `compactZh` 去空白；新增 `clauseBefore`/`insideQuote`/`reportedBefore`/`reportedInMatch`/`reportedMatch`，按**前置语境（听X说、X号说/报/引用、引号内、座位+给/跟…）+ 片段内「座位+转述动词+另一座位」**判定转述，不再仅看“第二个座位号”；`recordFact` 对匹配片段内并列座位逐座记账，并用 `PARALLEL_BEFORE` 处理「3号和4号都是金水」；`recordParallelCheck` 处理「我验了3号和4号，都是金水」；英文扫描仍在原文上进行。
- `web/app.js`：`openPcHistory` 构造统一 `env`（含 `onUsage: showUsage`），`pager: options => historyPager(options, env)`；`historyPager(options, extra)` 将 `extra` 合并进 `paginate` 的 env，`onUsage` 不再丢失。
- `web/m/m.js`：`openPcHistory` 新增 `usageLine`（class `hint pc-history-usage`，初始隐藏）与 `showUsage`（与桌面同口径调用 `review.usageSummary`）；`historyPager(options, extra)` 合并 `extra`（含 `onUsage`）。

### 2.4 既有 SSE 截止竞态（门禁阻塞项，随返工修复）

全量 `npm test`／`npm run gate` 在 `test/backend/engine/decision/decision-hard-limits.test.js`「响应头已到但 SSE 停滞」用例上偶发失败（`cancelled === false`）。基线 `6ede3d9` 经 `git stash -u` 对照已复现（见 §4 注）；本轮定位到直接成因后做了最小修复并补确定性先红用例（两文件均在 T-0017 允许路径 `src/**`、`test/**` 内，属门禁阻塞项，非 ISS 行为改动）：

- 成因（只对 `llm-attempt.js`／该用例临时插桩观察，插桩已全部还原）：负载下 `new Response(new ReadableStream(...))` 构造约耗时 96ms，fetch 在约 t=108ms 才返回，而 100ms 截止的定时器回调到约 t=113ms 才执行；`requestScope.run` 的 `check()` 以墙钟判定已到截止并抛 `LLM_DEADLINE`，但这份“定时器尚未触发、实际已过截止”的迟到响应体没有被取消，`cancelled` 保持 `false`。
- 修复：`src/ai/gateway/llm/llm-attempt.js` 的 `sendRequest` 在 `fetch(...)` 后链 `.then(res => { if (env.attemptScope.signal.aborted || Date.now() >= env.attemptDeadline) discardLateResponse(res, env.attemptScope.signal); return res; })`；`discardLateResponse` 仅在 `res.body.cancel` 存在时调用并吞掉取消失败，随后仍返回 `res` 交给作用域 `check()` 以原错误码（`LLM_DEADLINE`/中止）拒绝；未到截止的正常路径行为不变。
- 确定性先红用例：`decision-hard-limits.test.js` 新增「响应体在截止后才返回：迟到的响应体同样被取消，不把连接/流挂在半路」（fakeFetch 延迟 150ms 返回 SSE 流，截止 50ms）。在 `6ede3d9`（无上述修复、仅有新用例）实跑**红**：`AssertionError: 截止后才返回的响应体也必须取消（否则连接/流泄漏）`；加修复后**绿**，且 `decision-hard-limits.test.js` 17/17 通过。

## 3. 随返工项与纠偏（T-0017）

| 项 | 处理 | 证据 |
|---|---|---|
| m-1 | 删除非先红用例 `听3号说4号好人`，替换为真红用例 `3 号给 4 号发金水`、`1号引用「3 号给 4 号发金水」`、`1号说：3 号给 4 号发金水`、`1号引用“3 号给 4 号发金水”`、`3 号给 4 号发查杀`、`听3号说，4号金水`、`3号说，4号金水` | `claim.test.js` §ISS-C05-01；§2.1 红 / §2.2 绿 |
| m-2 | 新断言：①桌面历史弹层用量行（`desktop-public-history.test.js`，含显示值精确匹配与无用量隐藏）；②手机历史弹层用量行（`mobile-history-flow.test.js`）；③历史路由 `GET …/history` 返回 `usageStats` 四计数且不含 `llmStats`/内部字段（`fin07-contracts.test.js` 新增用例） | 桌面/手机在 6ede3d9 红、修复后绿；历史路由用例在 6ede3d9 即绿（回归钉子，R1 已实现） |
| m-3 | 新增 `src/profiles/display/usage-stats.js`，导出 `publicUsageStats(stats)` 与 `usageStatsOf(game)`；`view-builder.js` 改用 `publicUsageStats(game.llmStats)`；`profile-history-routes.js` 改用 `usageStatsOf(history.game)`；删除两处重复归一化；`src/profiles/display/README.md` 登记新文件 | structure-gate 0/0/0；fin07 终局+历史两条契约绿 |
| m-4 | `src/ai/agent/agent.js` 导出 `CHEAP_RETRY_MAX_TOKENS`/`CHEAP_RETRY_HARD_CAP`；`decision-budget.test.js`（用例改名“预算等于轻量补救档常量”）、`decision-evidence.test.js`、`speech-guard.test.js` 改为精确等值断言 | 6ede3d9 红（expected `undefined`，见 §2.1）；修复后绿 |
| m-5 | `src/ai/agent/prompts/prompts-en.js` 的 `reflection` 同步加入 “Think through your reasoning silently first and output only the final JSON; do not print your reasoning, headings or Markdown.” | `reflection.test.js` 新增中英文提示词断言：6ede3d9 红（见 §2.1），修复后绿 |
| m-6 / F1 | 并列座位不再被“第二个座位号”误伤：`3号和4号都是金水`、`3号4号金水`、`我验了3号和4号，都是金水` 均记 3 与 4；`3号是金水，4号是金水` 保留两条；`我第一晚验了3号好人，第二晚验了4号好人` 保持两条 | §2.2 探针表 + `claim.test.js` |
| F3 | 新增接线层实跑断言：`desktop-game-language.test.js` 实跑桌面 `buildActionUI` 女巫面板（禁自救无可用解药按钮 + 显示 “Self-save is not allowed in this match”；救他人/允许自救仍有按钮）与桌面/手机 `afterActionFailure` 在 400 时把 `本局规则不允许女巫自救` 写入提示；`mobile-decision-dialog.test.js` 实跑手机 `buildActionUI` 女巫面板（解药键 disabled、无提交回调、点击救他人/允许自救提交 `{antidote:true,poison:0}`） | 3 条新用例在 6ede3d9 即绿（实现 R1 已存在），属回归钉子；不冒充先红 |
| 文档纠偏 | 本 EVD 更正 R1 先红叙述；CHK/DEL 更正“转述/引用不记账”“桌面历史弹层展示”的过度声明与门禁数字；T-0016 `TEST.md` §4-F1 括注失实已附返工勘误 | 见各文档 |
| 门禁阻塞（既有 SSE 截止竞态） | `src/ai/gateway/llm/llm-attempt.js` 迟到响应体取消 + `decision-hard-limits.test.js` 新增确定性用例（2474→2475 条）；修复后 `npm test` 连续 3 次全绿、`npm run gate` 17 步全过 | §2.4；`decision-hard-limits.test.js` 17/17 |

## 4. 全量门禁（R2 返工本次实跑）

| 命令 | 本次观察 | 退出码 |
|---|---|---:|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `node --test`（11 个改动/新增断言所在测试文件） | `tests 145 / pass 145 / fail 0 / skipped 0` | 0 |
| `node --test test/backend/engine/decision/decision-hard-limits.test.js` | `tests 17 / pass 17 / fail 0`（含新增的迟到响应体取消用例） | 0 |
| `npm test`（修复后连续 3 次） | 3 次均 `tests 2475 / pass 2475 / fail 0 / cancelled 0 / skipped 0 / todo 0` | 0 |
| `npm run gate`（最终树） | **17 步全过**：lint 539 文件；eslint 0 error / 7 既有 warning；rules/i18n/audio 通过；coverage 全局 94.73/88.21/92.56、API 96.19/88.47；eval/eval:contract/eval:speech/eval:quality 通过（quality 128/128）；brand 71/71；version；guards（pin 4 文件通过、守卫通过）；structure 0/0/0；discovery；e2e 全过；tmp:residue 子进程 `pass 2475 / fail 0` | 0 |
| `WW_CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe" npm run ui:check -- --full` | 730 条 ✓ / 0 条 ✗ / 0 跳过；`全程无未捕获 JS 异常 — 共 0 条｜预期外 0 条`；`无 console.error/warning`；`界面验收全部通过` | 0 |
| `git status --porcelain=v2 --untracked-files=all`（提交后） | 空输出（`logs/`、`output/playwright/` 被 `.gitignore` 忽略） | 0 |

> 过程记录：worktree 初次 `npm test`（修复前）失败 2 条：既有 `eslint-scope` 用例要求被忽略的运行产物目录 `output/playwright/`（新 worktree 初始不存在），以及既有 SSE 取消时序用例；在 worktree 内创建该被忽略空目录（未入库）后重跑通过（2474/0），再于基线 `6ede3d9` 经临时 `git stash -u` 对照连跑 `npm test` 2 次：第 1 次即以 `decision-hard-limits.test.js`「响应头已到但 SSE 停滞」失败（`tests 2467 / pass 2466 / fail 1`），第 2 次通过（2467/0），确认该偶发失败在基线存在；修复前同树又复现 2 次。按 §2.4 修复迟到响应体取消后，`npm test` 连续 3 次全绿（2475/2475），`npm run gate` 一次通过。`output/playwright/` 是既有 `eslint-scope` 用例要求的被忽略运行产物目录，本轮仅在 worktree 内创建该被忽略空目录、未入库。复验时若在 coverage 步偶发失败，请重跑确认。

## 5. 未运行／不冒充

- **未运行真实模型付费复测**：C05 的最终验收要求独立验收方在用户窗口内用真实模型跑 1 局；R2 未调用真实 Key、未把 `config.json` 或 Key 写入代码/日志/截图。
- 未打包、未升版本、未合并 `main`、未推送、未自签 `ACC`。
- 真浏览器通过只证明界面与离线/Mock 链路；真实模型下的 `LLM_OUTPUT_LIMIT` 频率需独立复测确认。
- `ui:check --full` 未新增“女巫禁自救待行动”“历史弹层用量行”真浏览器场景；二者由 §3-F3、§2 的 vm 接线断言覆盖。
- 未做真机手机浏览器验证（`ui:check --full` 用桌面 Chrome 模拟移动视口/UA）。
