# R-22 生产可达性核对（RF-D5 证据）

对应 [CHK RF-D5](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/CHK-20261008-002-backend-r1-v1.0.md) 中的
"R22 写明未上线与生产可达性"。

## 结论：`src/ai/agent/decision/` **是生产可达的**，不是"仅测试引用"

早期清单（R-22）把该目录描述为"仅测试引用、待裁决"。RF-C4 施工前按流程核对引用，
**该前提不成立**：

| 引用方 | 类型 |
|---|---|
| `src/ai/agent/agent.js` | **生产路径** |
| `src/ai/agent/prompts/prompts.js` | **生产路径** |
| `src/ai/agent/prompts/prompts-en.js` | **生产路径** |
| `src/ai/agent/prompts/schemas.js` | **生产路径** |
| `src/ai/context/context.js` | **生产路径** |
| `scripts/eval/decision-contract.js` | 评测链路 |
| `scripts/eval/quality-bench.js` | 评测链路 |
| `scripts/eval/quality-scenarios.js` | 评测链路 |
| `scripts/eval/speech-contract.js` | 评测链路 |
| `test/backend/ai/speech-guard.test.js` | 测试 |
| `test/backend/engine/decision-evidence.test.js` | 测试 |
| `test/frontend/content-locale-game.test.js` | 测试 |

## 为什么这条很重要

如果按 R-22 的原前提处置（例如"仅测试引用 → 可删除或豁免"），会**直接删掉生产代码**：
AI 代理的决策证据链与发言守卫都依赖它。

因此本次处置为：**按正常生产文件治理**（补注释 + 机械拆分到阈值内），
**不删除、不豁免**。这也回答 RF-D5 需要写明的问题——该模块**已在生产路径上**。

## 复核命令

```bash
# 列出全部引用方（仓库根执行）
grep -rn "decision-evidence" src test scripts --include=*.js
# 目录内容
ls src/ai/agent/decision/
```

## 边界

- 本文件只记录**核对结果**，不含任何代码改动。
- `src/ai/agent/decision/` 的结构债务按 RF-C4 正常治理，不走"测试专用文件"口径。
- 若计划方认为 R-22 的原前提另有依据（例如"未上线"指的是**功能未对外发布**而非"无生产引用"），
  请以 DEC 形式澄清——两种口径的处置结论不同，我不擅自代决。
