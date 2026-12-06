# 继承工作区基线核对（BE-B0 接管）

| 文档属性 | 内容 |
|---|---|
| 任务／文档 | TASK-20261008-002／STA-20261008-002 v1.0 |
| 日期、角色 | 2026-10-08，Asia/Shanghai；施工方（后端） |
| 状态 | 只读核对完成；继承基线恢复点已提交；**不是阶段验收通过，也不是全绿报告** |
| 周期、分支 | C01；`codex/c01-backend-debt` |
| 基线 | 分支 `codex/c01-backend-debt`，计划提交 `f986084`（含其上的继承混合工作区） |
| 关联 | [PLN-20261008-002](../planning/PLN-20261008-002-backend-v1.0.md)、[RMP-20261008-002](../planning/RMP-20261008-002-backend-v1.0.md)、[ISS-20261008-001](../../../../collaboration/reports/ISS-20261008-001-workspace-gates-v1.0.md)、[GOV §7.3](../../../../collaboration/GOV-0001-collaboration-rules-v1.1.md) |
| 审批记录 | 用户 2026-10-08 批准 PLN v1.0 并授权生成 RMP/CHK 与开工（B0→B6）；详见 RMP 头部 |

## 1 接管时的真实状态

| 项目 | 实测 |
|---|---|
| 分支 / HEAD | `codex/c01-backend-debt` / `f986084 docs(c01): plan serial backend and frontend debt remediation` |
| 上游 main | `1f9e880 chore(release): 发布 1.5.4 版本并完成跨端安装包构建与核验` |
| 工作区 | 25 个已跟踪修改 + 99 个未跟踪文件（目录展开后共 **124** 项），与 STA-20261008-001 记载的 124 项一致 |
| 运行环境 | Windows；Node v24.14.0；npm 11.9.0；产品 1.5.4；Android versionCode 11 |
| 行尾 | 工作区为 CRLF、仓库为 LF（`core.autocrlf=true`），属既有约定，未做改动 |

继承成果性质：上一轮已把 API、AI、引擎、档案存储做了**部分拆分**（`src/api/**` 新树、`src/ai/*-*.js`、`src/engine/*-*.js`），并新增了美术资产与前端改动。这些成果**未经验收**，本轮不覆盖、不回退、不丢弃。

## 2 继承成果清单（脱敏）

逐文件清单与 SHA-256 台账：[`artifacts/acceptance/C01/backend/B0/f986084/inherited-inventory.csv`](../../../../../artifacts/acceptance/C01/backend/B0/f986084/inherited-inventory.csv)。

按归属统计（124 项）：

| 归属 | 数量 | 内容 |
|---|---|---|
| `src/api/**` | 38 | 新建 routing/routes 树（本轮后端范围） |
| `src/ai/**` | 23 | agent-*／context-*／llm-*／scheduler-*／device-ledger-* 拆分件（后端范围） |
| `src/engine/**` | 20 | flow-*／game-*／boards／review-assessment（后端范围） |
| `src/profiles/**` | 5 | store-avatar／store-trash／store-validation（后端范围） |
| `web/assets/**` | 25 | 哥特主题背景、角色图、纹章（前端美术范围，**本轮不改**） |
| `web/**` 其他 | 6 | `app.js`／`i18n.js`／`codex.js`／`rulebook.js`／`m/m.js`／`m/index.html`（前端范围） |
| 门禁与工具 | 3 | `eslint.config.js`、`scripts/ui-check.js`、`scripts/make-emblems.js` |
| 测试 | 1 | `test/rulebook-paged.test.js`（前端规则书分页） |

## 3 敏感信息与数据位置核对

| 核对项 | 结论 |
|---|---|
| 密钥／凭据 | 对 124 项中的全部文本文件按 7 类模式（`sk-`、Bearer、api_key、password、secret、AKIA、PRIVATE KEY）扫描，**命中 0** |
| 真实玩家数据 | `config.json`、`saves/`、`logs/`、`/profiles/`、`/migrations/`、`/create-requests/` 均被 `.gitignore` 锚定忽略，未进入本次清单；本轮不读取、不移动、不清空 |
| 二进制新增 | 25 个图片资产（最大 909 KB），无归档或可执行文件 |
| 越界改动 | 未发现被跟踪的玩家数据或运行账本被修改 |

结论：继承基线可安全提交，不含密钥与玩家数据。

## 4 本轮实测门禁（基线，2026-10-08）

命令均在仓库根执行，结果如实记录，失败项保留。

| 检查 | 命令 | 结果 | 说明 |
|---|---|---|---|
| 项目不变量 | `npm run lint` | **PASS** | 517 个 JS 文件 |
| ESLint | `npm run eslint` | **FAIL** | 1 error、35 warnings（与 ISS 子项 01 一致） |
| 全量测试 | `node --test` | **PASS** | 2356 tests / 0 fail / 36.4s |
| 覆盖率门禁 | `npm run coverage` | **PASS** | 行 92.38 / 分支 88.80 / 函数 90.87；`api.js` 行 97.29 / 分支 95.68 |
| 版本一致性 | `node scripts/version-sync.js` | **PASS** | 1.5.4 / 11 |
| 规则目录 | `node scripts/check-rule-catalog.js` | **PASS** | 64 身份 + 警长、36 板型、11 预设、10 争议 |
| 临时目录残留 | `node scripts/tmp-residue-check.js` | **FAIL（不稳定）** | 见 §5 R-01；三次运行 2 失败 1 通过 |
| 行尾空白 | `git diff --check` | **FAIL** | `web/shared/nocturne-mobile.css:2978` 文件尾空行（前端范围） |
| 音频清单 | `node scripts/audio-pack.js check` | 准备检查 PASS | `clips=0 / expected=96`，正式素材未交付，本轮不关闭 |
| 制品一致性 | `node scripts/verify-packages.js --release` | **NOT RUN** | 本轮明确延期打包（GOV §7.4），不据此判红也不冒充通过 |
| 真实模型质量 | — | **NOT RUN** | 真实外部请求预算 0 |

### 4.1 ESLint 1 error / 35 warnings 归属

error（1 条，后端范围）：

- `src/api/common/route-dispatcher.js:131` `'path' is not defined` —— 文件只 `require('fs')`，却在导入恢复记录分支调用 `path.join(api.saveDir, name)`；抛出的 `ReferenceError` 会被紧邻 `catch` 吞成 `reason: 'corrupt'`，把**有效**恢复记录误报为损坏。对应 BE-D01。

warning（35 条）按归属：

| 归属 | 条数 | 位置 |
|---|---|---|
| 后端生产代码 | 16 | `src/api.js`(2)、`src/api/common`(1)、`src/api/routes`(4)、`src/ai`(8)、`src/engine/flow.js`(7)、`src/profiles/store-avatar.js`(1)（同一行可含多条） |
| 后端测试 | 3 | `test/quality-benchmark.test.js`(2)、`test/rulebook-paged.test.js`(1) |
| 后端评测脚本 | 3 | `scripts/eval/quality-bench.js`(2)、`scripts/eval/quality-scenarios.js`(1) |
| 与发布／制品相关脚本 | 13 | `scripts/exe-native-roundtrip.js`(5)、`scripts/packaged-exe-probe.js`(1)、`scripts/reverse-ab.js`(1) 等，属打包链路，本轮不重写 |

## 5 已知红灯登记（BE-B0 交接给 BE-B1）

| ID | 问题 | 范围 | 证据 |
|---|---|---|---|
| R-01 | `scripts/tmp-residue-check.js` 不稳定失败：`test/device-cost-ledger.test.js:275` 对 Api 场景误用 `cleanupAfter`，且第 280 行 `terminateAfter(t, api)` 漏传 `dataDir`，形成「先删目录、后等迁移收尾」竞态；Windows 下 `dispose` 的有限重试耗尽后只打 `[TMP-LEAK]` 警告不改判，目录留在私有 TEMP | 后端测试 | 首跑 FAIL `ww-device-api-test-Krocn2`；复跑 1 PASS；复跑 2 FAIL `ww-device-api-test-1WPAfP`。三次子进程均 `pass 2356 / fail 0`，说明是清理竞态而非用例断言失败 |
| R-02 | `path` 未导入导致有效恢复记录被误报 corrupt | 后端 API | `npm run eslint` error 1；源码 `route-dispatcher.js:124-137` |
| R-03 | 35 条 ESLint warning 未清零 | 后端 + 打包脚本 | `npm run eslint` |
| R-04 | `web/shared/nocturne-mobile.css:2978` 文件尾空行 | 前端 | `git diff --check` 退出码 2；**本轮不改前端**，随前端 PLN 处理 |
| R-05 | 制品与当前源码不一致（各 120 处差异） | 打包 | ISS 子项 02；本轮按 GOV §7.4「延期打包」记录，不修不冒充 |

R-01 与 R-02 落在已批准计划 BE-B1「已知失败登记并逐个修」范围内，不构成范围外新问题，因此不触发 ISS 停工；R-04 属前端范围，交前端 PLN；R-05 按计划延期。

## 6 结构债务基线（治理对象）

有效行 = 去空行与纯注释行；声明式数据、词典与测试另计。

| 节点 | 直接 .js 文件 | 子目录 | 目标 | 状态 |
|---|---|---|---|---|
| `src/` | 15 | 7 | 非叶 ≤3 | 超标 |
| `src/api/` | 0 | 2 | — | 合规 |
| `src/api/common/` | 10 | 0 | 叶 ≤8 | 超标 |
| `src/api/routes/` | 25 | 0 | 叶 ≤8 | 超标 |
| `src/ai/` | 44 | 1 | 叶 ≤8 | 严重超标 |
| `src/engine/` | 29 | 0 | 叶 ≤8 | 严重超标 |
| `src/profiles/` | 14 | 0 | 叶 ≤8 | 超标 |
| `test/` | 234 | 0 | 叶 ≤8 | 严重超标 |
| `scripts/` | 72 | 1 | 非叶 ≤3 | 超标（部分属发布链路，不在本轮重写范围） |

文件规模（好消息，已由上一轮拆分达成）：

- `src/**` 共 152 个 JS 文件，**有效行 >300 的为 0 个，>500 的为 0 个**；最大 `src/api.js` 264 有效行。
- 因此本周期后端的主要债务是**目录平铺与检查可信度**，不是文件过大，BE-B3／B4 以等价移动为主，不做大范围函数重写。
- 测试侧最大：`test/engine.test.js` 1488 有效行、`test/remediation.test.js` 1369 有效行，需在 BE-B2／B3 按领域拆分。

目录说明现状：`src` 下 11 个目录均有 README（上一轮成果）；`test/`、`scripts/` 无按领域 README。本轮新建节点必须补 README。

## 7 恢复点

继承基线恢复点提交：`chore(c01-be-b0): record inherited mixed baseline and known red lights`（提交落在 `codex/c01-backend-debt`，SHA 见 CHK／DEL 回填）。

该提交**收录前后端全部既有成果**并明确标注「继承基线／已知红灯」，按 GOV §7.3.3 **不算阶段验收通过**，也不表示门禁全绿。未使用 `git reset`／`stash`／强制检出，未丢弃任何一侧成果。

## 8 边界与未完成

- 本核对是**观察时点快照**，不替代后续阶段复核。
- 未做：真实模型质量、真机、安装包、浏览器完整体验（均不在本轮后端范围）。
- 未做：前端 `web/**` 的任何修改（R-04 明确交前端）。
- 未审计到的缺陷若在施工中出现，按 PLN §9 立即 ISS 停工，不在本文件内自行扩大范围。
