# BE-B2 STEP-008 守卫覆盖证据（受测源码 `e822295`）

对应 STEP-008、BE-D03、AC-B02。目标：**守卫覆盖实际实现模块，搬文件不能逃过检查**。
本目录同时覆盖 `93496f4`（守卫改造）与 `e822295`（`--scope` 观测能力）两个提交的最终状态。

## 文件

| 文件 | 内容 |
|---|---|
| `rule-scope-before.txt` | 改造**前**的守卫作用域口径（施工时一次性探针实测，探针未入库） |
| `rule-scope-after.txt` | `node scripts/lint.js --scope`：改造后每条规则实际覆盖多少文件 |
| `rule-scope-after.json` | 同上，机器可读 |
| `lint-full.txt` | `node scripts/lint.js` 全量输出（523 文件 / 9 条规则，退出码 0） |
| `guard-contract-tests.txt` | 四个守卫相关测试文件（29 项）的输出，退出码 0 |

## 作用域覆盖对照

| 规则 | 改造前 | 改造后 |
|---|---|---|
| `api-no-sync-write` | **1 个文件**（只有 `src/api.js`） | **36 个文件**（门面 ＋ `src/api/**` 全部实现） |
| `llm-must-go-through-scheduler` | 用 `norm.endsWith('src/ai/llm.js')` 认"物理出口"，而 `llm.js` 自己并不发 HTTP | 声明式清单 `LLM_TRANSPORT`（`llm-attempt.js`、`probe.js`），且由契约用例核对"清单 == 真实 `fetch(` 集合" |
| `engine-no-ai` / `ai-no-api` | 拿 `require` 的**字面量**做正则，相对深度一变即失效 | 把 `require` 解析成仓库相对路径后按领域前缀判定 |
| 其余规则 | 523 / 153 / 29 / 153 / 49（见 `rule-scope-after.json`） | 不变 |

## 负例夹具（都在 `guard-contract-tests.txt` 里）

| 注入 | 期望 | 结果 |
|---|---|---|
| `src/api/routes/deep/fixture.js` 里 `fs.writeFileSync` | 被 `api-no-sync-write` 抓 | 通过（旧作用域下这里漏过） |
| 清单外文件发 `fetch` | 被 `llm-must-go-through-scheduler` 抓 | 通过 |
| 清单外文件用 `Promise.all` | 同上 | 通过 |
| `src/engine/phases/night/deep.js` require `../../../ai/llm` | 被 `engine-no-ai` 抓 | 通过（搬家后更深相对路径） |
| `src/ai/gateway/attempt/deep.js` require `../../../api/routes/...` | 被 `ai-no-api` 抓 | 通过 |
| 声明的物理出口里发 `fetch` | 放行（否则边界变成"处处禁止"） | 通过 |
| `src/api/routes/…` 用 `fs.promises.writeFile` | 放行 | 通过 |
| 近邻前缀 `src/api-old/**`、`src/apis/**` | 不得被算进领域 | 通过 |
| 测试文件清单：夹具里 `test/nested/deep/inner.test.js` | 递归清单必须列出，平铺枚举必须漏掉 | 通过 |

## 声明式边界的三条自检

`LLM_TRANSPORT` / `AI_CONCURRENCY_OWNERS` / `API_SYNC_WRITE_ALLOWED` 由
`test/guard-coverage-contract.test.js` 核对：

1. 清单里的文件**必须存在**（改名或搬家后守卫要响亮地失败，而不是静默失效）；
2. 清单**恰好等于** `src/ai/**` 里真正出现 `fetch(`／`Promise.all` 的文件集合（多一个少一个都判红）；
3. 出口清单规模 ≤3 且都在 `src/ai/**` 下（不允许把整个 `src/ai` 设成网络白名单）。

## 同轮修掉的同类漏洞

`test/tmp-isolation-guard.test.js` 原先用平铺 `fs.readdirSync(__dirname)` 列测试文件——测试移进
子目录后会**静默漏扫**（守卫照跑照绿，实际什么都没检查）。现委托 `test-discovery.js` 的
`listTestFiles()`（递归，唯一实现），并加了自检用例与夹具证明。

## 复现

```powershell
node scripts/lint.js --scope            # 每条规则覆盖多少文件
node scripts/lint.js --scope --json
node --test test/guard-coverage-contract.test.js test/test-discovery-contract.test.js test/tmp-isolation-guard.test.js test/lint.test.js
```

## 边界

- 本目录只证明**静态守卫**的作用域与判据；运行期行为由各功能用例与 `npm run gate` 覆盖。
- `lint-full.txt` 只有 77 字节（通过时的汇总行），完整清单可用 `--scope` 重现。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
