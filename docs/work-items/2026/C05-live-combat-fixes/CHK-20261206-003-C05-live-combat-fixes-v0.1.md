# C05 检查清单（CHK）

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261206-003 |
| 版本 | v0.1（R2 返工修订；文件名沿用 v0.1 以保持既有引用） |
| 日期 | 2027-01-01（R2 返工，原 2026-12-06），Asia/Shanghai |
| 状态 | **R2 返工完成（本地提交待独立复验）** |
| 依据 | [PLN-20261206-003](PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[STA-20261206-003](STA-20261206-003-C05-live-combat-fixes-v0.1.md)、T-0016/ACC-20261206-003 返工要求 |
| 返工范围 | 工单 T-0017：B-1（ISS-C05-01）、M-1（ISS-C05-05）、m-1～m-6、F1、F3 与文档纠偏 |

## 1. 5 项修复逐项台账

| # | 问题编号 | 目标 | 先红后绿测试 | 施工状态 | 验收状态 |
|---:|---|---|---|---|---|
| 1 | `ISS-C05-01` | 转述他人查验不被抽为本人跳预言家 | **B-1 返工**：`claim.test.js` 转述/引用用例扩至带空格/逗号/冒号/引号（「3 号给 4 号发金水」「1号引用「3 号给 4 号发金水」」「听3号说，4号金水」等）；在 6ede3d9 上 7 条断言真红（如「3 号给 4 号发金水」→`seer:4:good`，期望 `[]`），修复后 6/6 绿；并列座位（「3号和4号都是金水」「3号4号金水」「我验了3号和4号，都是金水」）按多座位记账（m-6/F1）；已删除非先红用例「听3号说4号好人」（m-1） | R2 返工完成 | 未开始 |
| 2 | `ISS-C05-02` | `reflection` / 决策不再频繁撞 `LLM_OUTPUT_LIMIT` | `reflection.test.js`：修前 `maxTokens 2000` 红 → 修后 4000/6000 绿；**m-5** 新增中英文提示词断言（英文修前缺「只输出最终 JSON/不输出推理」真红）；**m-4** `decision-budget/decision-evidence/speech-guard` 改为与 `agent.js` 导出的 `CHEAP_RETRY_MAX_TOKENS=2000`/`CHEAP_RETRY_HARD_CAP=3000` 常量同源精确断言（6ede3d9 导出缺失真红） | R2 返工完成 | 未开始 |
| 3 | `ISS-C05-03` | 禁自救时禁用/标注按钮，报错透传具体原因 | 原纯函数用例：`coach-locale.test.js`（`witchAntidoteUsable`/`witchSelfSaveBlocked`）、`i18n.test.js`（`actionErrorMessage`）。**F3 补接线断言**：`desktop-game-language.test.js` 实跑桌面 `buildActionUI` 女巫面板（禁自救无可用解药按钮+标注原因；救他人/允许自救可点）与桌面/手机 `afterActionFailure` 400 透传服务端原因；`mobile-decision-dialog.test.js` 实跑手机 `buildActionUI` 女巫面板。注：F3 接线断言在 6ede3d9 基线即绿，属回归钉子，不冒充先红证据 | R2 返工完成 | 未开始 |
| 4 | `ISS-C05-04` | 建局切换节奏不清空已验证连接状态 | `model-connection.test.js`：连接字段作废、非连接字段保留；修前 `reasoningEffort` 用例失败（红），修后 4/4 绿；含 API PUT `maxTokens` 保留 verified 断言（R2 未改动） | R1 完成 | 未开始 |
| 5 | `ISS-C05-05` | 结算与历史展示本局聚合 Token/缓存消耗 | **M-1 返工**：桌面 `historyPager` 透传 `onUsage`，历史弹层用量行显示；手机历史弹层补齐同一用量行（口径一致）；`fin07-contracts.test.js` 新增历史路由 `usageStats` 断言。`desktop-public-history.test.js`/`mobile-history-flow.test.js` 的用量行断言在 6ede3d9 真红（桌面 `hidden=true`、手机无节点），修复后绿。**m-3**：`publicUsageStats`/`usageStatsOf` 统一到 `src/profiles/display/usage-stats.js`，两处调用同一实现 | R2 返工完成 | 未开始 |

## 2. 全量门禁与边界（R2 返工本次实跑）

| 检查项 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | 退出码 0；`problems=0, historical=0, fresh=0` | 施工完成：实测 0/0/0（退出码 0） | 未开始 |
| `npm test` | 退出码 0；pass ≥ 2467 / fail 0 / skip 0 | 施工完成：**2475 过 / 0 失败 / 0 跳过**（新增 8 条用例；含门禁阻塞修复的确定性用例 1 条；连续 3 次全绿） | 未开始 |
| `npm run gate` | 退出码 0；17 步全过 | 施工完成：退出码 0，17 步全过（coverage 全局 94.73/88.21/92.56，API 96.19/88.47；tmp:residue 2475/0） | 未开始 |
| `npm run ui:check -- --full` | 退出码 0；控制台 0 异常 | 施工完成：退出码 0；730 条 ✓ / 0 条 ✗；0 未捕获异常、0 console.error/warning | 未开始 |
| 边界：无新依赖、无打包、Key 不入库/日志/截图、不合并 `main`、不推送 | 符合红线 | 施工完成：`package.json`/`package-lock.json` 未改；无 Key 入库；未合并/未推送/未自签 ACC（本地提交于 `codex/c05-rework-01`） | 未开始 |

> 说明：R2 在 worktree 首次运行 `npm test`／`npm run gate` 时，既有用例 `test/backend/engine/decision/decision-hard-limits.test.js`（SSE 停滞取消时序）偶发失败（基线 `6ede3d9` 同样复现）。本轮定位为迟到响应体未取消的竞态，已做最小修复：`src/ai/gateway/llm/llm-attempt.js` 在 `sendRequest` 返回迟到响应时取消其响应体，并在 `decision-hard-limits.test.js` 新增确定性先红用例（6ede3d9 红 → 修后绿）；两文件均在本工单允许路径内，属门禁阻塞项，已在 EVD §2.4、§4 与 DEL §2、§3 披露。修复后 `npm test` 连续 3 次 2475/2475 全绿、`npm run gate` 一次 17 步全过。另：新 worktree 缺少被忽略运行产物目录 `output/playwright/`，本轮仅在 worktree 内创建该忽略空目录（不入库）。
