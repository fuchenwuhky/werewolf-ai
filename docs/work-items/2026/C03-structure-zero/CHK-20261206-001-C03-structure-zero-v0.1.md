# C03 检查清单（CHK）

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261206-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **提交待验收**（[DEC-20261206-003](../../../decisions/DEC-20261206-003-C03开工批准决定-v1.0.md)） |
| 依据 | [PLN-20261206-001](PLN-20261206-001-C03-structure-zero-v0.1.md)、[RMP-20261206-001](RMP-20261206-001-C03-structure-zero-v0.1.md) |

## 1. 15 项结构债逐项清零台账

| # | 对象 | 规则 | 起点值 | 目标 | 施工状态 | 验收状态 |
|---:|---|---|---|---|---|---|
| 1 | `test/backend/ai` | density | 32 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 2 | `test/backend/api` | density | 36 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 3 | `test/backend/contracts` | density | 17 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 4 | `test/backend/data` | density | 25 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 5 | `test/backend/engine` | density | 47 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 6 | `test/frontend` | density | 78 > 8 | ≤ 8 | 施工完成 | 未开始 |
| 7 | `src/ai/agent/decision/decision-evidence.js` (`build`) | complexity | 29 | ≤ 10 | 施工完成 | 未开始 |
| 8 | `src/ai/agent/decision/decision-evidence.js` (`render`) | complexity | 30 | ≤ 10 | 施工完成 | 未开始 |
| 9 | `src/ai/agent/prompts/prompts.js` (`taskInstruction`) | max-lines | 118 | ≤ 60 | 施工完成 | 未开始 |
| 10 | `src/ai/agent/prompts/prompts.js` (`taskInstruction`) | complexity | 64 | ≤ 10 | 施工完成 | 未开始 |
| 11 | `src/engine/game/decision-history.js` (`replay`) | complexity | 34 | ≤ 10 | 施工完成 | 未开始 |
| 12 | `src/engine/phases/flow.js` (`runGameInner`) | complexity | 23 | ≤ 10 | 施工完成 | 未开始 |
| 13 | `src/engine/resolution/flow-death.js` (`settleDeath`) | complexity | 26 | ≤ 10 | 施工完成 | 未开始 |
| 14 | `src/engine/resolution/review-assessment.js` (`evaluateAssessments`) | max-lines | 79 | ≤ 60 | 施工完成 | 未开始 |
| 15 | `src/engine/resolution/review-assessment.js` (`evaluateAssessments`) | complexity | 39 | ≤ 10 | 施工完成 | 未开始 |

## 2. RF-C7 C 第二步（`scripts/eval/**` 纳管）

| 检查项 | 起点 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|---|
| `scripts/checks/backend/structure.js` 纳管 `scripts/eval` | `OUT_OF_SCOPE` | 纳入 `AREAS` | 施工完成 | 未开始 |
| `scripts/eval/**` 6 个 JS 文件结构合规 | 未纳管 | 0 违规 | 施工完成 | 未开始 |
| `structure-baseline.json` 收缩 | 15 条 | 0 条（空基线） | 施工完成 | 未开始 |
| `eval` / `eval:contract` / `eval:speech` / `eval:quality` | 通过 | 全部通过 | 施工完成 | 未开始 |

## 3. 全量门禁与边界

| 检查项 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | 退出码 0；`problems=0, historical=0, fresh=0` | 施工完成 | 未开始 |
| `npm test` | 退出码 0；pass ≥ 2462 / fail 0 / skip 0 | 施工完成 | 未开始 |
| `npm run gate` | 退出码 0；全步骤通过 | 施工完成 | 未开始 |
| 边界：`web/**`、`package.json`、`app/`、`desktop/`、`release-version.json` | C03 范围 diff 为空 | 施工完成 | 未开始 |
