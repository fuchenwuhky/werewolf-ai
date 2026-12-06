# C05 检查清单（CHK）

| 项目 | 内容 |
|---|---|
| 文档编号 | CHK-20261206-003 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **施工完成（提交待验收）；R2 待计划方独立验收** |
| 依据 | [PLN-20261206-003](PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[STA-20261206-003](STA-20261206-003-C05-live-combat-fixes-v0.1.md) |

## 1. 5 项修复逐项台账

| # | 问题编号 | 目标 | 先红后绿测试 | 施工状态 | 验收状态 |
|---:|---|---|---|---|---|
| 1 | `ISS-C05-01` | 转述他人查验不被抽为本人跳预言家 | `claim.test.js` 新增用例：转述/引用不记账，本人金水与自认保留；修前实际多出 `seer:3:good`（红），修后 6/6 绿 | 施工完成 | 未开始 |
| 2 | `ISS-C05-02` | `reflection` / 决策不再频繁撞 `LLM_OUTPUT_LIMIT` | `reflection.test.js` 新增预算用例：修前断言 `maxTokens 2000` 失败（红），修后 4000/6000 绿；`engine.test.js` 同步断言；决策轻量补救 2000/3000 | 施工完成 | 未开始 |
| 3 | `ISS-C05-03` | 禁自救时禁用/标注按钮，报错透传具体原因 | `coach-locale.test.js` 新增 `witchAntidoteUsable`/`witchSelfSaveBlocked` 用例（修前 `not a function` 红）；`i18n.test.js` 新增 `actionErrorMessage` 用例（修前红）；修后均绿 | 施工完成 | 未开始 |
| 4 | `ISS-C05-04` | 建局切换节奏不清空已验证连接状态 | `model-connection.test.js` 修改为“连接字段作废、非连接字段保留”：修前 `reasoningEffort` 用例失败（红），修后 4/4 绿；另加 API PUT `maxTokens` 保留 verified 断言 | 施工完成 | 未开始 |
| 5 | `ISS-C05-05` | 结算与历史展示本局聚合 Token/缓存消耗 | `fin07-contracts.test.js` 新增 `usageStats` 契约用例（修前缺失红，修后绿）；视图仅暴露四计数、不带 `llmStats`/密钥 | 施工完成 | 未开始 |

## 2. 全量门禁与边界

| 检查项 | 目标 | 施工状态 | 验收状态 |
|---|---|---|---|
| `node scripts/checks/backend/structure-gate.js --json` | 退出码 0；`problems=0, historical=0, fresh=0` | 施工完成：实测 0/0/0 | 未开始 |
| `npm test` | 退出码 0；pass ≥ 2462 / fail 0 / skip 0 | 施工完成：2467 过 / 0 失败 / 0 跳过 | 未开始 |
| `npm run gate` | 退出码 0；17 步全过 | 施工完成：退出码 0，17 步全过 | 未开始 |
| `npm run ui:check -- --full` | 退出码 0；控制台 0 异常 | 施工完成：退出码 0；0 未捕获异常、0 console.error/warning | 未开始 |
| 边界：无新依赖、无打包、Key 不入库/日志/截图、不合并 `main`、不推送 | 符合红线 | 施工完成：`package.json` 未改；无 Key 入库；未合并/未推送/未自签 ACC | 未开始 |
