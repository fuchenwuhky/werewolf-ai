# Rules Catalog & Evidence System (`content/rules`)

## 1. 概述 (Overview)
`content/rules` 是 Werewolf AI 项目的官方规则编目中心，负责跟踪、维护和审计官方狼人杀体系中的 64+ 种身份、技能规范以及证据出处。它通过机器可读的 JSON 格式建立起从「官方资料源」到「引擎角色实现」的双向映射。

---

## 2. 核心文件说明 (Files)

### 2.1 `catalog.json` (角色与身份总目)
- **Schema 规范**：遵循 `schemaVersion: 1` 格式。
- **角色状态分级 (`status`)**：
  - `implemented_partial`：核心规则已在引擎（`src/engine/roles.js`）实现，并由单元测试完整覆盖。
  - `catalogued`：已正式入编官方卡牌库，拥有官方技能定义，待引擎逐步排期实现。
  - `announced`：官方已正式公告（包含觉醒身份、新活动板子）。
  - `preview_only`：官方仅放出技能预告或测试服情报。
  - `additional_identity`：非发牌身份（如警长）。
- **字段定义**：包含 `id`、`engineId`（对应引擎内部枚举）、`nameZh`（标准中文名称）、`aliasesZh`（常见别名如「白痴」/「愚者」）、`sourceIds`（引用资料源 ID 数组）。

### 2.2 `sources.json` (官方证据链)
- 记录每一项规则来源的正式出处，包括网易狼人杀官网公告、版本更新日志、高校联赛规则手册等。
- 每个条目包含 `sourceId`、`title`、`url`、`archiveDate` 与 `description`。

---

## 3. 校验与持续集成 (Validation & CI)
通过运行以下命令触发自动化规则校验：
```bash
npm run rules:check
```
此命令执行 `scripts/check-rule-catalog.js`，严格校验：
1. `catalog.json` 中的 `engineId` 是否在 `src/engine/roles.js` 中完整注册；
2. 每一个 `sourceId` 是否均在 `sources.json` 中存在实体条目；
3. 角色名称与阵营归属无拼写错误或别名冲突。
