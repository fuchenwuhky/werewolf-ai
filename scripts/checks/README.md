# 质量检查脚本（scripts/checks）

本节点存放**可复用的零依赖检查**，按检查对象的归属分域。它们既可以被 `npm` 脚本调用，也可以被
`test/**` 里的契约用例 `require` 进来做正负夹具断言。

## 职责

- 把"门禁到底检查了什么、怎么判定"写成可复用、可单测的模块，而不是散在 `scripts/*.js` 里的
  一次性脚本。
- 每个检查都要有**正例与负例**：合法输入通过，注入的违规必须被抓出。只"能跑绿"的检查不算检查。

## 不负责

- 不实际执行发布／打包（本周期按 GOV §7.4 暂停打包）。
- 不放业务逻辑；不放测试夹具（夹具在 `test/helpers-*`）。
- 不替代 `scripts/lint.js`（项目不变量）、`eslint`（语言级）与既有 `scripts/check-*.js`；
  这里是新增的结构化检查的归宿，既有脚本按 PLN 的迁移范围逐步并入。

## 直接子节点

| 节点 | 负责 |
|---|---|
| `backend/` | 后端范围的检查：测试发现契约、覆盖率分母、结构门槛、依赖边界等 |
| `baseline/` | 历史债务基线（棘轮）：只拦"基线之外的新增"，**基线不等于合规** |

## 运行方式

| 命令 | 作用 |
|---|---|
| `node scripts/checks/backend/test-discovery.js` | 测试发现契约检查（`--json` 输出机器可读清单） |
| `node scripts/checks/backend/structure-gate.js` | 结构门槛门禁（`--list`／`--json`／`--update-baseline`／`--root`／`--baseline`） |
| `npm run coverage` | 覆盖率门禁（内部使用 `checks/backend/coverage-report.js`） |

## 相关

- [协作规定 GOV-0001 §6.3／§6.5](../../docs/collaboration/GOV-0001-collaboration-rules-v1.2.md)
- [后端计划 PLN v1.1 §5.1](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
- [上级节点](../README.md)
