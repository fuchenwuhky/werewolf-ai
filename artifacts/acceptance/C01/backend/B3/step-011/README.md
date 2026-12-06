# BE-B3 STEP-011 证据：`src/api` 分层（routing／transport／domains）

对应 STEP-011、AC-B02／AC-B03／AC-B10，以及 [BE-X02](../README.md)（消费者引用同步）。

## 迁移方式（等价移动，行为零改动）

用一次性工具（未入库）按映射 `git mv` 35 个文件，并把仓库内**所有**指向被移动文件的相对
`require` 重算：

- 关键点：只要**任一侧**动了就要重算 —— 目标被移动，或**引用方自己被移动**（相对深度变了）。
  工具初版只处理了前者，预演时只改写 75 处；修正后 203 处，并新增「移动后全仓相对 require
  必须都能解析」的校验（真代码 1370 处全部可解析）。
- 后缀风格保持不变（原样没有 `.js` 的不补 `.js`），因此 diff **只有 require 行变化**：
  `34 files changed, 203 insertions(+), 203 deletions(-)`。

## 新结构

```text
src/api/
  routing/     route-dispatcher.js  game-route-dispatcher.js  profile-games-dispatcher.js
  transport/   http-utils.js  rate-limiter.js  stream-routes.js
  domains/
    games/creation/   creation-routes.js  creation-helpers.js
    games/play/       game-crud / game-action / game-runtime / game-notes /
                      game-private-display / game-resume / game-persistence / game-anchor
    games/review/     game-review-routes / game-review-helpers / game-review-save-routes /
                      review-persistence / view-builder
    profiles/         profile-crud / profile-avatar / profile-export / profile-history /
                      profile-history-display / profile-review / profile-stats / profile-transfer
    configuration/    config-routes.js  system-routes.js  device-routes.js
    content/          translation-routes.js
  constants.js   lifecycle.js
```

`src/api/common/` 与 `src/api/routes/` 已删除（含各自的旧 README）；新增 10 个节点 README。

## 债务计数核对（纯移动未新增债务）

| 时点 | 结构债务条数 | 说明 |
|---|---|---|
| 迁移前 | **1701** | 含 `src/api/common`(10>8)、`src/api/routes`(25>8) 两条目录密度 |
| 迁移后、补 README 前 | 1700（历史 1398 ＋ 新增 301） | 301 全是**同一批 AST 违规换到新路径**，非新债 |
| 迁移后、补 README 后 | **1699** | 恰好 = 1701 − 2（两个已不存在的目录密度条目） |

即：**路径变了、债没变**。基线按路径记账，因此做了「重新登记」（re-key），并在提交说明与本文件
留档前后计数作为证据 —— 这不是拿基线自免：条数只减不增，且减少的两个是可解释的目录消失。

## 门禁结果（受测源码见提交）

| 检查 | 结果 |
|---|---|
| 全量测试 | **2408 项 / 0 失败** |
| `npm run lint` | 528 文件 / 9 条规则通过 |
| `npx eslint .` | 0 error / 7 warning（余 7 条属打包链路，延期） |
| `npm run coverage` | 全局 92.35／88.84／91.01；API 家族 94.15／88.98（阈值 92/84/86 与 85/75） |
| `npm run tmp:residue` | 通过（沙箱新增 0 项） |
| 结构门禁 | 基线外新增 **0**；基线内 1699、目标值提示 1 |
| 真代码相对 require | 1370 处全部可解析 |

## 被守卫抓到的两处"表过期"（BE-X02 要求的同步）

1. `test/decision-budget.test.js` 从 `src/api/common/constants.js` 读心跳常量 → 该文件已移到
   `src/api/constants.js`，用例立刻判红 → 同步测试路径（断言口径未改）。
2. `delivery/shared-module-handoff.md` 的 23 个消费者路径过期 →
   `test/shared-module-handoff-contract.test.js` 立刻判红 → 回填「迁移前路径 → 交接路径」两列。

这两条正是"表/守卫一旦过期就判红"的设计意图，不是人工发现的。

## 边界与遗留

- 本次只做**等价移动**：未改任何函数体、导出、默认值、HTTP 合同与数据根（diff 只含 require 行）。
- 领域内函数的存量结构债务（复杂度／嵌套／参数／注释）**未**在本次治理：它们按域登记在基线里，
  属 STEP-012／014／015 的范围；最终仍超标需用户批准的限期 DEC。
- `src/api/constants.js` 仍是混合聚合点（SSE 常量 ＋ 分页参数 ＋ 角色素材映射），已记为已知债务。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
