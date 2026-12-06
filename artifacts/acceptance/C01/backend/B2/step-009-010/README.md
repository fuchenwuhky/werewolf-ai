# BE-B2 STEP-009／STEP-010 结构门槛与分域债务台账证据

对应 STEP-009（AST 结构检查与正负夹具）、STEP-010（分域债务台账与阶段提交）、AC-B03。
受测源码：本目录所在阶段的提交（见 CHK 回填；守卫改造前的口径另见 [`../e822295/`](../e822295/README.md)）。

## 文件

| 文件 | 内容 |
|---|---|
| `structure-gate.json` | `node scripts/checks/backend/structure-gate.js --json` 的裁剪件（保留汇总与新增项，去掉 377 KB 的完整列表） |
| `structure-contract-tests.txt` | `node --test test/structure-contract.test.js` 输出（10 项全通过，退出码 0） |
| `structure-gate-cli-tests.txt` | `node --test test/structure-gate-contract.test.js` 输出（5 项全通过，退出码 0）——门禁**编排**部分的端到端契约 |
| `coverage-after.txt` | 补测后的 `npm run coverage`：全局行 **92.38%**（阈值 92）／分支 88.82／函数 91.01；API 家族 94.28／88.94 |
| `debt-ledger.md` | **分域债务台账**（STEP-010 交付件）：按治理域汇总的存量超标与规则分布，并指明逐条清单的所在 |

## 一次真实的门禁回退与恢复（如实记录）

新增结构检查（约 1400 行工具代码）后，`npm run coverage` **一度判红**：

```
✖ 全局行覆盖率 91.95% 低于阈值 92%
```

这是**本周期新增代码自己造成的回退**，不是既有问题。按 GOV「不关闭规则、不降低阈值、不扩大排除项、
不删断言」的要求，处置方式是**补测新代码**而不是调阈值：

- 新增 `test/structure-gate-contract.test.js`（5 项）：在隔离夹具根上跑门禁编排的完整路径
  （无基线判红 → `--update-baseline` → 棘轮生效 → 新增违规仍判红 → `--json`／`--list` → obsolete 收缩）。
- 结果：全局行覆盖率 **91.95% → 92.38%**，门禁恢复通过（见 `coverage-after.txt`）。
- 阈值、排除项、断言**均未改动**；`package.json` 的 `coverage` 命令合同未变。

> 留档原因：这是一次真实的"新代码拖低覆盖率"事件，失败数值与恢复证据都要保留，不能用最终绿色替代。

## 实测汇总

| 项 | 值 |
|---|---|
| 治理范围内文件 | 397（production 153、test 240、tooling 4） |
| 违规总数 | 1702（基线内历史 **1701**、基线外新增 **0**、目标值提示 1） |
| 不在范围内 | `web`／`app`／`desktop`／`release`／`design`／`content`／`eval`／`artifacts`／`docs`／`migrations`／`scripts`（打包链路）——逐条归属见 `structure-gate.js` 输出的 `OUT_OF_SCOPE` |

## 分域债务台账（摘要）

| 治理域 | 涉及文件 | 违规条数 | 主要规则分布 |
|---|---|---|---|
| `src/ai`（B4 STEP-014） | 48 | 546 | 函数注释 397；复杂度 88；嵌套 37；参数 14；函数行数 10 |
| `src/api`（B3 STEP-011） | 37 | 393 | 函数注释 251；复杂度 60；参数 48；嵌套 20；函数行数 12；目录密度 2 |
| `src/engine`（B4 STEP-015） | 27 | 311 | 函数注释 254；复杂度 33；嵌套 9；函数行数 9；参数 6 |
| `src/profiles`（B3 STEP-012） | 14 | 233 | 函数注释 191；复杂度 31；嵌套 7；函数行数 2；参数 2 |
| `src` 根级（B3 STEP-012 platform） | 14 | 116 | 函数注释 103；复杂度 10；嵌套 1；参数 1；目录密度 1 |
| `src/reviews`（B3 STEP-012） | 4 | 50 | 函数注释 42；复杂度 6；嵌套 2 |
| `src/annotations`（B3 STEP-012） | 2 | 31 | 函数注释 25；复杂度 5；嵌套 1 |
| `src/translations`（B3 STEP-012） | 3 | 14 | 函数注释 7；复杂度 3；嵌套 3；函数行数 1 |
| `test`（B3 STEP-013） | 1 | 1 | 目录密度 1（叶目录 240 个直接文件 > 8） |
| `server` 入口 | 1 | 3 | 函数注释 3 |
| 其余（`src`、`src/api/common`、`src/api/routes` 等目录密度条目） | 3 | 3 | 目录密度 3 |

> 完整逐条清单（1701 条）**就是历史债务基线本身**：`scripts/checks/baseline/structure-baseline.json`。
> 本目录不复制一份，避免同一份数据两处漂移。

## 判据与门槛（PLN §4 批准值）

| 对象 | 门槛 | 实测是否达标 |
|---|---|---|
| 非叶目录直接代码文件 | ≤3 | 存量超标（已登记） |
| 叶目录直接代码文件 | ≤8 | 存量超标（已登记） |
| 生产执行代码文件 | ≤500 有效行（目标 ≤300） | **全部达标**（>500 为 0；1 个文件 >300 仅提示） |
| 函数 | ≤60 有效行／复杂度 ≤10／嵌套 ≤3／参数 ≤4 | 存量超标（已登记） |
| 函数注释（含短回调） | 每个自有函数 | 存量缺口 1309 处（数量棘轮） |
| 目录 README | 每个治理节点 | **全部达标**（0 处缺失） |
| 依赖环 | 无环 | **0 个环** |

## 基线机制（棘轮，不等于合规）

- 存量登记在 `scripts/checks/baseline/structure-baseline.json`：**指纹式**（规则 + 路径 + 归一化详情）
  与**数量棘轮**（高基数规则按「规则 + 路径」记条数）两种记账，理由见
  [`scripts/checks/baseline/README.md`](../../../../../../scripts/checks/baseline/README.md)。
- 指纹对**目录密度与文件行数**只归一化计数（`N > 8`）：往 `test/` 加一个新测试文件不该被算成
  "新增结构债务"；AST 规则的数值**保留**（`complexity of 11` 变大就是真的变糟）。
- **基线 ≠ 合规**：1701 条存量仍是待治理的债。B3／B4 按域治理；范围内最终仍超标的条目需要
  **用户批准的限期 DEC**（PLN §4），施工方不能拿基线自免。

## 本轮自查：新代码不得新增债务

本周期自建的检查代码（`scripts/checks/**`、`scripts/lint.js`、`scripts/coverage-gate.js`）在结构门禁里
**零违规**——初版曾有 10 条指纹违规（复杂度 6、嵌套 3、函数行数 1）与 41 处函数注释缺口，已全部重构消除
（拆分纯函数、补紧邻注释），**没有**通过改基线来消账。

## 复现

```powershell
node scripts/checks/backend/structure-gate.js            # 判定（基线外新增即红）
node scripts/checks/backend/structure-gate.js --list     # 全量列出（含基线内历史债务）
node scripts/checks/backend/structure-gate.js --json     # 机器可读
node --test test/structure-contract.test.js              # 10 项契约用例（正负夹具）
```

## 边界

- AST 检查复用**已声明的 devDependency `eslint`** 的 `Linter` 公共 API（核心规则 + 内联插件规则），
  **不** require `espree` 等传递依赖（PLN §5.1 第 3 条）。
- 测试分类不套用函数注释／函数规模规则（PLN §4「测试…单列统计」），但仍参与目录密度与 README 判定。
- 本目录只证明**静态结构**判据；运行期行为由功能用例与 `npm run gate` 覆盖。
- 环境：Windows，Node v24.14.0，ESLint 10.10.0，分支 `codex/c01-backend-debt`。
