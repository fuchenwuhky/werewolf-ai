# C02 后端结构债收口计划

| 项目 | 内容 |
|---|---|
| 文档编号 | PLN-20261205-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-05，Asia/Shanghai |
| 状态 | **执行中**（[DEC-20261205-004](../../../decisions/DEC-20261205-004-启动C02后端结构债收口决定-v1.0.md) 授权） |
| 基线 | `codex/c01-backend-debt`，候选基线 `f42f57a`（代码 `e3c3168`）；`main`=`670de3f` |
| 依据 | [RES-20261205-001](../C01-web-debt/research/RES-20261205-001-C01旧分支只读盘点-v0.1.md)、原 C01 R1 [RWK](../C01-web-debt/backend/planning/rework-r1/RWK-20261008-002-backend-r1-v1.0.md)／[RMP](../C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)／[CHK](../C01-web-debt/backend/planning/rework-r1/CHK-20261008-002-backend-r1-v1.0.md) |
| 维护角色 | 计划与验收（本会话起草）；施工方不自签 ACC |

## 1. 目标

把 C01 遗留的后端结构债收口到 **0**（或逐项限期 DEC），并把 99 个候选提交整理成可独立验收的 R1 交付；交付 `R1 DEL/EVD`，由独立方出 `R2 ACC`。不合并 `main`、不推送、不打包、不改前端。

## 2. 当前债务（2026-12-05，`structure-gate --json`）

| 范围 | 当前条数 | 主要规则 |
|---|---:|---|
| `src/ai` | 103 | 注释 63、复杂度 33、参数 4、函数行数 2、嵌套 1 |
| `src/engine` | 44 | 注释 21、复杂度 15、函数行数 4、嵌套 3、参数 1 |
| `src/` 根级 | 7 | 注释 6（`static.js`）、参数 1 |
| `server.js` | 3 | 注释 3 |
| `test/` 密度 | 6 | 目录密度 |
| `scripts/` | 1 | 复杂度 1（`structure-gate.js`） |
| **合计** | **164** | 注释 93、复杂度 49、密度 6、函数行数 6、参数 6、嵌套 4 |

目标：以上全部归零；不能归零的逐项写 ISS/CHK 并取得用户 DEC，不得整体豁免。

C02 收口（2026-12-05）：合计 **15**（`src/ai` 4、`src/engine` 5、根级＋server 0、test 密度 6、scripts 0），全部按 [DEC-20261205-005](../../../decisions/DEC-20261205-005-C02结构债逐项限期例外-v1.0.md) 限期例外；完整 gate 退出 0。详见 [CHK-20261205-001](CHK-20261205-001-C02-backend-debt-v0.1.md)。

## 3. 范围与不变量

- 允许：`src/ai/**`、`src/engine/**`、`src/` 根级、`server.js`、后端测试目录密度、`scripts/checks/**`、`scripts/eval/**`、`scripts/checks/baseline/structure-baseline.json`。
- 不允许：`web/**`、前端测试实现、依赖、存储协议、安装包、发布版本、真实模型付费调用。
- 不变量：HTTP URL／权限／状态码、revision／pendingId／requestId、SSE 顺序、存档与 journal 兼容、取消／预算／物理尝试账本、旧档恢复。移动与行为修复分开提交。
- RF-C7 按 **C**：治理 `scripts/checks/**`＋`scripts/eval/**`；`scripts/*.js` 按原 PLN §4 豁免，需在 CHK 与基线中写明，并修正分母，不再把 1514 处未扫描项计入。

## 4. 阶段与退出条件

| 阶段 | 内容 | 退出条件 |
|---|---|---|
| P0 复核 | 抽查 C01 旧 DEL/ACC、R1 A/B/C1/C2/C3 证据、CHK 与当前门禁；确认候选基线 | 复核记录写入 CHK；不通过即停 |
| P1 `src/ai` | 注释 63、复杂度 33、参数 4、函数行数 2、嵌套 1；逐文件小批 | 该子域结构债 0；`npm test` 通过；本地提交 |
| P2 `src/engine` | 注释 21、复杂度 15、函数行数 4、嵌套 3、参数 1 | 同上 |
| P3 根级／server／test 密度 | `src/static.js` 7、`server.js` 3、test 6 个密度目录 | 同上 |
| P4 RF-C7 C | `scripts/checks`＋`scripts/eval` 收口；顶层 scripts 豁免与分母修正；基线收缩 | 该口径下结构债 0；门禁仍能抓新增 |
| P5 交付 | 全量 gate、干净检出复核、R1 DEL/EVD、独立 R2 ACC | `npm run gate` 退出码 0；ACC 通过 |

## 5. 验收标准

1. `node scripts/checks/backend/structure-gate.js --json`：当前历史债 0（或逐项 DEC 例外）；fresh=0。
2. `npm run gate` 退出码 0；`npm test` 2462 过 / 0 失败；lint／eslint／guards 通过。
3. `git diff main..HEAD -- web` 为空；无新依赖；无安装包／版本变更；未推送。
4. 每个阶段都有本地提交、证据、CHK 勾选；R1 DEL/EVD 与最终业务提交对应。
5. 独立方出 R2 ACC；施工方不自签。前端与打包不在本周期验收。

## 6. 风险、停工与回退

- 拆分可能改变行为：每域先跑测试与门禁，移动／行为修复分开提交。
- 发现未预期失败、合同冲突或需要扩范围：立即停，写 ISS，等用户 DEC。
- 回退用正常 revert；不强推、不重写历史、不删除玩家数据。
- 单人会话压缩了两次批准（见 DEC-004）；用户可随时叫停，未验收成果不得称“通过”。

## 7. 角色与审批

- 需求方与最终决定者：用户。
- 计划与验收：本会话起草；独立验收由独立子代理或用户执行。
- 后端施工：本会话（用户直接指定“继续施工”）。
- 审批依据：DEC-20261205-004；本 PLN 作为执行记录，施工范围以本文件与 CHK 为准。
