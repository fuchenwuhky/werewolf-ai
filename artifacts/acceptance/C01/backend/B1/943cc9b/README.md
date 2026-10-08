# BE-B1 修复后验证证据（受测源码 `943cc9b`）

对应 STEP-003（依赖缺失与错误分类）、STEP-004（后端 ESLint warning 清零）与 AC-B01／AC-B03。
修复**前**的失败先例单独保留在 [`../19370b8/`](../19370b8/README.md)，不用本目录替代。

## 文件

| 文件 | 内容 | 退出码 |
|---|---|---|
| `eslint-after.txt` | `npx eslint .` 全量输出：**0 error / 7 warning**（7 条全在打包／实验链路脚本，见下） | 0 |
| `b1-targeted-regression.txt` | 8 个受影响测试文件（147 项）的输出：import-recovery-routes、import-rollback、import-integrity、decision-budget、live-text、quality-benchmark、rulebook-paged、engine | 0 |
| `full-suite.txt` | `node --test` 全量汇总（裁剪，保留汇总与失败段）：**2367 项 / 0 失败** | 0 |
| `module-smoke.txt` | 12 个被改模块逐一 `require` 冒烟，确认删除导入未破坏导出形状 | 0 |

## 逐项判定

| 项 | 修复前（`19370b8`／B0 基线） | 修复后（`943cc9b`） |
|---|---|---|
| ESLint error | 1（`route-dispatcher.js` 的 `path` 未定义） | **0** |
| ESLint warning | 35 | **7**（后端范围 28 条全清） |
| AC-B01 反例 | 4 项失败（有效记录被误报 corrupt 等） | 全部通过 |
| 全量测试 | 2356 / 0（B0 基线） | 2367 / 0（含新增 11 项 AC-B01 用例） |

## 剩余 7 条 warning 的归属（延期，不在本轮范围）

| 文件 | 条数 | 归属与理由 |
|---|---|---|
| `scripts/exe-native-roundtrip.js` | 5 | EXE 打包链路；本轮暂停打包，PLN §4 明确「无关发布脚本不随意重写」 |
| `scripts/packaged-exe-probe.js` | 1 | 同上 |
| `scripts/reverse-ab.js` | 1 | 实验链路脚本，非本轮治理节点（`src/**`、服务入口、检查与后端测试） |

处置与到期见 [CHK §4](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/CHK-20261008-002-backend-v1.0.md)。

## 边界

- 本目录只证明 Node 侧测试与 lint 结果；不含真机、浏览器体验、真实模型质量（均 NOT RUN）。
- `full-suite.txt` 为裁剪件：255 KB 原始输出不盲目入库，完整输出可在同一提交上重现。
- 环境：Windows，Node v24.14.0，npm 11.9.0，分支 `codex/c01-backend-debt`。
