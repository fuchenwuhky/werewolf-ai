# AI：网关（连接证据与操作诊断）

## 本节点负责什么

模型连接的**设备侧证据**（不信任客户端状态、不存凭据）与模型操作诊断（单次操作、有界时间、socket 归属的取消）。本节点在 STEP-014 继续承接 payload／attempt／stream／errors。

## 本节点不负责什么

不决定调度与预算（`../scheduling`，待 STEP-014 落地）、不实现业务提示词。

## 直接子目录与文件

| 节点 | 职责 |
|---|---|
| `model-connection.js` | 连接证据与指纹绑定 |
| `model-operation.js` | 模型操作诊断与取消 |

## 公开入口、允许依赖与禁止依赖

- 主要调用者：`src/api.js`、`src/api/domains/**`、`src/ai/provider-capabilities.js`。
- 依赖边界：允许依赖 `../../platform/**`。

## 数据归属、错误与生命周期

只持有内存状态与设备侧证据；不落盘凭据。

## 对应测试与运行命令

- 相关用例：`test/model-connection.test.js`、`test/model-operation.test.js`、`test/llm-gateway-response.test.js`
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
