# 对局域：进行阶段

## 本节点负责什么

局内动作提交、运行时视图与会话令牌、存档落盘与内存治理、暂停／恢复、私人笔记与私密展示。

## 本节点不负责什么

不裁决胜负与死亡（引擎负责）、不生成 AI 发言（AI 层负责）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `game-crud-routes.js` | 存档列表与统计列表 |
| `game-action-routes.js` | 局内动作提交（发言、投票、技能、打断、决斗、自爆） |
| `game-runtime-routes.js` | 运行时视图、会话与令牌、调试入口 |
| `game-notes-routes.js` | 私人笔记读写与笔记翻译 |
| `game-private-display-routes.js` | 私密展示读写 |
| `game-resume-routes.js` | 暂停对局的恢复 |
| `game-persistence.js` | 存档文档构造、异步原子写、脏标记、内存 TTL／LRU |
| `game-anchor.js` | 断点锚点的重建与校验 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/game-route-dispatcher.js`、`src/api/routing/route-dispatcher.js`、`src/api.js`。
- 依赖边界：同领域层允许范围；`game-persistence.js` 是存档写盘的**唯一**入口。

## 数据归属、错误与生命周期

写 `api.saveDir` 下的存档（tmp→rename 原子替换）；不触碰真实 `saves` 之外的路径。

## 对应测试与运行命令

- 相关用例：`test/save.test.js`、`test/game-resume.test.js`、`test/game-notes.test.js`（如存在）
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
