# 测试总入口（`test/`）

## 本节点负责什么

按**归属**分层：后端测试在 `backend/`，前端测试在 `frontend/`，工具链测试在 `tooling/`，跨前后端复用的夹具在 `helpers/`。

## 本节点不负责什么

不存放生产代码；不放运行数据（`saves/`、`profiles/` 在仓库根且被 gitignore 锚定）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `backend/` | 后端测试：api／ai／engine／data／contracts |
| `frontend/` | 前端测试（内部结构由前端 PLN 整理） |
| `tooling/` | 工具链测试：离线质量评测等 |
| `helpers/` | 跨前后端复用的测试夹具（不注册用例） |

## 数据归属、错误与生命周期

`node --test`（不带路径）会加载 `test/` 下**每一个** `.js` —— 2026-10-08 探针实测。因此非用例文件必须在 `scripts/checks/backend/test-discovery.js` 的 `HELPERS` 里登记理由，否则发现契约判红。

## 对应测试与运行命令

- `npm test`（=`node --test`）；`npm run coverage`；`node scripts/checks/backend/test-discovery.js`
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

- [上级节点](README.md)
- [后端计划 PLN v1.1 §4 目标结构](./docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
