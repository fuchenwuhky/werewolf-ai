# 后端测试：API 合同（`test/backend/api/`）

## 本节点负责什么

按真实 HTTP 往返或真实分发验证路由合同：状态码、权限、返回白名单、幂等键、body 限额、导入导出事务与恢复记录。

## 本节点不负责什么

不替代引擎规则回归（在 `../engine/`）；不验证前端渲染。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `*.test.js` | 各路由与合同的用例 |

## 数据归属、错误与生命周期

必须用 `test/helpers/helpers-tmpdir.js` 的独占 dataDir；`saveDir` 必须显式传入。

## 对应测试与运行命令

- `node --test test/backend/api`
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
