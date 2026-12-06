# C03 后端施工证明索引（EVD）

| 项目 | 内容 |
|---|---|
| 文档编号 | EVD-20261206-001 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **提交待验收** |
| 代码版本 | 分支 `codex/c03-backend-structure-zero`，末次代码提交 `34ae55f` |
| 环境层级 | `Local-Mock / Unit` + `Local-Real`（本地 HTTP e2e，无真实模型付费调用） |
| 证据形式 | 纯文本（无截图） |

---

## 1. 证据明细（七项齐全）

### EVD-01：`node scripts/checks/backend/structure-gate.js --json`
- **代码版本**：`34ae55f`
- **环境**：Windows PowerShell / Node.js v24.14.0
- **时间**：2026-12-06 12:05 (Asia/Shanghai)
- **操作**：`node scripts/checks/backend/structure-gate.js --json`
- **预期**：退出码 `0`，`problems=0, historical=0, fresh=0`
- **实际**：退出码 `0`；`files: 414`（`tooling: 10, production: 156, test: 248`），`problems: 0, historical: 0, fresh: 0, advisory: 0, obsolete: 0`
- **证据原文**：
```json
{
  "byKind": { "tooling": 10, "production": 156, "test": 248 },
  "files": 414,
  "problems": 0,
  "historical": 0,
  "fresh": 0,
  "advisory": 0,
  "obsolete": 0
}
```

### EVD-02：`npm test`
- **代码版本**：`34ae55f`
- **环境**：Windows PowerShell / Node.js v24.14.0（并行 `node --test`）
- **时间**：2026-12-06 12:06 (Asia/Shanghai)
- **操作**：`npm test`
- **预期**：退出码 `0`，`pass >= 2462, fail = 0, skipped = 0`
- **实际**：退出码 `0`，`tests 2462 / pass 2462 / fail 0 / cancelled 0 / skipped 0 / todo 0`（耗时 `61847.1845ms`）
- **证据原文**：
```text
▶ 测试发现契约：test/ 下 248 个 .js，静态用例 2341 项，夹具 6 个
✓ 发现契约通过（无未登记文件、无空文件、无同名 basename、无越界的 *test.js）
ℹ tests 2462
ℹ suites 0
ℹ pass 2462
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 61847.1845
```

### EVD-03：`npm run lint`
- **代码版本**：`34ae55f`
- **环境**：Windows PowerShell / Node.js v24.14.0
- **时间**：2026-12-06 12:05 (Asia/Shanghai)
- **操作**：`npm run lint`
- **预期**：退出码 `0`，0 违规
- **实际**：退出码 `0`，检查 538 个 JS 文件，9 条规则，0 违规
- **证据原文**：
```text
检查 538 个 JS 文件，9 条规则
✓ 全部通过（538 文件）
EXIT=0
```

### EVD-04：`npm run gate`
- **代码版本**：`34ae55f`
- **环境**：Windows PowerShell / Node.js v24.14.0
- **时间**：2026-12-06 12:10 (Asia/Shanghai)
- **操作**：`npm run gate`
- **预期**：退出码 `0`，全链路 17 项子门禁均通过
- **实际**：退出码 `0`，17 项子门禁全部通过（含 `coverage` 全局行 94.70% / 分支 88.13% / 函数 92.57%，`eval`、`eval:contract` 16/16、`eval:speech` 124/124、`eval:quality` 128/128、`guards` 0 违规、`structure:check` 0 违规、`discovery:check` 248 文件 / 2341 用例、`e2e` 21/21、`tmp:residue` 2462/0 且沙箱 0 残留）

### EVD-05：严格边界核对
- **代码版本**：`34ae55f`
- **时间**：2026-12-06 12:05 (Asia/Shanghai)
- **操作**：`git diff --name-only 1f691b575549ca345d9c58de6a3a092b8dcf68cc..HEAD -- web package.json package-lock.json app desktop release release-version.json`
- **预期**：退出码 `0`，空输出
- **实际**：退出码 `0`，空输出
