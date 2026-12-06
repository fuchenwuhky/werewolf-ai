# Engineering Scripts & CI Pipeline (`scripts`)

## 1. 概述 (Overview)
`scripts` 目录包含 Werewolf AI 的全套自动化工程脚本、质量门禁工具、性能基准套件与跨平台打包发布流水线。所有脚本遵循本项目严苛的「零第三方运行时依赖」（`no-runtime-deps`）原则，全面使用 Node.js 原生 API 实现。

---

## 2. 脚本分类与职责 (Script Categories)

### 2.1 质量门禁与静态合规 (Quality Gates)
- **`lint.js`** (`npm run lint`)：零依赖自定义架构与合规检查器，扫描全部源文件与测试用例，9 条规则。作用域与依赖方向**按领域前缀与解析后的仓库相对路径**判定（BE-D03），因此搬文件不会让规则静默失效：
  - `no-runtime-deps`：运行时零依赖（只允许相对路径与 Node 内建）。
  - `engine-rng` / `engine-no-ai` / `ai-no-api`：引擎随机性走 `game.rnd`；引擎不得依赖 AI；AI 不得反向依赖 API。后两条把 `require` 解析成仓库相对路径再判领域，相对深度变化不影响判定。
  - `llm-must-go-through-scheduler`：生产 LLM **物理出口**是声明式清单 `LLM_TRANSPORT`（当前 `src/ai/gateway/llm/llm-attempt.js`、`src/ai/gateway/transport/probe.js`），清单外出现 `fetch(` 即拦；`src/ai` 内的并发扇出只允许 `AI_CONCURRENCY_OWNERS` 声明的模块；`src/engine` 允许扇出（最终仍排进 scheduler）。
  - `api-no-sync-write`：**整个 API 领域**（`src/api.js` ＋ `src/api/**`）禁止同步写，例外只能登记进 `API_SYNC_WRITE_ALLOWED` 并写明理由。
  - `no-console` / `no-test-suffix-outside-test` 等见文件头注释。
  声明式清单由 `test/guard-coverage-contract.test.js` 核对：清单文件必须存在、必须与"真正出现 `fetch(`／`Promise.all` 的文件集合"逐字一致，规模上限 3。
- **`coverage-gate.js`** (`npm run coverage`)：覆盖率硬卡点守门人。跑一次全量测试并同时产出 **LCOV** 与文本表格：LCOV 以**仓库相对路径**为键、带 `LF/LH/BRF/BRH/FNF/FNH` 原始计数，交给 `checks/backend/coverage-report.js` 解析，因此可以按真实规模**加权聚合**。判定口径：
  - 全局：行 $\ge 92\%$、分支 $\ge 84\%$、函数 $\ge 86\%$；
  - **API 家族**（门面 `src/api.js` ＋ 实现模块 `src/api/**`，从磁盘现取清单）：行 $\ge 85\%$、分支 $\ge 75\%$；
  - 报告**缺失／为空／被截断／结构非法**、**家族实现未进入报告**、任一阈值不达标、两种口径互相矛盾，一律非零退出；
  - `--report` 列出覆盖率偏低的文件；`--lcov=<file>` 只判定已有报告（夹具与人工核查用）。
  旧实现按 basename 识别文件（同名互相覆盖、"实现没进报告"看不出来），已按 BE-D04 改掉。
- **`checks/`**（`scripts/checks/**`）：可复用的零依赖检查模块，按域分目录，配契约用例做正负夹具断言。当前含 `backend/test-discovery.js`（测试发现契约）、`backend/coverage-report.js`（覆盖率报告解析与阈值判定）。详见 [`scripts/checks/README.md`](checks/README.md)。
- **`check-guards.js`** (`npm run guards`)：架构防劣化看门狗，核对基准清单 `guards-baseline.json`，拦截非法依赖引入与代码劣化。
- **`check-rule-catalog.js`** (`npm run rules:check`)：官方角色与规则编目一致性检查。
- **`check-i18n.js`** (`npm run i18n:check`)：中英双语词典对齐与参数同构校验。

### 2.2 构建与跨平台发布 (Build & Distribution)
- **`build-win.js` / `build-app.js`**：Windows 单文件可执行程序打包与资源分发管线。
- **`build-desktop.js`**：跨平台桌面客户端装配脚本。
- **`build-apk.js`**：Android 原生 WebView 壳应用编译与打包脚本。
- **`verify-packages.js`**：安装包完整性、二进制签名与静态资源打包校验。
- **`card-skin-manifest.js` / `card-skin-probe.js`**：角色卡牌皮肤元数据与渲染探针。

### 2.3 端到端测试与 UI 探针 (E2E & UI Testing)
- **`e2e.js`**：基于本地 HTTP 服务的无头完整对局端到端流程验证。
- **`ui-check.js` / `ui-capture.js`**：无头前端渲染检测、UI 布局截屏与对比工具。
- **`exe-native-roundtrip.js`**：Windows 二进制实机端到端启动、建局、动作提交与退出的全生命周期回环测试。

### 2.4 性能与资源基准 (Performance Benchmarking)
- **`pace-bench.js`**：对局推进节奏与并发决策耗时基准测试。
- **`memory-bench.js`**：长时间对局与大事件流下的内存占用与垃圾回收稳定性测试。
- **`keepalive-bench.js`**：SSE / HTTP 连接复用与网络保活性能测试。

### 2.5 评估与场景子系统 (`scripts/eval/`)
- 包含决策与发言契约断言、离线对局质量度量与基准场景库（详见 [`scripts/eval/README.md`](file:///d:/werewolf-ai/scripts/eval/README.md)）。
