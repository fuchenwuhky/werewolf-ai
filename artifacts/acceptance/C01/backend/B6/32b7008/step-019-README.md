# BE-B6 STEP-019 证据：全量 gate 与合同快照

对应 STEP-019、AC-B10。HEAD = `32b7008`（分支 `codex/c01-backend-debt`）。
命令合同取自 `package.json` 的 `gate`，**未自造快速绿灯**。

## 1 第一次运行：gate 判红 —— 并抓出一个**我自己引入的真实回归**

第一次 `npm run gate` 在 `e2e` 失败：

```text
✗ meta：角色卡图占位已就绪          （断言：meta.roleArt 且键数 ≥ 9）
✗ 1 项未通过
```

### 根因

`src/api/constants.js` 里的两处 `__dirname` 路径**上溯层数多了一层**：

| 位置 | 原值 | 解析结果 | 应为 |
|---|---|---|---|
| 默认存档目录 | `path.join(__dirname, '..','..','..', 'saves')` | `<仓库父目录>/saves` ✗ | `'..','..'` → `<仓库>/saves` |
| 角色卡图目录 | `path.join(__dirname, '..','..','..', 'web','assets','roles')` | `<仓库父目录>/web/assets/roles` ✗ | `'..','..'` → `<仓库>/web/assets/roles` |

### 是我引入的，不是继承的

```text
$ git ls-tree -r --name-only ea1e5f1 | grep constants.js
src/api/common/constants.js          ← B0 时在 common/ 下，3 层上溯是**正确**的
$ git show 97872a5:src/api/constants.js | grep ROLE_ASSETS_DIR
const ROLE_ASSETS_DIR = path.join(__dirname, '..', '..', '..', 'web', 'assets', 'roles');
```

STEP-011（`97872a5`）把它从 `src/api/common/` 搬到 `src/api/`，`require` 被工具重算了，
但**路径段形式的 `__dirname` 没有被重算** —— 当时我的解析式路径修正器还不存在
（它是 STEP-013 才建、STEP-015 才推广到"全仓扫描"的）。这就是那类缺陷留下的尾巴。

### 为什么一直没被发现

`roleArtMap()` 用 `try { readdirSync } catch (_) { /* 目录不存在时静默跳过 */ }`，
所以坏路径**不报错**、只返回空表；`SAVE_DIR` 的错向也被上层"目录不存在就跳过"消化。
前面各步我只跑了 `node --test`／lint／eslint／coverage／tmp:residue／结构门禁／发现契约，
**没有跑 e2e** —— 这正是 STEP-019 存在的意义：全量命令合同能捞到单步复核捞不到的东西。

## 2 修复与**回归防护**

| 动作 | 内容 |
|---|---|
| 修 | 两处改为 2 层上溯，并在注释里写明"上溯层数必须与本文件当前位置一致"与这次事故的由来 |
| 扫 | 新增全仓扫描：解析 `src/**` 里所有**纯字面量** `path.join(__dirname, …)`，解析不到即报 |
| 结果 | 修前 2 处（都在同一文件）；修后 **0 处** |
| 回归用例 | 新增 `test/backend/contracts/dirname-path-targets.test.js`（3 项） |

回归用例钉住的不变量：

1. `src/**` 每个纯字面量 `__dirname` 路径**必须解析到真实存在的目标**；
2. 例外必须登记在 `ALLOW` 里并写明理由（≥8 字），**且不得登记已不再出现的例外**（防过期白名单）；
3. 已知的两个真实回归点保持正确（用例由来的"化石"断言）。

> 这条用例的价值在于它拦的是**整类**问题，而不是这一个文件：
> 任何一次"把文件搬到不同深度"的操作，只要漏改 `__dirname` 路径段，就会在这里判红。

## 3 第二次运行：gate 全绿（退出码 0）

| 步骤 | 结果 |
|---|---|
| `lint` | ✓ 530 文件 / 9 条规则 |
| `eslint` | 0 error / **7 warning**（全部属打包链路，按 PLN §4 延期；未新增） |
| `rules:check` | ✓ |
| `i18n:check` | ✓ |
| `audio:check` | ✓ |
| `coverage` | ✓ 全局 92/84/86 与 API 家族 85/75 均达标 |
| `eval` | ✓ 全部指标在容差内（30 局） |
| `eval:contract` | ✓ |
| `eval:speech` | ✓ |
| `eval:quality` | ✓ 离线基准必需指标全部达标（退出码 0） |
| `brand:check` | ✓ |
| `version:check` | ✓ |
| `guards` | ✓ pin 敏感用例 4 文件通过；守卫通过 |
| `e2e` | ✓ **全部端到端检查通过**（含先前判红的 `meta：角色卡图占位已就绪`） |
| `tmp:residue` | ✓ 零残留（除已实证的 npm 自带 node-compile-cache） |

完整日志：`gate-full.log`。**`npm run gate` 退出码 0。**

## 4 合同快照

`gate-contract.json` 记录：gate 命令字符串（逐字取自 `package.json`）、HEAD、分支、
每步退出码与关键输出行、测试与覆盖率数字。用于独立验收方复算。

## 5 边界与自评

- 本步**修了一个真实缺陷**（不是文档问题）：它由我本周期 STEP-011 引入，属"施工引入的回归"，
  已在同一步修复并补回归用例；未以"e2e 本来就红"为由绕过（事实上它在 STA／ISS 里**没有**被登记为已知红灯）。
- 剩余 7 条 eslint warning 全部在打包链路脚本（`exe-native-roundtrip.js`×5、`packaged-exe-probe.js`×1、
  `reverse-ab.js`×1），按 PLN §4"无关发布脚本不随意重写"与本周期暂停打包的约定**延期**，未冒充通过。
- 环境：Windows，Node v24.14.0。
