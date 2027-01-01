# 档案：展示投影

## 本节点负责什么

历史／私密／公开／实时展示的投影与翻译副本存储，以及展示能力探测与文案投影。

## 本节点不负责什么

不覆盖原文（只保存授权副本）、不裁决规则。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `display-text.js` | 展示文案投影 |
| `history-capabilities.js` | 展示能力探测 |
| `history-displays.js` | 历史展示副本存储 |
| `live-displays.js` | 实时展示同步 |
| `private-displays.js` | 私密展示存储 |
| `private-history.js` | 私密历史投影 |
| `public-history.js` | 公开历史投影 |
| `usage-stats.js` | 结算/历史共用的公开聚合用量投影（仅四计数） |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api/domains/profiles/**`、`src/api/domains/games/review/**`、`src/profiles/catalog/store.js`。
- 依赖边界：允许依赖 `../../annotations/**`、`../../reviews/**`、`../../translations/**`、`../../platform/**`。

## 数据归属、错误与生命周期

副本按 profile/game 作用域存储；**原文只读**。

## 对应测试与运行命令

- 相关用例：`test/history-displays.test.js`、`test/private-displays.test.js`、`test/private-history.test.js`、`test/public-history.test.js`、`test/live-display-sync.test.js`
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
