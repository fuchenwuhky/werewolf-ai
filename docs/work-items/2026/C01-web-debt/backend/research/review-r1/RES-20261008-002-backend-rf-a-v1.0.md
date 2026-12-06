# C01 后端 RF-A 研究：返工基线、全范围清单与拆分成本

| 属性 | 内容 |
|---|---|
| 任务／文档 | TASK-20261008-002／RES-20261008-002-backend-rf-a v1.0 |
| 日期、角色 | 2026-10-09，Asia/Shanghai；施工方（后端） |
| 基线 | `codex/c01-backend-debt`，`bf4d90c`，工作区干净 |
| 依据 | [RWK R1 §RF-A](../planning/rework-r1/RWK-20261008-002-backend-r1-v1.0.md)、[ACC R1](../../delivery/review-r1/ACC-20261008-002-backend-r1-v1.0.md) |
| 性质 | **只读研究**。按 RWK §123「批准前只允许继续研究、验收与文档核对」，本文件不改生产源码、不改基线、不施工 |
| 数据 | `artifacts/acceptance/C01/backend/RF-A/debt-inventory.json`（可复算） |

## 1 复跑验收方反例：结论一致

在仓库根执行验收方留下的探针 `artifacts/.../ACC-R1/dd5b2a9/probes.cjs`，退出码 0（探针正常执行），
其 `results.json` 记录的实测值与**我自己的复现逐条吻合**：

| 项 | 验收方记录 | 我的复现 | 一致 |
|---|---|---|---|
| 环 | `expectedCycles 1 / actualCycles 0` | 键带 `.js`／边不带 → 0；两边都带 → 1 | ✓ |
| 清理重试 | `expectedRetry 500 / actualRetry 200` | `catch (_) { return { cleaned: 0, kept: [] } }` | ✓ |
| 干净检出 | 用例① `passed:false`，`../../saves → saves（不存在）` | 本机 `saves/` 存在，故侥幸通过 | ✓ |
| 结构计数 | `files 400`；注释 1273／复杂度 236／嵌套 80／参数 71／行数 34／密度 6 | 同 | ✓ |

验收方的证据可复算，方法有效。我对其结论无异议（见 [REV v1.0](../planning/rework-r1/REV-20261008-002-backend-r1-v1.0.md)）。

## 2 全范围清单（逐规则 × 逐责任域）

用**交付者自己的扫描器**实算（`structure.js scan()`），总计 **1701 条**，其中 1 条是 advisory：

| 规则 | 数量 | 性质 |
|---|---:|---|
| `ast:local/function-comment` 缺功能注释 | **1273** | PLN 硬要求（GOV §6.4） |
| `ast:complexity` 圈复杂度 >10 | **236** | PLN 硬阈值 |
| `ast:max-depth` 嵌套 >3 | **80** | PLN 硬阈值 |
| `ast:max-params` 参数 >4 | **71** | **GOV 通常目标**（advisory，需单列口径） |
| `ast:max-lines-per-function` 函数 >60 行 | **34** | PLN 硬阈值 |
| `density` 叶目录 >8／非叶 >3 | **6** | 硬阈值（其中 test/frontend 归前端） |
| `file-lines-target` 生产文件 >500 行 | **1** | advisory（300 行是目标，500 是硬线） |

**属于后端硬债务的基数 ≈ 1273 + 236 + 80 + 34 + 5（密度扣前端）＝ 1628**；
参数 71 与文件行数提示 1 按 GOV advisory 单列，不混入硬债务总数（RWK §35 明确禁止混算）。

### 2.1 按责任域（含 advisory）

| 责任域 | 条数 | | 责任域 | 条数 |
|---|---:|---|---|---:|
| `src/ai/agent` | 256 | | `src/engine/resolution` | 55 |
| `src/profiles/display` | 143 | | `src/reviews` | 50 |
| `src/engine/phases` | 123 | | `src/ai/scheduling` | 31 |
| `src/api/domains/profiles` | 116 | | `src/annotations` | 31 |
| `src/ai/context` | 113 | | `src/engine/rules` | 24 |
| `src/api/domains/games` | 104 | | `src/platform/*`（6 节点） | 67 |
| `src/engine/game` | 94 | | `src/decision-history.js` | 10 |
| `src/ai/gateway` | 92 | | `src/static.js` | 7 |
| `src/api.js` | 90 | | `src/translations` | 14 |
| `src/ai/accounting` | 62 | | `server.js` | 3 |
| `src/api`（routing/transport） | 61 | | 其余 profiles／api 子域 | 各 ≤14 |
| `src/profiles/catalog` | 58 | | **`test/backend/*` 密度** | 各 1（共 5） |

### 2.2 热点（前 15，注释缺口）

`src/api.js` 83 · `engine/game/game.js` 57 · `engine/phases/flow-night.js` 42 ·
`profiles/catalog/store.js` 40 · `ai/agent/persona/coach-en.js` 36 · `ai/accounting/request-ledger.js` 34 ·
`profiles/display/public-history.js` 33 · `ai/agent/decision/decision-evidence.js` 30 ·
`profiles/display/private-history.js` 27 · `ai/context/context-snapshot.js` 22 ·
`ai/agent/prompts/schemas.js` 21 · `ai/context/journal.js` 21 · `profiles/display/history-displays.js` 21 ·
`profiles/display/private-displays.js` 21 · `ai/agent/prompts/system-en.js` 19

### 2.3 热点（前 8，复杂度／嵌套／行数合计）

`ai/gateway/llm/llm-stream.js` 16 · `api/domains/profiles/profile-transfer-routes.js` 15 ·
`ai/gateway/llm/llm-attempt.js` 13 · `ai/gateway/llm/llm.js` 8 ·
`ai/agent/reflection/agent-reflection.js` 6 · `api/domains/profiles/profile-review-routes.js` 6 ·
`api/domains/profiles/profile-stats-routes.js` 6 · `engine/resolution/score.js` 6

> 注意 `llm-stream.js`／`llm-attempt.js`／`llm.js` 同时是**声明式物理出口**所在文件
> （`LLM_TRANSPORT`／`AI_CONCURRENCY_OWNERS`）。拆这三个文件必须同步维护声明清单，
> 并保持"清单 == 真实 `fetch(` 集合"的契约用例通过 —— 建议**最后**动这一域。

## 3 依赖环：生产检测器坏，但**代码本身确实无环**（已用正确方法验证）

生产 `cycleProblems` 恒返回空（ACC R1-03）。我在研究工具里把**键与边归一到同一身份**
（去 `.js`、去 `/index`）后重算：**环数 0**。

即：坏的是尺子，不是被测物。这条对 RMP 有两个影响：

1. 修 `structure.js` 的图身份后，门禁应仍报 0 环 —— 这是**修复的正确性对照**（合法对照必须通过，RWK §103）。
2. 但仍须补负例（省略扩展名的环、目录入口环）证明修复后**能**报环，否则只是把"恒 0"换成"另一种恒 0"。

## 4 子域依赖与拆分映射（供 RMP 排期）

分层方向（`lint.js` 已强制）：`platform ← engine ← ai ← api`；引擎不得依赖 AI。
**唯一已知违反**：`engine/phases/flow-ask.js → src/decision-history.js → ai/context/journal.js`（R1-05）。
除此之外，依赖图无环、无其它跨层违规。

建议分批（每批一个可独立验证的子域，**移动与行为修复分提交**，RWK §69）：

| 批次 | 子域 | 硬债务 | 主要风险 |
|---|---|---:|---|
| C1 | `platform/*`、`decision-history`＋`ai/context/journal` 合同分离 | 10+67 | R1-05 等价性（哈希／acceptedKey／失败码逐条等价） |
| C2 | `profiles/{display,catalog,avatar,transfer,migration}`、`annotations`、`translations`、`reviews` | 143+58+11+14+7+31+14+50 | 展示副本与翻译副本的边界、事务与回滚 |
| C3 | `api/**`（含 `api.js`、routing、transport、domains） | 90+61+116+104+12+9 | 82 条注释缺口集中在 `api.js`；HTTP 合同不得变 |
| C4 | `ai/**`（agent／context／gateway／scheduling／accounting／learning） | 256+113+92+31+62+10 | 声明式出口清单同步；提示词与 schema 语义 |
| C5 | `engine/**`（game／phases／resolution／rules／render） | 94+123+55+24+15 | 规则语义与结算顺序，改动即改游戏行为 |
| C6 | 检查与评测脚本（`scripts/checks/**`、`eval/quality-*`） | 待扩面后统计 | 与 RF-B 的工具修复交叉，须在 RF-B 后 |
| C7 | 后端测试密度细分（`test/backend/*` 五叶目录） | 5 | 按真实子域细分，不按每 8 个切；不动前端测试 |

## 5 与 RF-B 的次序关系（我的建议）

**RF-B 必须先完成并绿**，因为 RF-C 的度量与验收都依赖这些工具：
若先用坏尺子宣布清零，R2 会重复 R1 的结论。具体前置：`structure.js` 的图身份／注释与代码行计量／
基线单调性、`coverage-gate.js` 的 `status`／signal 判定、清理重试的错误语义、`dirname` 用例的两类断言。

## 6 待澄清（不影响本研究的完成）

RWK §4 的四项口径（注释分母是否含测试与脚本、"清零"判定时点、R1-05 等价性证明方式、
新版 DEL／EVD 版本与"最终受测 SHA"定义）已在 [REV v1.0](../planning/rework-r1/REV-20261008-002-backend-r1-v1.0.md) §4 提出，
请与 RWK 一并裁决。本清单的"硬债务 1628"按**不含**测试与脚本的当前分母计算；若扩面，需在 RMP 里重算。

## 7 声明

- 本文件是**只读研究**：未改生产源码、未改基线、未删除任何测试、未放宽任何阈值。
- 未推送、未打包、未合主线；未开始任何 RF 阶段施工。
- 环境：Windows，Node v24.14.0。
