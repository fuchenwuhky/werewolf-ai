# 后端范围检查（scripts/checks/backend）

## 本节点负责什么

后端自有范围（`src/**`、服务入口、后端测试、检查脚本）的结构与契约检查。每个检查都是零依赖模块，
导出纯函数供契约用例做正负夹具断言，同时提供 CLI 入口。

## 本节点不负责什么

- 前端范围（`web/**`）的检查。
- 打包／发布链路检查（本周期暂停打包）。
- 业务逻辑与测试夹具。

## 直接文件

| 文件 | 职责 | 公开入口 |
|---|---|---|
| `test-discovery.js` | 测试发现契约：`test/` 下的文件清单、静态用例映射、非用例文件登记表、同名 basename／越界 `*test.js`／空文件检查 | `TEST_DIR`、`HELPERS`、`walkJs`、`toRel`、`listTestFiles`、`countCases`、`scanTests`、`findProblems`、`main` |
| `coverage-report.js` | 覆盖率报告（LCOV）按**仓库相对路径**解析、加权聚合、API 家族阈值判定；报告缺失／为空／截断／结构非法／家族实现缺项都判红 | `API_FACADE`、`API_PREFIX`、`isApiFamily`、`normalizeSourcePath`、`pct`、`parseLcov`、`aggregate`、`listJsFiles`、`evaluateCoverage`、`parseSpecAllFiles` |
| `structure.js` | 结构门槛判据（纯检查，可被契约用例直接调用）：目录密度、目录 README、文件有效行、函数有效行／复杂度／嵌套／参数、函数注释、依赖环 | `LIMITS`、`AREAS`、`OUT_OF_SCOPE`、`AST_KINDS`、`effectiveLines`、`walkJs`、`collectFiles`、`densityProblems`、`readmeProblems`、`fileSizeProblems`、`lintFile`、`collectRequires`、`resolveRequire`、`cycleProblems`、`fingerprint`、`scan`、`linterConfig` |
| `structure-gate.js` | 结构门槛门禁的编排：跑扫描 → 与历史债务基线比对 → 打印「基线内历史」与「基线外新增」→ 出口码；`--update-baseline` 重写基线 | `DEFAULT_ROOT`、`BASELINE_VERSION`、`loadBaseline`、`baselineContent`、`countByKind`、`main` |

## 与门禁脚本的关系

| 检查模块 | 门禁入口 | npm 命令 |
|---|---|---|
| `test-discovery.js` | 由契约用例直接调用；尚未接入 `npm run gate` | — |
| `coverage-report.js` | `scripts/coverage-gate.js` | `npm run coverage` |
| `structure.js` ＋ `structure-gate.js` | 自身即门禁；尚未接入 `npm run gate` | `node scripts/checks/backend/structure-gate.js` |

`coverage-report.js` 与 `structure.js` 只做**解析与判定**，**不自己跑测试**——编排（起子进程、产出报告、
清理临时目录）留在 `scripts/*-gate.js`。这样契约用例可以用内联夹具覆盖每条判据，不必真跑一次全量。

## AST 检查用什么（不新增依赖）

结构检查的 AST 部分复用**已声明的 devDependency `eslint`** 的 `Linter` 公共 API：
核心规则 `max-lines-per-function`／`complexity`／`max-depth`／`max-params` 直接使用，
函数注释与 require 采集用**内联插件规则**（`local/function-comment`、`local/collect-requires`）。
**不** `require('espree')` 这类传递依赖（PLN §5.1 第 3 条：不偷用未声明的传递依赖）。

## 统计分类与不在范围内的目录

`structure.js` 的 `AREAS` 把治理范围分成 `production`（`src/**` ＋ `server.js`）、`tooling`
（`scripts/checks/**`）、`test`（`test/**`）三类，**分别统计、不混分母**（PLN §4）。
`OUT_OF_SCOPE` 逐条列出不在范围内的目录及归属（`web` 属前端、`scripts` 下的打包链路本轮不重写等），
避免"分母里混进无关代码"或"漏扫后误判为合规"。

## 已知债务

- 结构门禁与测试发现契约尚未接入 `npm run gate`；接入方式与顺序在 STEP-010 决定，
  接入前不改 `package.json` 的既有命令合同。
- 结构门槛的存量超标登记在 `../baseline/structure-baseline.json`（**基线 ≠ 合规**），
  最终仍超标项需要用户批准的限期 DEC（PLN §4）。
- 契约用例覆盖的是"判据正确"，不覆盖"真实全量扫描一次的结果"；后者由 `structure-gate.js`
  与 B2／B6 证据负责。

## 已修（曾登记为债务）

- `test/tmp-isolation-guard.test.js` 原先用 `fs.readdirSync(__dirname)` **平铺**列测试文件，
  测试移进子目录后会静默漏扫。现已改为委托本目录 `test-discovery.js` 的 `listTestFiles()`
  （递归，唯一实现），并在同文件加了自检用例与夹具证明（`test/test-discovery-contract.test.js`
  的"平铺枚举会静默漏掉子目录"用例）。

## 关键事实（本节点所有判定的前提）

`node --test`（不带路径）默认加载 **`test/` 目录下的每一个 `.js`**，再加上仓库里任何
`*.test.js` / `*-test.js` / `*_test.js`。2026-10-08 用一次性探针实测确认：在 `test/` 下放一个
既不叫 `*.test.js`、也没有任何 `test()` 调用的文件，它照样被加载并执行了顶层副作用。

两个直接推论：

1. 把测试文件移进两层目录**不会漏跑**（这是 BE-B3/B4 敢搬文件的前提）。
2. 反过来，任何放进 `test/` 的文件都会被当成用例加载，所以非用例文件**必须**在
   `test-discovery.js` 的 `HELPERS` 里登记理由；登记缺失、过期或错位都会判红。

## 数据归属、错误与生命周期

- 不涉及：本节点全部是**只读**扫描，不写盘、不改数据、不访问网络、不读取玩家数据。
- 错误处理：`findProblems()` 返回问题字符串数组（空数组 = 通过），不抛异常；CLI 有问题时非零退出。
- 取消／并发：不涉及（纯同步扫描，无状态）。

## 对应测试与命令

| 检查 | 契约用例 | 命令 |
|---|---|---|
| 测试发现契约 | `test/test-discovery-contract.test.js` | `node --test test/test-discovery-contract.test.js` |
| 测试发现契约（CLI） | — | `node scripts/checks/backend/test-discovery.js` |
| 覆盖率报告解析与家族阈值 | `test/coverage-report-contract.test.js` | `node --test test/coverage-report-contract.test.js` |
| 覆盖率门禁（含家族） | 同上 | `npm run coverage` |

## 已知债务

- 本节点的检查尚未全部接入 `npm run gate`：`test-discovery.js` 目前只由契约用例调用，
  `coverage-report.js` 已经由 `scripts/coverage-gate.js`（`npm run coverage`）接入。
  接入方式与顺序在 STEP-010 决定，接入前不改 `package.json` 的既有命令合同。
- 本目录的契约用例覆盖的是"判据正确"，不覆盖"真实覆盖率跑一次的结果"（那要 40s）；
  真实结果由 `npm run coverage` 与 B2／B6 证据负责。

## 已修（曾登记为债务）

- `test/tmp-isolation-guard.test.js` 原先用 `fs.readdirSync(__dirname)` **平铺**列测试文件，
  测试移进子目录后会静默漏扫。现已改为委托本目录 `test-discovery.js` 的 `listTestFiles()`
  （递归，唯一实现），并在同文件加了自检用例与夹具证明（`test/test-discovery-contract.test.js`
  的"平铺枚举会静默漏掉子目录"用例）。

## 新文件放在哪里

后端范围的检查放本目录；跨端共用放 `../`；前端范围放 `../frontend/`（本周期不建）。
每个新检查必须同时给出契约用例（含负例夹具）。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §5.1](../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
- [RMP STEP-006／STEP-008／STEP-009](../../../docs/work-items/2026/C01-web-debt/backend/planning/RMP-20261008-002-backend-v1.0.md)
