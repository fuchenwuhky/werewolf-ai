# BE-B3 STEP-012 证据：平台层与领域分层

对应 STEP-012、AC-B02／AC-B03／AC-B10，以及 BE-X02（消费者引用同步）。

## 迁移内容（等价移动，行为零改动）

27 个文件：13 个根级模块 + 14 个 `src/profiles/**`。

| 去向 | 文件 |
|---|---|
| `src/platform/config/` | `config.js` |
| `src/platform/persistence/` | `tmp-files.js`、`game-creation.js` |
| `src/platform/security/` | `auth.js` |
| `src/platform/observability/` | `log.js` |
| `src/platform/errors/` | `errors.js`、`http-error.js` |
| `src/platform/request/` | `handler.js`（原 `request-handler.js`）、`scope.js`（原 `request-scope.js`） |
| `src/ai/agent/` | `names.js` |
| `src/ai/gateway/` | `model-connection.js`、`model-operation.js` |
| `src/profiles/catalog/` | `store.js`、`store-validation.js`、`store-trash.js` |
| `src/profiles/avatar/` | `avatar.js`、`store-avatar.js` |
| `src/profiles/transfer/` | `transfer.js` |
| `src/profiles/migration/` | `migration.js` |
| `src/profiles/display/` | `display-text.js`、`history-capabilities.js`、`history-displays.js`、`live-displays.js`、`private-displays.js`、`private-history.js`、`public-history.js` |

`src/` 根级最终只剩 3 个 `.js`（上限 3）：`api.js`、`static.js`（入口依赖）、
`decision-history.js`（边界例外，见下）。新增 14 个节点 README；重写 `src/README.md` 与
`src/profiles/README.md`。

## 本轮抓到的两个**工具**缺陷（都是"静默假绿"类，已修）

### 缺陷 1：迁移工具的 `SKIP_DIRS` 按目录名无条件跳过

`SKIP_DIRS` 里的 `profiles` 本意是**仓库根**下的运行数据目录（`/profiles/`），
但工具按**目录名**判断，于是 `src/profiles/**` 整棵子树被跳过 —— 那 14 个文件被移动了却
**没有重算 require**，运行期直接 `MODULE_NOT_FOUND`（实测 42 处断引用）。
修法：只在**仓库根那一层**生效，判据用完整相对路径（`!rel.includes('/')`）。

### 缺陷 2：校验脚本有**同一个**盲点，因此第一次报了"全部可解析"

`ww-verify-requires.js` 的 `SKIP` 也是按目录名跳过 → 它根本没扫 `src/profiles/**`，
于是对一次真实的 42 处断引用报"✓ 全部解析得到"。修好后同一棵树立刻报 **42 处解析不到**，
证明校验恢复有效。这也是本轮**没有**把损坏状态提交出去的原因。

> 教训写进工具注释：**校验器与被校验对象不能共享同一个错误假设**，
> 否则校验只是把 bug 复述一遍。

## 守卫抓到的两个**归属**错误（不是工具问题，是我的分层判断错了）

迁移后 `node scripts/lint.js` 判红 2 处，两处都是守卫正确、我的放置错误：

| 违规 | 说明 | 处置 |
|---|---|---|
| `api-no-sync-write`：`api/domains/games/creation/game-creation.js` 同步写 | 它原本在根级、不受 API 域守卫约束；移入 API 域后守卫正确命中 | 它是**持久化存储**而非 HTTP 编排 → 改放 `platform/persistence/`（API 层不该拥有文件 IO）。**没有**用例外白名单绕过 |
| `engine-no-ai`：`engine/game/decision-history.js` 依赖 `ai/journal` | 放进 `engine/` 触发"引擎不得依赖 AI"；放进 `ai/` 又会让 `engine/flow-ask.js` 反向依赖 AI | 退回根级并登记为**边界债务**：根治办法是把 `ai/journal` 的纯工具（`digest`／`contractOf`）下沉到 `platform/`，之后它才能移入 `engine/game/` |

## 债务计数核对（纯移动未新增债务）

| 时点 | 结构债务 | 说明 |
|---|---|---|
| STEP-011 后 | 1699 | 含 `src/profiles`(叶 14>8) 一条密度 |
| STEP-012 后 | 1698 | `src/profiles` 由叶变非叶且直接文件归零 → 该条消失；`src/engine` 由叶变非叶但归一化后仍是同一条 |

即 **1698 = 1699 − 1**，只减不增。基线按路径记账，故做了重新登记（re-key），前后计数留档。

## 门禁结果

| 检查 | 结果 |
|---|---|
| 全量测试 | **2408 项 / 0 失败** |
| `npm run lint` | 528 文件 / 9 条规则通过（迁移中一度 2 处违规，已按上表改正后归零） |
| `npx eslint .` | 0 error / 7 warning（余 7 条属打包链路，延期） |
| `npm run coverage` | 全局 92.35／88.82／91.01；API 家族 94.15／89.05（阈值未降） |
| `npm run tmp:residue` | 通过（沙箱新增 0 项） |
| 结构门禁 | 基线外新增 **0**；基线内 1697、目标值提示 1 |
| 真代码相对 require | **1451 处全部可解析**（校验脚本修复后统计口径包含 `src/profiles/**`） |
| 交接表契约 | 4 项通过（23 个消费者路径已按 BE-X02 回填） |

## 边界与遗留

- 本次仍是**等价移动**：未改函数体、导出、默认值、HTTP 合同、存档 schema 与数据根。
- `src/ai/`（40+ 直接文件）与 `src/engine/`（29 直接文件）仍是平铺，密度超标留在基线里，
  由 STEP-014／015 治理。
- `src/decision-history.js` 的根级边界问题（见上）已登记。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
