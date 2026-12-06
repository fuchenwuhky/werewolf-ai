# C03 结构债清零与评测脚本纳管计划

| 项目 | 内容 |
|---|---|
| 文档编号 | PLN-20261206-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **已获第二次批准，施工中**（[DEC-20261206-003](../../../decisions/DEC-20261206-003-C03开工批准决定-v1.0.md)） |
| 起点基线 | `codex/c01-backend-debt`（`bd116a7`，C02 R2 PASS）；`main`=`670de3f` |
| 依据 | [DEC-20261206-001](../../../decisions/DEC-20261206-001-推送C02分支与开启C03方向决定-v1.0.md)、[DEC-20261205-005](../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md)、[ACC-20261205-001](../C02-backend-debt/delivery/review-r2/ACC-20261205-001-C02-backend-debt-v0.1.md) |
| 维护角色 | 计划与验收（本文件仅用于计划审批，**不等于开工**） |

---

## 1. 目标

在**不改变任何游戏规则、接口契约与前端界面**的前提下，完成两件事：
1. **清零 C02 遗留的 15 项限期例外**：把 [DEC-20261205-005](../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md) 登记的 15 项结构债全部重构并关闭，使 `structure-baseline.json` 中该 15 项清零。
2. **完成 RF-C7 C 第二步**：将 `scripts/eval/**`（当前 6 个 JS 文件 + `README.md`）纳入 `scripts/checks/backend/structure.js` 治理范围，清理其存量结构违规（声明式场景数据与执行逻辑分离，不伪装豁免）。

最终目标：`structure-gate.js --json` 在 `src/**`、`server.js`、`test/**`、`scripts/checks/**`、`scripts/eval/**` 全口径下达到 **`problems=0, historical=0, fresh=0`**，且 `npm test` 与 `npm run gate` 全绿。

---

## 2. 范围与红线

### 允许修改
- `src/ai/agent/decision/decision-evidence.js`（及其拆出的同域辅助模块）
- `src/ai/agent/prompts/prompts.js`（及其拆出的任务处理器模块）
- `src/engine/game/decision-history.js`、`src/engine/phases/flow.js`、`src/engine/resolution/flow-death.js`、`src/engine/resolution/review-assessment.js`（及拆出的辅助模块）
- `test/backend/**` 与 `test/frontend/**` 的**目录结构重组**（按子域拆分子目录、补齐目录 `README.md`、更新对应 `require`/测试发现路径；**不削弱、不跳过任何测试用例**）
- `scripts/eval/**`（拆分/注释重构，`quality-scenarios.js` 若属声明式场景数据则按规则单列或拆分，不降标准）
- `scripts/checks/backend/structure.js` 与 `scripts/checks/baseline/structure-baseline.json`

### 严禁触碰
- `web/**` 前端页面与前端源码（留待方向 B 处理）
- `package.json` 依赖、`app/`、`desktop/`、`release/`、`release-version.json`（不打包、不升版本、不新增依赖）
- 真实模型付费调用（`eval` 仅跑离线/mock 门禁）
- 不直接合并 `main`，不未经用户授权推送远端

---

## 3. 分阶段路线与退出条件

| 阶段 | 处理对象 | 目标与退出条件 |
|---|---|---|
| **P0 基线核对** | 当前仓库状态 | 建 C03 工作分支；实跑 `npm test`（2462/0）与 `structure-gate.js --json`（15 项）作起点留痕 |
| **P1 `src/ai`（4 项）** | `decision-evidence.js`（`build` 29、`render` 30）；`prompts.js`（`taskInstruction` 118 行 / 复杂度 64） | 拆分后各函数 ≤60 行、复杂度 ≤10；提示词快照与 AI 测试全绿；本地提交 |
| **P2 `src/engine`（5 项）** | `decision-history.js`（`replay` 34）；`flow.js`（`runGameInner` 23）；`flow-death.js`（`settleDeath` 26）；`review-assessment.js`（`evaluateAssessments` 79 行 / 复杂度 39） | 拆分后各函数 ≤60 行、复杂度 ≤10；引擎、journal、复盘、e2e 测试全绿；本地提交 |
| **P3 `test/` 密度（6 项）** | `test/backend/ai`(32)、`api`(36)、`contracts`(17)、`data`(25)、`engine`(47)、`test/frontend`(78) | 拆入子目录后所有测试目录密度 ≤8；`discovery:check` 与 `npm test` 仍为 2462 过 / 0 失败；仅做文件移动与路径修正，不改测试逻辑 |
| **P4 `scripts/eval/**`** | `scripts/eval/` 6 个 JS 文件 | 纳入 `structure.js` 的 `AREAS`；清理违规（预期原 171 项存量清零）；`npm run eval`、`eval:contract`、`eval:speech`、`eval:quality` 全过 |
| **P5 独立验收与交付** | 全部改动 | 施工方交 `DEL/EVD`；计划与验收方**独立重跑** `npm test` + `npm run gate` + `structure-gate.js --json`（0/0/0），出具 `ACC` |

---

## 4. 验收标准（硬门禁，一票否决）

1. `node scripts/checks/backend/structure-gate.js --json`：退出码 `0`，且 `problems=0`、`historical=0`、`fresh=0`。
2. `npm test`：退出码 `0`，通过数 `≥ 2462`、失败 `0`、跳过 `0`。
3. `npm run gate`：退出码 `0`，全部步骤通过。
4. 边界核对：`git diff <C03起点>..HEAD -- web package.json app desktop release-version.json` 为空；无新依赖、无打包、未合并 `main`。
5. 角色隔离：由**后端施工**执行代码修改与自测，由**计划与验收**独立重跑验收并签发 `ACC`。

---

## 5. 风险与回退

- **重构核心引擎/提示词引入行为偏差**：每域（P1/P2）小批提交，必须通过全量 `npm test`、提示词快照与 `e2e` 21 项检查；发现行为变化立即停工排查。
- **测试目录移动导致漏跑**：移动前先记录 `discovery:check`（248 文件 / 2341 静态用例）与 `npm test`（2462 用例）基线，移动后必须一例不少。
- **回退**：每个阶段独立本地提交，任何阶段异常按文件/提交正常 `git revert`，不使用强推或重写历史。
