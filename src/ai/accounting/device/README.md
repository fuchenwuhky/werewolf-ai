# AI：设备账本（`src/ai/accounting/device/`）

## 本节点负责什么

设备级用量账本：状态机、原子落盘与崩溃恢复、额度窗口。

## 本节点不负责什么

不记录 API Key；不把账本写进玩家数据目录。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `device-ledger.js` | 设备账本门面与额度判定 |
| `device-ledger-state.js` | 账本状态机 |
| `device-ledger-store.js` | 原子落盘与崩溃恢复（SHA-256 校验） |

## 数据归属、错误与生命周期

账本文件路径由调用方注入；写入必须原子（tmp→rename）。

## 对应测试与运行命令

- `node --test test/backend/api/device-cost-ledger.test.js`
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
