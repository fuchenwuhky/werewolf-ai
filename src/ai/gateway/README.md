# AI：模型网关（`src/ai/gateway/`）

## 本节点负责什么

模型请求的物理出口与传输：请求载荷、尝试与重试、流式读取、错误分类，以及连接证据与操作诊断。

## 本节点不负责什么

不决定排队与预算（`../scheduling`）；不被业务层直接调用以绕过调度。

## 直接子节点与文件

| 节点 | 职责 |
|---|---|
| `llm/` | 模型请求编排：载荷、尝试、流、错误 |
| `transport/` | 传输：流读取、额度探测、连接证据、操作诊断、供应商能力 |

## 数据归属、错误与生命周期

生产 `fetch` **只允许**出现在声明的 `LLM_TRANSPORT`（见 `scripts/lint.js`）；契约用例核对"清单 == 真实 fetch 集合"。

## 对应测试与运行命令

- `node --test test/backend/ai`、`test/backend/contracts/guard-coverage-contract.test.js`
- 全量：`npm run gate`（含 `npm run coverage`）

## 新文件放在哪里

按上表职责放进对应子节点；新节点必须补本文件。不要在本层新增万能工具文件。

## 已知债务与维护责任

- 本节点是 BE-B4（STEP-014）的迁移产物：文件为**等价移动**，行为与导出未改。
- 存量结构债务（函数注释／复杂度／嵌套／参数）按域登记在
  `scripts/checks/baseline/structure-baseline.json`（**基线 ≠ 合规**），分批治理。

## 相关

- [上级节点](../../../../README.md)
- [后端计划 PLN v1.1 §4 目标结构](../../../../docs/work-items/2026/C01-web-debt/backend/planning/PLN-20261008-002-backend-v1.1.md)
