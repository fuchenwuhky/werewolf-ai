# C05 真模型实战问题修复 · 交付说明（DEL）

> 接班登记：实际智能体 **DeepSeek Harness**；工具 **pwsh / Node.js v24.14.0 / Chrome（ui:check）**；模型 **deepseek-flash（未独立核验）**。收到交接：[STA-20261206-003](../STA-20261206-003-C05-live-combat-fixes-v0.1.md)。

| 项目 | 内容 |
|---|---|
| 文档编号 | DEL-20261206-003 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **提交待验收**（施工方自述，不是验收结论） |
| 起点分支／提交 | `main` @ `729f19f` → 新分支 `codex/c05-live-combat-fixes` |
| 依据 | [PLN-20261206-003](../PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](../RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](../CHK-20261206-003-C05-live-combat-fixes-v0.1.md) |
| 证据 | [EVD-20261206-003](EVD-20261206-003-C05-live-combat-fixes-v0.1.md) |
| 边界 | 未改 `main`、未推送、未打包；未写入 `config.json` 或 API Key |

## 1. 交付结论

5 项 ISS 均按“先写会红的测试、再改代码”完成施工：

| 问题 | 修复结果 |
|---|---|
| `ISS-C05-01` | `claims.js` 增加转述/引用防护：含第二个座位的查验片段不再记成发言者本人宣称；本人金水/自认保留。`claim.test.js` 修前红、修后 6/6 绿 |
| `ISS-C05-02` | reflection `maxTokens 2000→4000`、`hardCap 2000→6000`，提示词禁输出推理过程；决策轻量补救预算 `1200/2000→2000/3000`。reflection 预算用例修前红、修后绿 |
| `ISS-C05-03` | 女巫禁自救时前端不渲染可用自救按钮并标注原因；动作失败优先透传服务端具体原因。两个前端单测修前红、修后绿 |
| `ISS-C05-04` | 连接指纹只认 `baseUrl/apiKey/apiKeys/model/modelFast`；改节奏/预算/超时不再清空已验证状态。`model-connection.test.js` 修前红、修后 4/4 绿 |
| `ISS-C05-05` | 终局视图与历史分页附四计数 `usageStats`；桌面结算/手机总结/历史弹层展示；玩家视图仍不带 `llmStats`。契约测试修前红、修后绿 |

## 2. 全量门禁（本次实跑）

| 命令 | 结果 | 退出码 |
|---|---|---:|
| `node scripts/checks/backend/structure-gate.js --json` | `problems=0, historical=0, fresh=0` | 0 |
| `npm test` | **2467 过 / 0 失败 / 0 跳过** | 0 |
| `npm run gate` | **17 步全过**（lint 538 文件；eslint 0 error/7 豁免 warning；coverage 94.72/88.19/92.56；structure 0/0/0；e2e 全过；tmp:residue 2467/0） | 0 |
| `npm run ui:check -- --full` | 界面验收全部通过；**0 未捕获异常、0 console.error/warning** | 0 |
| `git status --porcelain=v2` | 提交后空输出 | 0 |

## 3. 改动文件

- 后端：`src/engine/resolution/claims.js`、`src/ai/agent/reflection/agent-reflection.js`、`src/ai/agent/prompts/prompts.js`、`src/ai/agent/agent.js`、`src/ai/gateway/transport/model-connection.js`、`src/api/domains/games/review/view-builder.js`、`src/api/domains/profiles/profile-history-routes.js`。
- 前端：`web/app.js`、`web/m/m.js`、`web/i18n.js`、`web/shared/game-locale.js`、`web/shared/public-history-ui.js`。
- 测试：claims、reflection、model-connection、fin07、decision-budget、speech-guard、decision-evidence、engine、coach-locale、i18n 等 10 个测试文件新增/同步断言；`shared-module-handoff.md` 导出快照同步。
- 未新增 npm 依赖；`package.json`／`package-lock.json` 未改。

## 4. 本地提交

- 分支：`codex/c05-live-combat-fixes`（从 `main` 729f19f 切出）。
- 施工提交：`3b86c9236b60ea1da9d9775ebc1f181c11e87b31`（`fix(c05): close five live-combat defects with red-first tests`）；本 DEL/EVD 的哈希回填提交随后追加。
- 未推送、未合并 `main`、未自签 ACC。

## 5. 未运行／不冒充

- **未运行真实模型付费复测**：需独立验收方在用户窗口内用真实模型跑 1 局，重点复核 5 项是否闭环、`LLM_OUTPUT_LIMIT` 频率是否下降；施工方不冒充。
- 未打包、未升版本、未安装/停宿主、未写真实业务库。
- 真浏览器通过覆盖桌面/手机、离线、Mock 与 UI 断言；不等于真实模型质量或真实付费链路的完整结论。
