# 后端测试（`test/backend/`）

## 本节点负责什么

覆盖后端自有实现：HTTP 编排与合同、AI 与模型层、引擎与规则、数据域（档案／标注／复盘／翻译）、以及跨领域检查与守卫。

## 本节点不负责什么

不放前端页面／样式测试（在 `../frontend/`）；不放运行数据。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `api/` | HTTP 路由、合同、导入导出、建局与恢复 |
| `ai/` | AI 智能体、上下文、网关、调度、账本、模型配置 |
| `engine/` | 对局引擎、规则、阶段、复盘投影 |
| `data/` | 档案、头像、标注、展示副本、统计 |
| `contracts/` | 跨领域检查与守卫（lint／guards／structure／coverage／发现契约／夹具契约） |

## 数据归属、错误与生命周期

夹具统一从 `../helpers/helpers-*.js` 取；不得自己 `mkdtemp` 到共享路径（`NEW-17` 守卫与 `tmp:residue` 门禁盯着）。

## 对应测试与运行命令

- `node --test test/backend`（或全量 `npm test`）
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
