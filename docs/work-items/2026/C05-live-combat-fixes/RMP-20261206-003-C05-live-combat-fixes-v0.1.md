# C05 施工路线图（RMP）

| 项目 | 内容 |
|---|---|
| 文档编号 | RMP-20261206-003 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **已编制（供人工转交施工方）** |
| 依据 | [PLN-20261206-003](PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[ISS-20261206-001](ISS-20261206-001-真模型实战发现问题清单-v0.1.md)、[DEC-20261206-008](../../../decisions/DEC-20261206-008-C05计划批准决定-v1.0.md) |
| 维护角色 | 计划与验收 |

---

## 1. 施工批次与顺序

| 批次 | 处理对象 | 具体做法 | 退出条件 |
|---|---|---|---|
| **S0 建分支** | 工作分支 | 从 `main` 切出新分支 `codex/c05-live-combat-fixes` | 分支干净、基线清楚 |
| **S1 `ISS-C05-01`（声称误判）** | `src/engine/resolution/claims.js` | 先补会红的单测（覆盖「3号给4号发金水」「听3号说4号好人」等转述句式不被抽为发言者本人跳预言家），再修抽取逻辑；保留真本人宣称（「我是预言家，昨晚验了4号好人」） | 新增单测先红后绿；`npm test` 全过 |
| **S2 `ISS-C05-02`（输出超限）** | `src/ai/agent/agent.js`、`src/ai/agent/prompts/`、`src/ai/gateway/llm/` | 排查 `reflection` 与 `decision` 在 `deepseek-chat` 下触发 `LLM_OUTPUT_LIMIT` 的具体预算与提示词上限，调整 `reflection` / 决策的输出预算与精简 JSON 收敛要求，先补单测验证预算配置与截断处理再改代码 | 对应单测先红后绿；`eval:*` 全过 |
| **S3 `ISS-C05-03` & `04` & `05`（前端/衔接）** | `web/`、`src/api/`、`src/engine/phases/flow-validate.js` | 1) 禁自救时禁用/标注自救按钮，且前端错误横幅优先透传服务端具体报错文案；<br>2) 建局切换节奏档位保存配置时，未改 `baseUrl`/`apiKey`/`model`/`modelFast` 则保留 `connectionStatus`；<br>3) 结算与历史摘要展示本局聚合 Token/缓存计数（无任何密钥） | 先补会红测试（后端/前端单测或 UI 断言）再改；`ui:check -- --full` 0 异常 |
| **S4 交付** | 全部改动 | 实跑 `structure-gate`（0/0/0）、`npm test`、`npm run gate`、`npm run ui:check -- --full`，更新 `CHK-20261206-003`，编写 `DEL-20261206-003` 与 `EVD-20261206-003` 并本地提交 | 工作区干净；不自签 `ACC`、不合并 `main`、不推送 |
| **S5 独立验收** | 计划与验收 | 独立重跑全套门禁 + 真模型实战复测 1 局，出具 `ACC-20261206-003` | 5 项全部关闭后由用户决定合并 `main` |
