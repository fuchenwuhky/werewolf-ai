# C02 施工与验收清单

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261205-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-05，Asia/Shanghai |
| 状态 | **施工完成（含 DEC-20261205-005 限期例外）；独立 R2 ACC PASS** |
| 依据 | [PLN-20261205-001](PLN-20261205-001-C02-backend-debt-v0.1.md)、[DEC-20261205-004](../../../decisions/DEC-20261205-004-启动C02后端结构债收口决定-v1.0.md)、[DEC-20261205-005](../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md) |

## 1 阶段清单

| 阶段 | 内容 | 施工 | 验收 | 证据 |
|---|---|---|---|---|
| P0 | 复核候选基线：C01 旧交付、R1 A/B/C1/C2/C3 证据、当前门禁 | 施工完成 | 未开始 | `RES-20261205-001`；本次 `npm run gate` 退出 0 |
| P1-1 | `src/ai/accounting` 15/15：`pricing.js` 注释与拆分、`tokens.js` `isWide`、device ledger 拆分与参数对象 | 施工完成 | 未开始 | 两批提交；结构债 164→149；`npm test` 2462/0；lint 通过 |
| P1-2 | `src/ai/learning`＋`src/ai/gateway/transport/provider-capabilities` 16 项：能力表 6 注释、经验池 4 注释＋1 复杂度、局终教训 5 注释 | 施工完成 | 未开始 | 本次提交；结构债 149→133；`npm test` 2462/0 |
| P1-3 | `src/ai/agent/persona` 9 项：`spotlight` 4、`strategies` 3、`personalities` 2 | 施工完成 | 未开始 | 本次提交；结构债 133→124；`npm test` 2462/0 |
| P1-4 | `src/ai/agent/prompts`＋`decision` 15 项：`system-prompts` 7、`candidate-selector` 5、`budget-escalator` 3 | 施工完成 | 未开始 | 本次提交；结构债 124→109；`npm test` 2462/0 |
| P1-5 | `src/ai/scheduling/budgets/request-budget`＋`src/ai/context/context-transcript` 14 项：预算 7 注释、实录 7（2 复杂度＋5 回调） | 施工完成 | 未开始 | 本次提交；结构债 109→95；`npm test` 2462/0 |
| P1-6 | `src/ai/scheduling` 7 项：`effort` 2、`scheduler-keys` 3、`scheduler-queue` 2 | 施工完成 | 未开始 | 本次提交；结构债 95→88；`npm test` 2462/0 |
| P1-7 | `shadow-adapter` 7、`consistency` 2、`stream` 1、`llm-error` 2，共 12 项 | 施工完成 | 未开始 | 本次提交；结构债 88→76；`npm test` 2462/0 |
| P1-8 | `prompts.js` 4 项（3 回调＋1 参数对象）＋`agent-json` 2 项（复杂度/嵌套） | 施工完成 | 未开始 | 本次提交；结构债 76→70；`npm test` 2462/0 |
| P1-9 | `agent-telemetry` 2、`llm-payload` 3，共 5 项 | 施工完成 | 未开始 | 本次提交；结构债 39→34 |
| P1-10 | `src/ai` 最后 4 项（`taskInstruction` 2、`decision-evidence` 2） | 施工完成（DEC-005 例外） | 未开始 | 未清零，逐项入 DEC-005 |
| P3-1 | `src/` 根级＋`server.js` 10 项（`server.js` 3、`static.js` 7） | 施工完成 | 未开始 | 本次提交；结构债 34→24 |
| P3-2 | `test/` 密度 6 项 | 施工完成（DEC-005 例外） | 未开始 | 测试树重组延后 C03 |
| P4-1 | `scripts/checks/backend/structure-gate.js` 复杂度 1 项 | 施工完成 | 未开始 | 本次提交；结构债 24→23 |
| P2-1 | `src/engine/resolution/damage` 5 条注释＋`review-assessment` 4 条注释 | 施工完成 | 未开始 | 本次提交；结构债 70→61 |
| P2-2 | `ruleset` 5、`claims` 5，共 10 项 | 施工完成 | 未开始 | 本次提交；结构债 61→51 |
| P2-3 | `game-serialization` 7、`flow-ask` 5，共 12 项 | 施工完成 | 未开始 | 本次提交；结构债 51→39 |
| P2-4 | `src/engine` 其余 13 项 | 施工完成（8 清＋5 例外） | 未开始 | 结构债 23→15；5 项入 DEC-005 |
| P2 | `src/engine` 44 项 | 施工完成（含例外） | 未开始 | 39 清＋5 例外 |
| P3 | 根级＋`server.js` 10、test 密度 6 | 施工完成（含例外） | 未开始 | 根级全清；密度 6 入 DEC-005 |
| P4 | RF-C7 C：checks＋eval 收口、顶层 scripts 豁免、基线收缩 | 施工完成（checks＋分母；eval 入 DEC-005） | 未开始 | 基线收缩 218+75→15；eval 延后 C03 |
| P5 | R1 DEL/EVD＋独立 R2 ACC | R1 完成；R2 PASS | 已通过 | [DEL](delivery/DEL-20261205-001-C02-backend-debt-v0.1.md)、[EVD](delivery/EVD-20261205-001-C02-backend-debt-v0.1.md)、[ACC](delivery/review-r2/ACC-20261205-001-C02-backend-debt-v0.1.md) |

## 2 当前债务

| 范围 | 当前 | 目标 |
|---|---:|---:|
| `src/ai` | 4（DEC-005） | 0 |
| `src/engine` | 5（DEC-005） | 0 |
| `src/` 根级＋`server.js` | 0 | 0 |
| `test/` 密度 | 6（DEC-005） | 0 |
| `scripts/` | 0 | 0 |
| **合计** | **15（全部限期例外）** | **0** |

## 3 已裁决口径

- RF-C7：**C**（治理 `scripts/checks/**`＋`scripts/eval/**`；`scripts/*.js` 按原 PLN §4 豁免，需在 P4 写 DEC 并修正分母）。
- RF-C7 落地：checks 已纳入；顶层 scripts 豁免；eval 入 DEC-005 延后 C03；当前分母不含 eval。
- 剩余 15 项：按 [DEC-20261205-005](../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md) 逐项限期例外，截止 2027-03-31。
- 候选基线：`f42f57a`（代码 `e3c3168`）；复核通过前不算已验收。
- 审批：DEC-20261205-004 记录用户直接授权；施工方不自签 ACC。

## 4 停工记录

无。若出现未预期失败、合同冲突或需扩范围，按 PLN §6 立即停并写 ISS。
