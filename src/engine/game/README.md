# 引擎：对局状态（`src/engine/game/`）

## 本节点负责什么

对局对象本身：状态初始化、生命周期（开始／暂停／结束）、内存治理、查询接口、序列化与存档文档、确定性随机数。

## 本节点不负责什么

不裁决阶段流程（`../phases`）、不决定死亡与胜负（`../resolution`）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `game.js` | Game：状态、事件发射、序列号与锚点 |
| `game-init.js` | 开局初始化与发牌 |
| `game-live.js` | 进行中状态的推进接口 |
| `game-memory.js` | 内存治理：TTL／LRU 与在跑对局保护 |
| `game-queries.js` | 只读查询：玩家、阵营、存活等 |
| `game-serialization.js` | 序列化与存档文档构造 |
| `rng.js` | 确定性随机数（断点重放的基础） |

## 数据归属、错误与生命周期

随机性只经 `game.rnd`；序列化结果必须能完整重建对局（旧存档兼容）。

## 对应测试与运行命令

- `node --test test/backend/engine`、`node --test test/backend/api/save.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-015）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
