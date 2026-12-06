# 检查基线（scripts/checks/baseline）

## 本节点负责什么

存放**历史债务基线**：把开工时就已经存在的违规登记下来，使检查成为**棘轮**——
新代码不得新增债务，存量按获批任务分批治理。

## 本节点不负责什么

- 不是"合规证明"。**基线 ≠ 合规**：登记在案的超标仍然是待治理的债。
- 不是白名单机制的替代品：确有理由的**单点**例外应写在源码里（`// lint-allow: <规则> — <理由>`），
  而不是塞进基线。往基线里加条目来"换绿"是不允许的。
- 不放规则定义、不放夹具。

## 直接文件

| 文件 | 归属检查 | 结构 |
|---|---|---|
| `structure-baseline.json` | `scripts/checks/backend/structure-gate.js` | `violations[]`（规则 + 路径 + 归一化详情指纹）＋ `counts[]`（高基数规则的数量棘轮：规则 + 路径 + 条数） |

## 为什么有两种记账方式

- **指纹式**（`violations`）：复杂度、嵌套深度、参数个数、函数行数、目录密度、依赖环。
  详情稳定（含函数名与数值），逐条记指纹更精确——能抓到"同一个函数变得更糟"。
- **数量棘轮**（`counts`）：函数注释缺口这类高基数规则（存量 1300+ 处）逐条记指纹会把基线灌成几 MB。
  按「规则 + 路径」记条数，仍能拦住"同一文件里条数变多"，且基线可读。
  哪些规则走数量棘轮由 `structure-gate.js` 的 `COUNT_MODE_RULES` 声明。

## 维护方式

```powershell
node scripts/checks/backend/structure-gate.js                  # 判定（基线外新增即红）
node scripts/checks/backend/structure-gate.js --list           # 全量列出（含基线内历史债务）
node scripts/checks/backend/structure-gate.js --update-baseline # 重写基线（只在确实治理/新增存量时用）
```

`--update-baseline` **不是**让门禁变绿的手段：它只应在"治理掉一批存量"或"用户批准的限期例外"之后使用，
并在提交说明里写明原因。基线文件格式非法时检查会直接抛错，不会当成空基线静默放过。

## 数据归属、错误与生命周期

- 只读为主：检查过程不写盘；只有 `--update-baseline` 会重写本目录的 JSON。
- 不涉及网络、玩家数据、运行时状态。
- 生命周期：随治理推进**单调收缩**；新增条目必须能追溯到一次 DEC／CHG 或一次明确的存量登记提交。

## 相关

- [上级节点](../README.md)、[后端检查](../backend/README.md)
- [协作规定 GOV §9.2 历史债务基线](../../../docs/collaboration/GOV-0001-collaboration-rules-v1.2.md)
- [后端计划 PLN v1.1 §4 量化目标](../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
