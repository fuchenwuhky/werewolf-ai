# 工具链测试（`test/tooling/`）

## 本节点负责什么

覆盖工程脚本与离线评测：质量基准样本与指标、评测基线一致性。

## 本节点不负责什么

不覆盖安装包打包（本周期按 GOV §7.4 暂停打包）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `quality/` | 离线质量评测与基准 |

## 数据归属、错误与生命周期

真实模型请求预算为 0；本目录只做离线／受控替身验证。

## 对应测试与运行命令

- `node --test test/tooling`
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

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
