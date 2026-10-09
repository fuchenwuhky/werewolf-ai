# BE-B4 STEP-015 证据：`src/engine` 按职责重组

对应 STEP-015、AC-B02／AC-B05／AC-B06／AC-B10，以及 BE-X02（共享模块消费者引用同步）。

## 新结构

```text
src/engine/
  game/        game  game-init  game-live  game-memory  game-queries  game-serialization  rng   （7）
  phases/      flow  flow-ask  flow-validate  flow-night  flow-night-wolf  flow-sheriff
               flow-day  flow-vote                                                            （8）
  resolution/  flow-death  damage  claims  score  review  review-assessment                    （6）
  rules/       roles  boards  rules  ruleset  visibility                                       （5）
  render/      render  text  output-language                                                   （3）
```

29 个文件等价移动；映射逐条见 `engine-migration-map.tsv`。新增/改写 6 个节点 README。
**密度**：`engine/` 0 直接文件 + 5 子目录（非叶 ≤3 ✓）；所有叶目录 ≤8（`phases` 恰好 8）。
与 STEP-014 同样，映射是按密度上限反推的。

## 本轮暴露的工具缺陷（已修，且是**类**问题而非个案）

### 缺陷 1：路径修正器只扫"被移动的文件"，漏掉"引用被移动文件的文件"

STEP-013／014 里 `ww-fix-paths-resolve.js` 只遍历**本次映射**（被移动的文件），因此能修好被移动文件
内部的 `__dirname` 路径。但**引用它们的测试**（例如用 `path.join(__dirname, …, 'src', 'engine', 'flow.js')`
读源码的 pin 用例）不在映射里，于是完全没被处理 —— STEP-015 一次性暴露 9 个失败。

修法（`ww-fix-paths-resolve2.js`）：**扫描全仓**，对每个文件用"它在本步之前的位置"解析
`__dirname` 表达式（本次移动过的用旧路径，未移动的用当前路径），再用同一张映射表求目标新位置。
这样"指向仓库根"与"指向旁边资源"仍由**解析结果**区分，不靠书写形态猜。

### 缺陷 2：接收者重建正则在**内联 require 的 path** 上二次出错

`require(path.join(__dirname, …))` 这种"path 由 require 内联取得"的写法，被接收者重建逻辑拼成了
`require(pathpath.join(…))`（重复前缀）。已修复并把这类损坏扫描全仓清零（本轮命中 1 个文件；
STEP-013 曾命中 7 个文件）。

> 两次都是**同一类**问题：工具在"猜文本"而不是"解析语义"。修正后两者都改成先解析、再改写。

## 路径跟随更新

| 形态 | 规模 |
|---|---|
| `require('…')` | 143 文件 / 290 处 |
| 字符串字面量路径 | 9 文件 / 30 处 |
| `__dirname` 路径表达式（**全仓扫描**后） | 2 文件 / 2 处（`capabilities.test.js`、`card-frame.test.js`） |
| 接收者重复损坏修复 | 1 文件 |

## 四处 pin／审计用例的等价更新（断言意图未变）

| 位置 | 改动 | 为什么等价 |
|---|---|---|
| `capabilities.test.js` 任务注册表 | 读 `src/engine/phases/flow.js` | 源码只是搬到 `phases/`，pin 的内容不变 |
| `capabilities.test.js` 伤害规则表 | 文件清单改为 `[['phases','flow.js'],['resolution','damage.js']]` | 两处扫描点未变，只是路径带上了子域目录 |
| `card-frame.test.js` 阵营配色 | 修好被工具拼坏的 `pathpath.join`，路径指向 `rules/roles.js` | 仍读同一份角色目录做一致性断言 |
| `fin07-contracts.test.js` R7 静态审计 | **平铺 readdir 改为递归** | 原实现搬家后只能看到目录、扫到 0 个模块，`checked >= 20` 会退化成假绿；改为递归后仍审计 engine／ai 全部模块 |

最后一条尤其值得记：**它原本会因为"扫到 0 个文件"而失败**（断言 `checked >= 20` 挡住了假绿）。
如果没有那条下限断言，这次搬家会让"三层身份信息审计"静默变成空审计。

## 债务计数核对（纯移动未新增债务）

| 时点 | 结构债务 | 说明 |
|---|---|---|
| STEP-014 后 | 1701 | 含 `src/engine` 作为叶目录的一条密度 |
| STEP-015 后 | **1700** | `src/engine` 变非叶且直接文件归零 → 该条消失；新叶目录均在限内 |

即 **1700 = 1701 − 1**，只减不增。

## 门禁结果

| 检查 | 结果 |
|---|---|
| 全量测试 | **2408 项 / 0 失败** |
| `npm run lint` | 528 文件 / 9 条规则通过 |
| `npx eslint .` | 0 error / 7 warning（未新增，余属打包链路延期） |
| `npm run coverage` | 全局 92.31／88.77／91.01；API 家族 94.19／89.07（阈值未降） |
| `npm run rules:check` | 通过（角色／板型目录合同） |
| `npm run tmp:residue` | 通过（沙箱新增 0 项） |
| 测试发现契约 | 通过 |
| 结构门禁 | 基线外新增 **0**；基线内 1700、目标值提示 1 |
| 交接表契约（BE-X01／X02） | 4/4 通过（`render.js`、`game-serialization.js`、`game-init.js` 等消费者路径已回填） |
| 真代码相对 require | 1451 处全部可解析 |

## 边界

- 本次为**等价移动**：未改规则口径、裁决顺序、随机数语义、序列化格式与旧存档兼容性。
- `src/engine` 内部仍有存量结构债务（函数注释、复杂度、嵌套、参数）：按域登记在基线里。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
