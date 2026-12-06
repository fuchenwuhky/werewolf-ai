# 内容域（翻译与文案）

## 本节点负责什么

批量翻译任务与文案翻译入口，维护「原文 + 授权副本」的边界。

## 本节点不负责什么

不覆盖原文、不为重构自动触发收费翻译（PLN §3）。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `translation-routes.js` | 批量翻译任务创建／查询／取消与文案翻译 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/route-dispatcher.js`（`/api/translations/*`）。
- 依赖边界：同领域层允许范围；翻译实现属 `src/translations`。

## 数据归属、错误与生命周期

原文只读；副本写入标注／展示存储（经门面）。

## 对应测试与运行命令

- 相关用例：`test/translation-*.test.js`（如存在）、`test/note-translations.test.js`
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
