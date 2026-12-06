# 对局域

## 本节点负责什么

对局相关的全部 HTTP 编排，按业务阶段再分：创建／进行／复盘。

## 本节点不负责什么

不实现规则裁决（引擎负责）、不实现档案存储。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `creation/` | 建局与建局状态 |
| `play/` | 局内动作、存档、恢复、笔记、私密展示 |
| `review/` | 局后点评与视图投影 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/game-route-dispatcher.js`、`src/api/routing/route-dispatcher.js`。
- 依赖边界：同 `../`（领域层允许范围）。

## 数据归属、错误与生命周期

通过 `api.games`／`api.saveDir` 等门面访问；不直接 `readdir` 业务目录（恢复记录的读取集中在 `domains/profiles/profile-transfer-routes.js`）。

## 对应测试与运行命令

- 相关用例：`test/game-creation.test.js`、`test/save.test.js`、`test/game-resume.test.js`（如存在）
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
