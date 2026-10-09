# BE-B4 STEP-014 证据：`src/ai` 按职责重组

对应 STEP-014、AC-B02／AC-B06／AC-B07／AC-B10，以及 BE-X02（共享模块消费者引用同步）。

## 新结构

```text
src/ai/
  agent/
    agent.js  speech-guard.js                  （2 个直接文件）
    runtime/    agent-json  agent-telemetry
    decision/   index  decision-evidence  evidence-ranker  candidate-selector  budget-escalator  shadow-adapter
    reflection/ agent-reflection  consistency
    persona/    personalities  strategies  spotlight  coach  coach-en  names
    prompts/    prompts  prompts-en  system-prompts  system-en  schemas
  context/      context  context-facts  context-snapshot  context-transcript  memory  journal
  gateway/
    llm/        llm  llm-attempt  llm-payload  llm-stream  llm-error
    transport/  stream  probe  provider-capabilities  model-connection  model-operation
  scheduling/
    scheduler.js
    queue/      scheduler-queue  scheduler-keys
    budgets/    request-budget  effort
  accounting/
    request-ledger  pricing  tokens            （3 个直接文件）
    device/     device-ledger  device-ledger-state  device-ledger-store
  learning/     experience  agent-lessons
```

52 个文件等价移动；映射逐条见 `ai-migration-map.tsv`。新增/改写 17 个节点 README。

**密度校验**：`ai/` 0 直接文件 + 6 子目录（非叶 ≤3 ✓）；`agent/` 2 + 5 ✓；`gateway/`、`scheduling/`、
`accounting/` 均 ≤3 直接文件；所有叶目录 ≤8（`decision` 6、`persona` 6、`context` 6、`llm` 5、`transport` 5…）。
这不是巧合：映射是按 `≤3 非叶 / ≤8 叶` 反推出来的，避免"拆完仍超标"。

## 声明式边界必须随源码搬家（守卫按设计响亮失败）

`scripts/lint.js` 的 `LLM_TRANSPORT` 与 `AI_CONCURRENCY_OWNERS` 绑的是**精确路径**，因此本轮同步为：

| 清单 | 旧 | 新 |
|---|---|---|
| `LLM_TRANSPORT` | `src/ai/llm-attempt.js` | `src/ai/gateway/llm/llm-attempt.js` |
| `LLM_TRANSPORT` | `src/ai/probe.js` | `src/ai/gateway/transport/probe.js` |
| `AI_CONCURRENCY_OWNERS` | `src/ai/probe.js` | `src/ai/gateway/transport/probe.js` |

`test/backend/contracts/guard-coverage-contract.test.js` 的三条自检（清单文件必须存在、清单**恰好等于**
`src/ai/**` 里真正出现 `fetch(`／`Promise.all` 的文件集合、规模 ≤3）**全部通过** —— 这正是 STEP-008 设计它
的目的：搬家时清单会失效，但不会静默失效。

## 路径跟随更新（复用 STEP-013 的解析式工具）

| 形态 | 规模 |
|---|---|
| `require('…')` | 124 文件 / 364 处 |
| 字符串字面量路径 | 4 文件 / 17 处 |
| `__dirname` 上溯形态 | 0 处（本轮无） |
| `require.resolve` | 0 处 |

## 两处"pin 跟随搬家"的等价更新（断言意图未变）

| 位置 | 改动 | 为什么等价 |
|---|---|---|
| `test/backend/contracts/lint.test.js` | 夹具内声明路径随源码变为 `src/ai/agent/agent.js`，其内层说明符同步为 `require('../../api')` | 仍然解析到 `src/api`；断言仍是"AI 反向依赖 API 必须被抓" |
| `test/frontend/live-text.test.js` | pin 的正则改为 `require('./ai/gateway/transport/stream')` | 仍然钉住"api.js 必须从 AI 传输层引入 live 文本提取器" |

## 债务计数核对（纯移动未新增债务）

| 时点 | 结构债务 | 说明 |
|---|---|---|
| STEP-013 后 | 1702 | 含 `src/ai` 作为叶目录的一条密度 |
| STEP-014 后 | **1701** | `src/ai` 变为非叶且直接文件归零 → 该条消失；新叶目录均在限内 → 无新增 |

即 **1701 = 1702 − 1**，只减不增。基线按路径记账，故做了重新登记（re-key），前后计数留档。

## 门禁结果

| 检查 | 结果 |
|---|---|
| 全量测试 | **2408 项 / 0 失败** |
| `npm run lint` | 528 文件 / 9 条规则通过（含分层与出口守卫） |
| `npx eslint .` | 0 error / 7 warning（未新增，余属打包链路延期） |
| `npm run coverage` | 全局 92.35／88.82／91.01；API 家族 94.19／89.13（阈值未降） |
| `npm run tmp:residue` | 通过（沙箱新增 0 项） |
| 测试发现契约 | 通过 |
| 结构门禁 | 基线外新增 **0**；基线内 1701、目标值提示 1 |
| 守卫契约（STEP-008 三条自检） | 7/7 通过 |
| 交接表契约（BE-X01／X02） | 4/4 通过（6 个共享模块消费者路径已回填） |

## 边界

- 本次为**等价移动**：未改函数体、导出、默认值、提示词、预算值、调度语义与数据根。
- `src/ai` 内部仍有存量结构债务（函数注释 397＋、复杂度、嵌套、参数）：按域登记在基线里，
  属后续分批治理；范围内最终仍超标需用户批准的限期 DEC。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
