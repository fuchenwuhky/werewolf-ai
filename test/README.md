# Automated Test Suite (`test`)

## 1. 概述 (Overview)
`test` 目录包含 Werewolf AI 的全套自动化单元测试、集成测试、契约测试与回归测试套件。整个测试集包含 226 个测试文件、超过 2335 个测试用例，完全基于 Node.js 原生测试运行器（`node --test`）与断言库（`node:assert`），零引入外部测试框架依赖。

---

## 2. 测试分类体系 (Test Classification)

### 2.1 引擎与规则测试 (Engine & Rules)
- **状态流转与阶段控制**：`engine.test.js`、`engine-flow-*.test.js`、`game-lifecycle.test.js`、`ruleset-version.test.js`。
- **角色专属机制**：`engine-content-gargoyle-gravedigger.test.js`、`roles-*.test.js`、`witch-*.test.js`、`sheriff-*.test.js`。
- **伤害与死亡结算**：`damage-*.test.js`、`death-*.test.js`、`save-replay.test.js`。
- **确定性随机与复现**：`rng.test.js`、`seed-repro.test.js`。

### 2.2 AI 智能体与决策测试 (AI Reasoning & Decisions)
- **提示词组装与防注入**：`spotlight.test.js`、`prompts.test.js`、`persona-*.test.js`。
- **上下文裁剪与预算控制**：`context-budget.test.js`、`decision-budget.test.js`、`effort-replay.test.js`。
- **决策日志与游标恢复**：`journal.test.js`、`journal-replay.test.js`、`scheduler.test.js`。
- **流式思考与内心独白**：`live-text.test.js`、`stream.test.js`、`reasoning-*.test.js`。

### 2.3 HTTP API 与协议测试 (HTTP API & Network)
- **路由分发与 REST 接口**：`api.test.js`、`api-*.test.js`、`http-*.test.js`。
- **实时事件推送 (SSE)**：`sse.test.js`、`sse-reconnect.test.js`。
- **挂起任务与中断闸门**：`pending-id.test.js`、`r01-pendingid.test.js`、`interrupts.test.js`。

### 2.4 用户档案与批处理测试 (Profiles & Batch Jobs)
- **档案管理与导入导出**：`profiles-*.test.js`、`profile-*.test.js`。
- **局后复盘与教练系统**：`coach.test.js`、`coach-locale.test.js`、`review-*.test.js`。
- **批量翻译管道**：`translations-*.test.js`、`translations-batch.test.js`。

### 2.5 国际化与前端显示合约 (i18n & Display Contracts)
- **中英双语展示一致性**：`i18n.test.js`、`locale-*.test.js`、`game-locale-display.test.js`。
- **前端状态机与无头契约**：`web-*.test.js`、`mobile-*.test.js`、`card-*.test.js`。

---

## 3. 测试执行指南 (Execution Guide)

### 3.1 运行全部测试
```bash
npm test
```

### 3.2 运行特定单文件或子模块测试
```bash
node --test test/engine.test.js
node --test test/api.test.js
node --test test/coach.test.js
```

### 3.3 运行覆盖率检查
```bash
npm run coverage
```
门禁硬性要求：
- 全项目行覆盖率（Line） $\ge 92\%$
- 全项目分支覆盖率（Branch） $\ge 84\%$
- 全项目函数覆盖率（Function） $\ge 86\%$
- `src/api.js` 单文件行覆盖率 $\ge 85\%$、分支覆盖率 $\ge 75\%$
