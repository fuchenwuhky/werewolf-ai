# C05 真模型实战问题修复交接单（STA）

| 项目 | 内容 |
|---|---|
| 文档编号 | STA-20261206-003 |
| 版本 | v0.1 |
| 日期 | 2026-12-06，Asia/Shanghai |
| 状态 | **已签发（供人工转交，待签收）** |
| 接收角色 | **前后端衔接施工**（由用户转交实际施工方；接班时请在交付首行登记实际工具与模型） |
| 起点分支 | 从 `main` 最新提交切出新分支 `codex/c05-live-combat-fixes` |
| 依据 | [DEC-20261206-008](../../../decisions/DEC-20261206-008-C05计划批准决定-v1.0.md)、[ISS-20261206-001](ISS-20261206-001-真模型实战发现问题清单-v0.1.md)、[PLN-20261206-003](PLN-20261206-003-C05-live-combat-fixes-v0.1.md)、[RMP-20261206-003](RMP-20261206-003-C05-live-combat-fixes-v0.1.md)、[CHK-20261206-003](CHK-20261206-003-C05-live-combat-fixes-v0.1.md) |

---

## 1. 改什么（先读 `AGENTS.md` → `GOV-0001` → `GOV-0004` / `GOV-0005`）

从 `main` 切出 `codex/c05-live-combat-fixes`，按 **先写会红的测试、再改代码** 原则修复以下 5 项：
1. **`ISS-C05-01`**：修复 `src/engine/resolution/claims.js` 把转述他人查验（如「3 号给 4 号发金水」）误抽成发言者本人跳预言家的问题。
2. **`ISS-C05-02`**：排查并修复 `reflection` 与高频决策在 `deepseek-chat` 下触顶 `LLM_OUTPUT_LIMIT` 的预算/提示词问题。
3. **`ISS-C05-03`**：规则禁自救时前端禁用/标注自救按钮，并在接口报错时优先显示服务端具体原因（如「本局规则不允许女巫自救」）。
4. **`ISS-C05-04`**：建局切换节奏档位保存配置时，未改地址/密钥/模型则保留原有 `connectionStatus`（不把已验证重置为未验证）。
5. **`ISS-C05-05`**：在结算与对局历史界面展示本局聚合 Token / 缓存命中统计（不含任何密钥）。

## 2. 禁止清单（严禁触碰）

- 严禁破坏代码结构门槛（`structure-gate.js --json` 必须保持 `0/0/0`）；严禁修改 `web/sw.js` 清单或内联脚本而不更新对应 pin/CSP 测试。
- 严禁将 `config.json` 或任何 API Key 写入代码、测试、文档、日志或截图。
- 严禁新增 npm 依赖、严禁打包、严禁合并 `main`、严禁推送远端、严禁自签 `ACC`。

## 3. 复制即跑验收命令（交付前全量实跑并写入 `DEL`/`EVD`）

```powershell
node scripts/checks/backend/structure-gate.js --json   # 期望: EXIT=0, problems=0, historical=0, fresh=0
npm test                                               # 期望: EXIT=0, pass>=2462, fail=0, skip=0
npm run gate                                           # 期望: EXIT=0, 17 步全过
npm run ui:check -- --full                             # 期望: EXIT=0, 控制台 0 异常
git status --porcelain=v2                              # 期望: 空输出
```
