# AI：网关—传输与诊断（`src/ai/gateway/transport/`）

## 本节点负责什么

传输层与设备侧诊断：流文本提取、额度探测、供应商能力、模型连接证据、模型操作诊断与取消。

## 本节点不负责什么

不决定业务语义；不存凭据。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `stream.js` | 流式文本提取（live.text 清洗） |
| `probe.js` | 额度探测（声明的并发责任模块） |
| `provider-capabilities.js` | 供应商能力缓存与降级 |
| `model-connection.js` | 设备侧连接证据（不信任客户端状态） |
| `model-operation.js` | 模型操作诊断（有界时间、socket 归属取消） |

## 数据归属、错误与生命周期

`probe.js` 是声明的并发责任模块（并发本身即被测对象）；连接证据只存设备侧。

## 对应测试与运行命令

- `node --test test/backend/ai`、`node --test test/frontend/live-text.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
