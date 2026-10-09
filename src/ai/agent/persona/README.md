# AI：人格与教练（`src/ai/agent/persona/`）

## 本节点负责什么

人格模板、策略模板、聚光灯（教学提示）、教练点评（中／英）与 AI 玩家名称池。

## 本节点不负责什么

不裁决规则事实；教练点评只解释已发生的事实，不得编造。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `personalities.js` | 人格模板 |
| `strategies.js` | 策略模板与警徽打法 |
| `spotlight.js` | 聚光灯教学提示与校验码 |
| `coach.js` | 教练点评（中文） |
| `coach-en.js` | 教练点评（英文） |
| `names.js` | AI 玩家昵称池（唯一数据源） |

## 数据归属、错误与生命周期

纯数据与纯函数；调用方不得就地改写导出的常量对象。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/frontend/ai-cast.test.js`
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
