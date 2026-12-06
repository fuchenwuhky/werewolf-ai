# 平台：决策 journal 中性合同（`src/platform/journal-contract/`）

## 本节点负责什么

journal 的**纯合同**：内容摘要（`digest`）、失败码与语义（`failure`）、
兼容合同（`contractOf`）、已接受／候选键（`acceptedKeyOf`／`candidateKeyOf`）、`sha1` 与版本常量。

## 本节点不负责什么

不做任何 IO（落盘、读取、损坏恢复都在 `ai/context/journal.js`）；
不决定提示词与模型调用。

## 直接子节点与文件

| 文件 | 职责 |
|---|---|
| `contract.js` | 上述全部纯合同函数与常量 |

## 数据归属、错误与生命周期

`failure(code)` 返回带 `code`／`fatal`／`local`／`kind`／`retryable` 的错误，
语义是"失败关闭（fail-closed）"：读不到／对不上都不得当成缓存未命中。

## 为什么在平台层（R1-05）

引擎的决策历史需要这些工具。它们过去长在 `ai/context/journal.js` 里，
导致引擎只能经根级中转模块去拿 —— 形成"引擎反向依赖 AI"。下沉后依赖方向变为 `platform ← engine`。
`ai/context/journal.js` 继续对外导出同样的名字，公开 API 不变。

## 等价性证明

摘要算法、失败码文案与字段、兼容合同字段、键构造规则一律照搬，
由 `artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs` 的金标准在改动前后逐条比对。

## 对应测试与运行命令

- `node --test test/backend/ai`（journal 相关）
- `node artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs`
- 全量：`npm run gate`

## 已知债务与维护责任

无（本文件为 R1 返工 RF-C1 新增）。

## 相关

- [上级节点](../README.md)
