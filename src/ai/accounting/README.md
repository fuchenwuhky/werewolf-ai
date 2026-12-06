# AI：用量账本（`src/ai/accounting/`）

## 本节点负责什么

请求用量与成本的记账：请求账本、定价与币种、token 估算，以及设备级账本的持久化。

## 本节点不负责什么

不决定是否发起请求（`../scheduling` 决定）；不展示未知价格为确定值。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `request-ledger.js` | 请求账本：在途、重试、失败与用量归一 |
| `pricing.js` | 定价与币种来源 |
| `tokens.js` | token 估算 |
| `device/` | 设备级账本与持久化 |

## 数据归属、错误与生命周期

每个物理尝试都要记账；未知价格必须显示未知，不得套用直连价。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/backend/api/device-cost-ledger.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
