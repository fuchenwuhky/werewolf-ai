# BE-B4 STEP-016 证据：临时桥接层与根级门面确认

对应 STEP-016、AC-B03。**本步没有代码改动**：审计结论是"没有需要删除的桥接层"，因此如实记录而不是
为了有产出而删文件（PLN §1「已存在的角色和能力做回归，不在重构中删除」）。

## 1 临时桥接层：0 个

审计口径：整份文件去掉注释与空行后，只剩 `require` ＋ `module.exports`／`exports.x`（≤8 行）即判为
纯转发桥接件。对 `src/**`、`test/**`、`scripts/**` 全量扫描：

```text
=== 疑似"纯转发"桥接文件 ===
  共 0 个
```

原因：B3／B4 的迁移是**移动**而不是"新建转发＋保留旧路径"，因此从未产生桥接层。
AC-B03 的"不存在几十个转发器式合规"**满足**，且不是靠删掉转发器实现的，而是从来没有。

## 2 根级门面：3 个（上限 3），逐个列出真实消费者

| 根级文件 | 消费者数 | 消费者 | 保留理由 |
|---|---|---|---|
| `src/api.js` | **35** | `server.js`、`test/backend/**`、`test/frontend/**` 的 API 用例与夹具 | API 统一门面，被进程入口直接依赖 |
| `src/static.js` | **7** | `server.js`、`test/backend/api/remediation.test.js`、`test/frontend/{first-screen-budget, offline-page, pwa, reference-frame-csp, static-cache-invalidation, static-html-cache}.test.js` | 静态服务与 CSP／资源合同，被入口直接依赖 |
| `src/decision-history.js` | **1** | `src/engine/phases/flow-ask.js` | **边界例外（R-19）**，见 §4 |

除这 3 个之外，`src/` 根级没有其它 `.js`。

## 3 死模块审计：152 个模块，零消费者 0 个

| 项 | 结果 |
|---|---|
| `src` 下模块总数 | 152 |
| 零消费者模块 | **0** |
| 入口白名单（不计入） | `src/api.js`、`src/static.js`、`src/platform/request/handler.js` |

即：搬家之后没有任何模块变成"没人引用的孤儿"。

### 附带发现：EXP01 决策辅助子树目前只有测试消费者

`src/ai/agent/decision/` 下的 `index`／`budget-escalator`／`candidate-selector`／`evidence-ranker`／
`shadow-adapter` **仅被** `test/backend/engine/decision-exp01.test.js` 引用，未接入生产路径；
同目录的 `decision-evidence.js` **有**生产消费者（`agent.js`、`prompts/*`、`schemas.js`）。

**处置：登记，不删除**（PLN §1 明确"已存在的角色和能力做回归，不在重构中删除"）。
这可能是"影子实验按设计处于休眠"（EXP01 的提交说明提到 Jev 影子实验适配器），也可能是接线在
某次改造中丢失 —— **本线程不裁决**，交独立验收／用户判断。已记入 CHK §3（R-22）。

## 4 未删除项：`src/decision-history.js`（R-19）

- 现状：它被 `src/engine/phases/flow-ask.js` 消费，但它自身 `require('../../ai/journal')`。
- 为什么不能直接搬：放进 `src/engine/**` 会触发 `engine-no-ai`（引擎不得依赖 AI）；
  放进 `src/ai/**` 又会让引擎反向依赖 AI。
- 根治路径（已登记，需另行授权）：把 `ai/journal` 里的**纯工具**（`digest`／`contractOf`）下沉到
  `src/platform/`，之后 `decision-history.js` 就能移入 `src/engine/game/`，根级随之收敛到 2 个。
- 本次处置依据：STEP-016 的**停止条件**——"某转发件仍有外部消费者且无法确认 → 保留并登记，
  不强行删除"。它确实仍有消费者，且搬它需要超出 STEP-016 授权范围（"允许修改：旧路径转发文件、README"）
  的前置重构。**不先斩后奏**。

## 5 门禁（本步无代码改动，仍复核一遍）

| 检查 | 结果 |
|---|---|
| 全量测试 | 2408 项 / 0 失败 |
| `npm run lint` | 528 文件通过 |
| `npx eslint .` | 0 error / 7 warning（余属打包链路，延期） |
| `npm run coverage` | 全局 92.31／88.77／91.01；API 家族 94.19／89.07（阈值未降） |
| 结构门禁 | 基线外新增 0（基线内 1700） |
| 测试发现契约 | 通过 |

## 6 复现

```powershell
node <audit-shims.js>        # 桥接层审计：0 个
node <audit-dead-modules.js> # 死模块审计：152 模块 / 0 零消费者
```

## 边界

- 本步**没有**修改任何源码：桥接层不存在，根级 3 个门面各有真实消费者且已列明。
- `decision-history.js` 与 EXP01 决策子树均**保留**并登记，未以"收尾"为名删除能力。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
