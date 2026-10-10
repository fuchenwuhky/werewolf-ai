# 后端测试：检查工具契约（`test/backend/checks/`）

## 本节点负责什么

钉住**检查工具本身可信**：结构计量的词法单元口径、基线棘轮（存量不得恶化）、依赖图身份与环／跨层可达、
覆盖率门禁对子进程异常的判定。这些是 R1 返工 RF-B 新增的契约。

## 本节点不负责什么

不放业务用例；不放既有门禁契约（那些在 `../contracts/`，其细分属 RF-C5）。

## 直接子节点与文件

| 文件 | 职责 |
|---|---|
| `dependency-graph-identity-contract.test.js` | 依赖图身份归一、环检测、跨层可达、缺依赖 |
| `structure-metrics-monotonic-contract.test.js` | 有效行词法计量、度量值抽取、存量恶化判红、旧版本基线 |
| `coverage-gate-childrun-contract.test.js` | 覆盖率门禁对子进程非零退出／信号终止／摘要缺失的判定 |

## 数据归属、错误与生命周期

失败场景用**受控夹具根**或**真实子进程**构造，不污染仓库、不动用户数据；临时根用完即删。

## 对应测试与运行命令

- `node --test test/backend/checks`
- 全量：`npm run gate`

## 新文件放在哪里

新增"检查工具契约"放本节点；新增"业务门禁契约"放 `../contracts/` 的对应子域。

## 已知债务与维护责任

- `test/backend/contracts` 仍是叶目录超 8 个直接文件的存量（按 RF-C5 细分，已登记基线）。
  本节点是为了**不再往超限目录里加文件**（GOV §6.2：第 9 个加入前先设计子领域）而单独设立的。

## 相关

- [上级节点](../README.md)
- [R1 返工路线图](../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)
