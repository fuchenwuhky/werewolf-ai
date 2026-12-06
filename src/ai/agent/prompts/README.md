# AI：提示词与输出契约（`src/ai/agent/prompts/`）

## 本节点负责什么

系统／用户提示词构建（中英）、提示词分段与前缀缓存、以及模型输出的 schema 契约。

## 本节点不负责什么

不决定模型选择与预算；不做网络请求。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `prompts.js` | 提示词构建入口 |
| `task-prompts-zh.js` | 中文任务提示词分发映射 |
| `prompts-en.js` | 英文提示词 |
| `system-prompts.js` | system 消息（规则＋身份＋座位表＋人格） |
| `system-en.js` | 英文 system 消息 |
| `schemas.js` | 输出 schema 与校验 |

## 数据归属、错误与生命周期

system 消息必须整局不变（前缀缓存命中的基础）；动态信息只进追加的最后一条 user 消息。

## 对应测试与运行命令

- `node --test test/backend/ai`、`npm run eval:speech`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
