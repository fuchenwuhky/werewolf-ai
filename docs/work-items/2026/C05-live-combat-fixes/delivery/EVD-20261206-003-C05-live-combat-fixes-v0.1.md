# C05 真模型实战问题修复 · 施工证据（EVD）

| 项目 | 内容 |
|---|---|
| 文档编号 | EVD-20261206-003 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | 施工方证据，**不是验收结论** |
| 交接 | [STA-20261206-003](../STA-20261206-003-C05-live-combat-fixes-v0.1.md) |
| 依据 | [ISS-20261206-001](../ISS-20261206-001-真模型实战发现问题清单-v0.1.md)、[PLN-20261206-003](../PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](../CHK-20261206-003-C05-live-combat-fixes-v0.1.md) |
| 起点分支／提交 | `main` @ `729f19f` → 新分支 `codex/c05-live-combat-fixes` |
| 环境 | Windows；Node `v24.14.0`；Chrome（ui:check 真浏览器）；隔离临时数据目录；未使用 `config.json` 真实 Key |
| 受测提交 | `3b86c9236b60ea1da9d9775ebc1f181c11e87b31`（`fix(c05): close five live-combat defects with red-first tests`） |

> 本文件只记录本次实际执行的命令、退出码与关键观察；未运行项已点名。

## 1. 先红后绿逐项证据

### ISS-C05-01 · 转述他人查验误记成本人跳预言家

新增测试（`test/backend/engine/rules/claim.test.js`）：

```js
assert.deepStrictEqual(kinds('3号给4号发金水'), []);
assert.deepStrictEqual(kinds('1号引用3号给4号发金水'), []);
assert.deepStrictEqual(kinds('3号说4号金水'), []);
assert.deepStrictEqual(kinds('听3号说4号好人'), []);
// 保留本人直接宣称
assert.deepStrictEqual(kinds('4号金水'), ['seer:4:good']);
assert.deepStrictEqual(kinds('我是预言家，昨晚验了4号好人'), ['seer:0:self', 'seer:4:good']);
```

修前红（实际输出）：

```text
AssertionError: 转述他人发金水不得记账
+ actual: [ 'seer:3:good' ]
- expected: []
```

修法：`src/engine/resolution/claims.js` 在 `scanChineseFacts` 增加 `hasOtherSeatInMatch()`：匹配片段里出现第二个座位号（“3号给4号…”）时不再把该查验记到发言者账上；本人单座位宣称仍保留。

修后：`node --test test/backend/engine/rules/claim.test.js` → **6/6 通过**。

### ISS-C05-02 · reflection / 决策撞 `LLM_OUTPUT_LIMIT`

新增测试（`test/backend/ai/speech/reflection.test.js`）记录调用参数并断言：

```text
修前失败：反思 maxTokens 至少 4000，实际 2000（ISS-C05-02 真实对局 2000 全被思考耗尽）
```

修法：
- `src/ai/agent/reflection/agent-reflection.js`：reflection 首发 `maxTokens 4000`、`hardCap 6000`，保留一次放大重试空间；
- `src/ai/agent/prompts/prompts.js`：反思提示词明确“先在心里推理，只输出最终 JSON；不要输出推理过程、标题或 Markdown”；
- `src/ai/agent/agent.js`：决策轻量补救预算 `1200/2000 → 2000/3000`，给已判定格式错误后的最后一次重试留出输出空间；
- `test/backend/engine/rules/engine.test.js`、`test/backend/engine/decision/decision-budget.test.js`、`test/backend/ai/speech/speech-guard.test.js`、`test/backend/engine/decision/decision-evidence.test.js` 同步断言新预算。

修后：reflection 用例 **13/13 通过**（含新增预算用例）；决策预算/证据用例全绿。

### ISS-C05-03 · 禁自救仍可点、错误只显示笼统文案

新增测试（`test/frontend/cards-locale/coach-locale.test.js`）：

```text
修前失败：Display.witchAntidoteUsable is not a function
```

修后：
- `web/shared/game-locale.js` 新增并导出 `witchAntidoteUsable`、`witchSelfSaveBlocked` 两个纯判断；
- `web/app.js` / `web/m/m.js` 女巫面板用这两个纯函数决定是否渲染/标注“自救”按钮；
- `web/i18n.js` 新增 `actionErrorMessage`，动作失败优先读 `error.response` 的服务端具体原因；桌面/手机 `afterActionFailure` 接上（测试替身缺新方法时回退旧 `errorMessage`）。

新增测试（`test/frontend/i18n-layout/i18n.test.js`）：

```text
修前失败：I18N.actionErrorMessage is not a function
修后：服务端 400 的「本局规则不允许女巫自救」优先于「请求不合法」
```

两文件定向复跑全绿。

### ISS-C05-04 · 改节奏重置已验证连接

修改 `test/backend/ai/model/model-connection.test.js`：连接字段（`baseUrl/apiKey/apiKeys/model/modelFast`）变化必须作废 verified；非连接字段（`reasoningEffort/keepAlive/maxTokens/fastMaxTokens/temperature/llmChannels`）变化必须保留。

修前红：

```text
AssertionError: 非连接字段不应作废已验证状态：{"reasoningEffort":"high"}
```

修法：`src/ai/gateway/transport/model-connection.js` 的指纹只哈希 `CONNECTION_FIELDS`；`apiKeys` 排序归一。`path` 末端的 API 级断言同时验证 `PUT /api/config {maxTokens:9000}` 后 `connectionStatus` 仍为 `verified`。

修后：`model-connection.test.js` **4/4 通过**。

### ISS-C05-05 · 结算/历史展示 Token 与缓存

新增契约测试（`test/backend/api/core/fin07-contracts.test.js`）：已结束对局玩家视图必须给出

```json
{"calls":4,"promptTokens":122666,"cachedTokens":56704,"completionTokens":26714}
```

且不得带 `llmStats`/内部字段。修前红（字段缺失），修后绿。

修法：
- `src/api/domains/games/review/view-builder.js`：终局视图增加只含四计数的 `usageStats`；上帝字段 `llmStats` 仍只给上帝；
- `src/api/domains/profiles/profile-history-routes.js`：历史分页响应附同一份 `usageStats`；
- `web/app.js` 结算首层与 `web/m/m.js` 手机总结显示本局用量；`web/shared/public-history-ui.js` 在历史读取第一页时回传 `onUsage`，桌面历史弹层展示；
- `web/shared/game-locale.js` 新增 `review.usage/review.usageSummary` 中英双语键；`shared-module-handoff.md` 导出快照同步。

## 2. 全量门禁

| 命令 | 本次观察 | 退出码 |
|---|---|---:|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `npm test` | `tests 2467 / pass 2467 / fail 0 / skipped 0` | 0 |
| `npm run gate` | 17 步全过（lint 538、eslint 0 error/7 豁免 warning、coverage 94.72/88.19/92.56、structure 0/0/0、e2e 全过、tmp:residue 2467/0） | 0 |
| `npm run ui:check -- --full` | 界面验收全部通过；0 未捕获异常、0 console.error/warning | 0 |
| `git status --porcelain=v2` | 提交后空输出 | 0 |

## 3. 未运行／不冒充

- **未运行真实模型付费复测**：C05 的最终验收要求独立验收方在用户窗口内用真实模型跑 1 局；施工方未调用真实 Key、未把 `config.json` 或 Key 写入代码/日志/截图。
- 未打包、未升版本、未合并 `main`、未推送、未自签 `ACC`。
- 真浏览器通过只证明界面与离线/Mock 链路；真实模型下的 `LLM_OUTPUT_LIMIT` 频率需独立复测确认。
