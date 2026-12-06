# BE-B3 STEP-013 证据：后端测试树重组

对应 STEP-013、AC-B02／AC-B03／AC-B10，依据 [DEC-20261008-004](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/DEC-20261008-004-test-tree-rework-v1.0.md)
（用户批准专项返工）。受阻与第一次失败尝试见 [ISS-20261008-004](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/ISS-20261008-004-test-tree-move-path-forms-v1.0.md)。

## 新结构

```text
test/
  backend/api/          35 个（HTTP 路由、合同、导入导出、建局与恢复）
  backend/ai/           32 个（智能体、上下文、网关、调度、账本、模型配置）
  backend/engine/       47 个（引擎、规则、阶段、复盘投影）
  backend/data/         25 个（档案、头像、标注、展示副本、统计）
  backend/contracts/    16 个（lint／guards／structure／coverage／发现契约／夹具契约）
  frontend/             78 个（前端页面与静态资源，内部结构由前端 PLN 整理）
  helpers/               6 个（共享夹具，不注册用例）
  tooling/quality/       2 个（离线质量评测）
```

分类依据：**显式规则表**（按文件名语义）＋ 42 个人工补正，映射逐条保留在 `test-tree-map.tsv`。
纯按 `require` 统计分类会产生明显误分（例如 `api.test.js` 因为 `require('../src/api')` 里裸 `src/api`
不匹配前缀正则而被归到引擎），故改用规则表。

## 文件

| 文件 | 内容 |
|---|---|
| `test-tree-map.tsv` | 241 个文件的分类映射（旧路径 → 新路径） |
| `test-discovery-map-after.csv` | 迁移后的发现映射（文件 → 静态用例数），供与 STEP-006 的迁移前基线对照 |
| `discovery-check.txt` | `node scripts/checks/backend/test-discovery.js` 输出（退出码 0） |
| `structure-gate.json` | 结构门禁汇总（裁剪件） |
| `full-suite.txt` | 全量测试汇总 |

## 迁移前后对照

| 项 | 迁移前（STEP-006 基线） | 迁移后 |
|---|---|---|
| `test/` 下文件数 | 236 | **241**（B2 期间新增了 5 个契约用例文件） |
| 静态用例数 | 2252 | **2287** |
| 夹具数 | 6 | 6（路径变为 `test/helpers/helpers-*.js`） |
| 同名 basename / 空文件 / 越界 `*test.js` | 0 | **0** |
| 发现契约问题 | 0 | **0** |

## 路径跟随更新：六类书写形态（这才是本轮真正的难点）

迁移工具只重算 `require(...)`，而测试用**多种方式**引用仓库路径。逐类发现并处理：

| # | 形态 | 规模 | 处理 |
|---|---|---|---|
| 1 | `require('…')` | 222 文件 / 900 处 | 解析→映射→重算相对路径 |
| 2 | `require.resolve('…')` | 2 处 | 同上（原正则只匹配 `require(`） |
| 3 | `path.join(__dirname, '..', …)`（每段带逗号） | 30 文件 / 53 处 | 见下"错路线" |
| 4 | `path.join(__dirname, '../../x')`（单字符串） | 36 文件 / 60 处 | 同上 |
| 5 | `path.join(__dirname, '..')`（末段无逗号） | 64 文件 / 88 处 | 同上 |
| 6 | **接收者不限**：`require('node:path').join(__dirname, …)` | 7 文件 / 14 处 | 同上（原正则写死 `path.` 前缀） |
| 7 | **字符串字面量**路径（`'test/sw-shell.test.js'`） | 13 文件 / 18 处 | 解析→映射→重写；不存在于仓库的（夹具/注释）保持不动并列出 |
| 8 | **分段拼接**（`path.join(ROOT, 'test', 'x.test.js')`） | 1 处 | 按段替换 |
| 9 | **子进程脚本串**里的 require（`node -e` 以仓库根为 cwd） | 1 处 | 改为 `./test/helpers/helpers-tmpdir` |
| 10 | 夹具字符串（`guards.test.js` 模拟 `node --test` 输出） | 1 文件 | 随 pin 清单同步，**断言未改** |

### 走错的路（如实留档）

第 3～5 类最初用**正则补丁**逐形态修，三轮结果：v1 后失败 151 → v2 → v3 后**升到 186**、
用例总数从 2350 **掉到 2303**（有用例文件加载即崩）。原因是机械加深会把"指向同目录兄弟资源"的
引用也一并加深。改为**把 `__dirname` 表达式当作 require 处理**（先解析、再用同一张映射表求新位置、
最后重算相对层数）后，失败数从 151 直接降到 31，且"解析不到的目标"可以保持不动并列出。
工具本身也出过一次错（接收者重建正则漏了 `:`，把 `require('node:path').join(` 改成
`require('node:path')path').join(`，7 个文件语法错），已定位并修复 —— 这条也留在 ISS 里。

## 配套同步（生产文件与守卫）

| 位置 | 改动 | 理由 |
|---|---|---|
| `scripts/check-guards.js` | `PIN_TESTS`／`CRLF_SENSITIVE_TESTS` 的 4 个测试路径 | pin 清单必须跟随被 pin 的文件搬家，否则守卫漏跑 |
| `scripts/checks/backend/test-discovery.js` | `HELPERS` 键 → `test/helpers/helpers-*.js` | 夹具登记表必须与真实路径一致 |
| `test/backend/contracts/tmp-isolation-guard.test.js` | `SELF` 常量；独立枚举的**起点与前缀**；`repoJoin` 正则接受任意层数 | 原实现写死"平铺 + 前缀 `test`"，分层后会把一个子目录拿去比全量清单 |
| `test/backend/contracts/lint.test.js` | 还原 2 处被误改的**夹具**字符串 | 夹具是合成源码，不是真实引用 |

## 债务计数核对（纯移动未新增债务，除已登记的目录密度）

| 项 | 值 |
|---|---|
| 迁移前基线 | 1697 条（含 `test/` 作为叶目录的一条密度） |
| 迁移后 | **1702** 条 = 1697 − 1（`test/` 变非叶、直接文件归零）＋ 6（新的 6 个子目录各自叶目录超标） |

新增的 6 条是**平铺下移一层**：`test/backend/{api,ai,engine,data,contracts}` 与 `test/frontend/`
各自仍有 16～78 个直接文件。PLN §4 的目标树**到此为止**（`test/backend/ # api/ai/engine/data/contracts`），
更深细分需要后续裁决；`test/frontend/` 按计划由前端 PLN 整理。这 6 条已登记进基线并标注
**基线 ≠ 合规**，将随 B6 的限期 DEC 一并处理。

## 门禁结果

| 检查 | 结果 |
|---|---|
| 全量测试 | **2408 项 / 0 失败** |
| `npm run lint` | 528 文件 / 9 条规则通过 |
| `npx eslint .` | 0 error / **7 warning**（全部属打包链路，延期；未新增） |
| `npm run coverage` | 全局 92.36／88.87／91.01；API 家族 94.24／89.30（阈值未降） |
| `npm run tmp:residue` | 通过（沙箱新增 0 项） |
| 测试发现契约 | 通过（241 文件 / 2287 静态用例 / 6 夹具 / 0 问题） |
| 结构门禁 | 基线外新增 **0**；基线内 1702、目标值提示 1 |
| 真代码相对 require | 1451 处全部可解析 |

## 边界

- 本次为**等价移动**：未改任何用例的判定口径、期望或失败判定；未删除任何用例。
- 唯一"内容性"改动是夹具路径字符串与 pin 清单跟随搬家，已在 §配套同步 逐条列出。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
