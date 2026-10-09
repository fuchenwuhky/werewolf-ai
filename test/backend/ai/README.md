# 后端测试：AI 与模型层（`test/backend/ai/`）

## 本节点负责什么

验证上下文截止与授权投影、提示词、网关与调度准入、预算与账本、模型配置与会话、取消与重试语义。

## 本节点不负责什么

不发起真实外部模型请求（本周期真实请求预算为 0）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `*.test.js` | 各 AI 子域用例 |

## 数据归属、错误与生命周期

模型调用一律走受控替身（mock／本地受控网关）；不得写真实 API Key。

## 对应测试与运行命令

- `node --test test/backend/ai`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。非用例文件（夹具）必须在
`scripts/checks/backend/test-discovery.js` 的 `HELPERS` 里登记理由。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-013）测试树重组的产物：文件为**等价移动**，用例判定口径未改。
- `test/backend/{api,ai,engine,data,contracts}` 与 `test/frontend/` 仍是**叶目录超 8 个直接文件**的存量：
  平铺只是下移了一层。PLN §4 的目标树到此为止，更深细分需要后续裁决（`test/frontend` 由前端 PLN 整理）；
  该存量登记在 `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**）。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
