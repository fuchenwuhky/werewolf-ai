# Engineering Scripts & CI Pipeline (`scripts`)

## 1. 概述 (Overview)
`scripts` 目录包含 Werewolf AI 的全套自动化工程脚本、质量门禁工具、性能基准套件与跨平台打包发布流水线。所有脚本遵循本项目严苛的「零第三方运行时依赖」（`no-runtime-deps`）原则，全面使用 Node.js 原生 API 实现。

---

## 2. 脚本分类与职责 (Script Categories)

### 2.1 质量门禁与静态合规 (Quality Gates)
- **`lint.js`** (`npm run lint` / `npm run eslint`)：零依赖自定义源码风格与合规检查器，扫描全部源文件与测试用例。
- **`coverage-gate.js`** (`npm run coverage`)：覆盖率硬卡点守门人，执行全仓行覆盖率（$\ge 92\%$）、分支覆盖率（$\ge 84\%$）、函数覆盖率（$\ge 86\%$）以及核心模块（如 `api.js` 行 $\ge 85\%$、分支 $\ge 75\%$）的硬性指标校验。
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
