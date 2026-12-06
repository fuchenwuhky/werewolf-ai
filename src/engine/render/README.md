# 引擎：展示文本投影（`src/engine/render/`）

## 本节点负责什么

把对局事实投影成可展示的文本：事件渲染、文案模板、以及输出语言（中／英）判定。

## 本节点不负责什么

不改写事件事实；不做翻译副本存储（`../../translations` 与展示层负责）。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `render.js` | 事件与视图的渲染投影 |
| `text.js` | 文案模板与占位符 |
| `output-language.js` | 输出语言判定与英文错误文案 |

## 数据归属、错误与生命周期

纯投影：输入事实、输出文本，无副作用；不得因语言切换改动对局状态。

## 对应测试与运行命令

- `node --test test/backend/engine`、`node --test test/backend/ai`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-015）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
