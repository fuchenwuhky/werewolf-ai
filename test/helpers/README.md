# 测试夹具（跨前后端复用）（`test/helpers/`）

## 本节点负责什么

提供共享的测试夹具：独占 dataDir 的建／删与 Api 构造、PNG 字节工具、SW 模块加载包装、点评 worker 子进程入口、桌面／手机笔记场景构造。

## 本节点不负责什么

**不注册任何用例**：这些文件会被 `node --test` 当作测试文件加载，因此必须零副作用、可重复加载。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `helpers-tmpdir.js` | 独占 dataDir、Api 构造、清理（含 Windows 重试） |
| `helpers-png.js` | PNG 字节构造与解析 |
| `helpers-sw-module.js` | Service Worker 模块在 Node 下的加载包装 |
| `helpers-review-worker.js` | 点评 worker 的子进程入口 |
| `helpers-desktop-notes.js` | 桌面端笔记场景构造 |
| `helpers-mobile-notes.js` | 手机端笔记场景构造 |

## 数据归属、错误与生命周期

夹具本身也被契约用例钉住：`test/backend/contracts/helpers-tmpdir-contract.test.js` 验证「零副作用」「失败仍清理」「不吞错误」。

## 对应测试与运行命令

- `node --test test/backend/contracts/helpers-tmpdir-contract.test.js`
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
