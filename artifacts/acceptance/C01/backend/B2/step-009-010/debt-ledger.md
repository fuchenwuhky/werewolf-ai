# 分域债务台账（结构门槛，STEP-009／010 实测）

口径：数字来自 `scripts/checks/backend/structure-gate.js --update-baseline` 生成的基线；
`计数` 为**违规条数**（高基数规则按文件计数量棘轮，见 `scripts/checks/baseline/README.md`）。

| 治理域 | 涉及文件 | 违规条数 | 主要规则分布 |
|---|---|---|---|
| src/ai（B4 STEP-014） | 48 | 546 | local/function-comment 397；complexity 88；max-depth 37；max-params 14；max-lines-per-function 10 |
| src/api（B3 STEP-011） | 37 | 393 | local/function-comment 251；complexity 60；max-params 48；max-depth 20；max-lines-per-function 12；density 2 |
| src/engine（B4 STEP-015） | 27 | 311 | local/function-comment 254；complexity 33；max-depth 9；max-lines-per-function 9；max-params 6 |
| src/profiles（B3 STEP-012） | 14 | 233 | local/function-comment 191；complexity 31；max-depth 7；max-lines-per-function 2；max-params 2 |
| src 根级（B3 STEP-012 platform） | 14 | 116 | local/function-comment 103；complexity 10；max-depth 1；max-params 1；density 1 |
| src/reviews（B3 STEP-012） | 4 | 50 | local/function-comment 42；complexity 6；max-depth 2 |
| src/annotations（B3 STEP-012） | 2 | 31 | local/function-comment 25；complexity 5；max-depth 1 |
| src/translations（B3 STEP-012） | 3 | 14 | local/function-comment 7；complexity 3；max-depth 3；max-lines-per-function 1 |
| 其他 | 3 | 3 | density 3 |
| server 入口 | 1 | 3 | local/function-comment 3 |
| test（B3 STEP-013 测试树重组） | 1 | 1 | density 1 |
| **合计** | **154** | **1701** | |


## 逐条清单在哪

完整逐条清单（1701 条：规则／路径／条数／详情）就是历史债务基线本身，见
[`scripts/checks/baseline/structure-baseline.json`](../../../../../../scripts/checks/baseline/structure-baseline.json)；
本文件不再复制一份（避免同一份数据两处漂移）。全量人读版本可用
`node scripts/checks/backend/structure-gate.js --list` 现取。
