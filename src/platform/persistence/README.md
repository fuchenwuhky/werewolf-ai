# 平台：持久化辅助

## 本节点负责什么

原子写的**临时文件命名唯一判据**与启动时的残留清理（FIX-12）。

## 本节点不负责什么

不实现具体领域存储（档案／标注／存档各在自己领域）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `tmp-files.js` | 原子写的临时路径命名唯一判据与启动残留清理 |
| `game-creation.js` | 建局意图存储（`GameCreationStore`）：设备私有、`mode: 0o600`、**刻意同步原子写**（fail-closed —— "不确定的写"绝不能被当成"没有先前的尝试"） |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api.js`、`src/api/domains/games/**`、`src/annotations/store.js`、
  `src/ai/gateway/transport/model-connection.js`、`src/reviews/display-copy.js`。
- 依赖边界：只依赖 `node:*`（`game-creation.js` 的 IO 可注入，便于故障注入测试）。

## 数据归属、错误与生命周期

- `tmp-files.js` 只拼接路径名，不读写内容。
- `game-creation.js` 写设备私有建局意图（`<saveDir>/.creation-*.json` 一类），失败一律
  fail-closed 并返回 503；崩溃重入时"完整写入"才算已提交。

## 对应测试与运行命令

- 相关用例：`test/tmp-cleanup.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按职责放进上表子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-012）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`，分批治理。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
