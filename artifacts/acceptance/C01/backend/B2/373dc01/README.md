# BE-B2 STEP-006 测试发现契约证据（受测源码 `373dc01`）

对应 STEP-006、AC-B02。本目录是**迁移前基线**，供 STEP-013（测试树重组）做前后对照。

## 文件

| 文件 | 内容 |
|---|---|
| `test-discovery-map.csv` | `test/` 下 236 个文件的发现映射：仓库相对路径、静态用例数、字节数，末行为合计 |
| `discovery-check.txt` | `node scripts/checks/backend/test-discovery.js` 的输出（退出码 0） |

## 基线数字（`373dc01`）

| 项 | 值 |
|---|---|
| `test/` 下 `.js` 文件 | **236** |
| 静态顶层 `test()` 调用 | **2252** |
| 已登记夹具（无 `test()` 调用） | **6**（`helpers-desktop-notes` / `helpers-mobile-notes` / `helpers-png` / `helpers-review-worker` / `helpers-sw-module` / `helpers-tmpdir`） |
| 同名 basename | 0 组 |
| `test/` 之外的 `*test.js` | 0 个 |
| 空文件 | 0 个 |
| 问题数 | 0 |

> 数字口径说明：**静态用例数 ≠ 运行用例数**。静态计数只认顶层 `test(` 调用，不含套件内 `t.test(` 子用例，也不含循环里动态注册的用例；`node --test` 同期报告 2373 项。两者用途不同：静态数用于文件级前后对照（迁移不得改变它），运行数用于证明套件真的跑完了。

## 发现语义的实测依据

`node --test`（不带路径）默认加载 **`test/` 目录下的每一个 `.js`**，与文件名是否含 `test` 无关。
2026-10-08 用一次性探针实测：在 `test/` 下放一个既不叫 `*.test.js`、也没有任何 `test()` 调用的文件，
它照样被加载并执行了顶层副作用（探针写出的标记文件确实出现）。

推论：

1. 把测试文件移进两层目录**不会漏跑** —— 这是 BE-B3/B4 敢搬文件的前提；契约用例里另有**真实子进程**
   证明（隔离夹具根的 `test/nested/deep/probe.js` 被 `node --test` 执行）。
2. 任何放进 `test/` 的文件都会被当用例加载，所以非用例文件必须在 `HELPERS` 里登记理由。

## 复现

```powershell
node scripts/checks/backend/test-discovery.js
node scripts/checks/backend/test-discovery.js --json   # 机器可读清单
node --test test/test-discovery-contract.test.js       # 契约用例（5 项，含正负夹具）
```

## 已知边界

- 契约检查是**静态**的：它证明"文件在发现范围内、结构合法"，不替代"用例真的跑过"；后者由
  `node --test` 的运行汇总与 `scripts/tmp-residue-check.js` 的子进程 pass 数负责。
- 静态用例计数用词法剥离（复用 `check-guards` 的 `stripForScan`），不解析 AST；写成
  `require('node:test')('x', ...)` 的直连形态**不会**被计入 —— 这是有意的（否则 `'node:test'`
  这个字符串本身会被误判），但也意味着极端写法下计数会偏低。判据以结构性检查为主。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
