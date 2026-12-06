# 领域处理器（按业务域分箱）

## 本节点负责什么

承载各业务域的 HTTP 编排：把请求翻译成领域调用、把结果翻译成响应；本层是 API 与领域／存储之间的边界。

## 本节点不负责什么

不裁决规则、不实现存储细节、不做路由匹配。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `games/` | 对局域：创建／进行／复盘 |
| `profiles/` | 档案域：增删改查、头像、历史、导入导出 |
| `configuration/` | 配置域：模型配置、系统元数据、设备用量 |
| `content/` | 内容域：翻译与文案 |

## 公开入口、允许依赖与禁止依赖

- 公开入口／主要调用者：`src/api/routing/*` 与 `src/api.js`。
- 依赖边界：允许依赖 `../../transport/*`、`../../routing/*`（仅类型／工具）、`../../../profiles`、`../../../engine`、`../../../ai`、`../../../annotations`、`../../../reviews`、`../../../translations`。

## 数据归属、错误与生命周期

通过 `api.profiles`／`api.annotations`／`api.games` 等门面访问，不自己开文件句柄。

## 对应测试与运行命令

- 相关用例：各域对应用例，例如 `test/profiles-api.test.js`、`test/game-creation.test.js`、`test/remediation.test.js`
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
