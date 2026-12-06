# C03 施工路线图（RMP）

| 项目 | 内容 |
|---|---|
| 文档编号 | RMP-20261206-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **已批准执行**（[DEC-20261206-003](../../../decisions/DEC-20261206-003-C03开工批准决定-v1.0.md)） |
| 依据 | [PLN-20261206-001](PLN-20261206-001-C03-structure-zero-v0.1.md)、[DEC-20261206-002](../../../decisions/DEC-20261206-002-C03计划批准决定-v1.0.md) |
| 维护角色 | 计划与验收 |

---

## 1. 施工批次与顺序

| 批次 | 处理对象 | 具体做法 | 本地提交与自测 |
|---|---|---|---|
| **P0** | 起点核对 | 在 `codex/c03-backend-structure-zero` 实跑 `npm test` 与 `structure-gate.js --json`，留痕 2462/0 与 15 项基线 | 只读核对，不改码 |
| **P1** | `src/ai` 4 项 | 1) `src/ai/agent/decision/decision-evidence.js` 拆出 `build`/`render` 辅助函数（复杂度 ≤10）；<br>2) `src/ai/agent/prompts/prompts.js` 将 `taskInstruction` 25 种任务提示词拆为映射表/处理器（函数 ≤60 行、复杂度 ≤10） | 小批提交；AI 相关单测 + `npm test` 2462/0 + `structure-gate` 减 4 项 |
| **P2** | `src/engine` 5 项 | 1) `decision-history.js` 拆分 `replay`（≤10）；<br>2) `flow.js` 拆分 `runGameInner`（≤10）；<br>3) `flow-death.js` 拆分 `settleDeath`（≤10）；<br>4) `review-assessment.js` 拆分 `evaluateAssessments`（≤60 行、≤10） | 每文件或同域小批提交；`npm test` 2462/0 + `e2e` 21 项通过 + `structure-gate` 减 5 项 |
| **P3** | `test/` 6 个密度目录 | 将 `test/backend/ai`(32)、`api`(36)、`contracts`(17)、`data`(25)、`engine`(47)、`test/frontend`(78) 按子域拆入子目录（每叶目录 ≤8 文件，补齐 `README.md`），同步更新内部 `require` 相对路径 | **移动与路径修正独立提交，不改测试断言**；`discovery:check` 248 文件/2341 用例不变；`npm test` 2462/0 |
| **P4** | `scripts/eval/**` | 将 `scripts/eval` 加入 `scripts/checks/backend/structure.js` 的 `AREAS`（从 `OUT_OF_SCOPE` 移除），拆分/补注释清理存量违规（含 `quality-scenarios.js` 场景数据与逻辑分离），同步收缩 `structure-baseline.json` 至空（0 项） | `npm run eval`、`eval:contract`、`eval:speech`、`eval:quality` 全过；`structure-gate.js --json` 输出 `problems=0, historical=0, fresh=0` |
| **P5** | 交付与验收 | 施工方输出 `DEL`/`EVD`（含完整退出码与实测文本）；计划与验收方独立检出重跑全链并签发 `ACC` | `npm test`、`npm run lint`、`npm run gate` 全部退出码 0 |

## 2. 止损与升级条件

- 若某批重构后 `npm test`、`e2e` 或 `eval:*` 出现行为差异：立即停止向下批推进，定位并修复等价性后再提交。
- 若发现必须修改 `web/**` 或依赖或阈值才能继续：立即停工写 `ISS` 上报计划方，不得擅自改阈值或放宽门禁。
