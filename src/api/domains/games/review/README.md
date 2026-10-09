# 对局域：复盘与视图投影

## 本节点负责什么

局后点评的查询／保存／重试／多语言展示，以及按观察者投影对局视图（公开／私密／上帝）。

## 本节点不负责什么

不生成点评内容（由 `src/reviews` 与 AI 层负责）、不改写事件事实。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `game-review-routes.js` | 点评查询、任务创建与前置校验 |
| `game-review-helpers.js` | 点评读取失败语义、mock 执行、来源解析 |
| `game-review-save-routes.js` | 仅保存点评结果的入口 |
| `review-persistence.js` | 点评落盘与恢复状态 |
| `view-builder.js` | 按观察者投影视图（含 live 文本清洗） |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/profile-games-dispatcher.js`、`src/api/routing/game-route-dispatcher.js`、`src/api.js`。
- 依赖边界：同领域层允许范围；`view-builder.js` 依赖 `api.historyDisplays` 与 `api.privateDisplays` 门面。

## 数据归属、错误与生命周期

读存档与点评记录；写点评状态。

## 对应测试与运行命令

- 相关用例：`test/review-display.test.js`、`test/live-text.test.js`、`test/history-displays.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按职责放入上表的子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B3（STEP-011）的迁移产物：文件是**等价移动**，行为未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）见 `scripts/checks/baseline/structure-baseline.json`，
  按域分批治理；最终仍超标需用户批准的限期 DEC。

## 相关

- [上级节点](../README.md)（按层级选择正确相对路径）
- [后端计划 PLN v1.1 §4 目标结构](../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
