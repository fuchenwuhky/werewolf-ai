# RF-B2 证据：覆盖率门禁的子进程可信度（ACC R1-02）

对应 [RMP RF-B2](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)、ACC R1-02。

## 1 改前确实坏（同一批场景的判据对照）

`rfb2-before-after.cjs` 把**旧判据逐字复刻**（修复前 `main()` 里唯一的检查，只匹配文本 `ℹ fail N`），
与新的 `judgeChildRun()` 跑同一批场景：

```text
场景                            旧判据     新判据
正常结束（对照）                      PASS    PASS
非零退出 7（LCOV 合法）               PASS    FAIL
被 SIGTERM 终止                  PASS    FAIL
spawn 失败（ENOBUFS）             PASS    FAIL
摘要缺失（没跑完）                     PASS    FAIL
摘要显示 1 项失败                    FAIL    FAIL

旧判据判错（漏放）的场景数：4
```

**旧判据漏放 4 类**：非零退出、被信号终止、spawn 失败、摘要缺失 —— 全部来自 ACC R1-02 的反例。
探针自带一致性断言（漏放少于 3 类就判探针失效），避免"探针什么都没证明"。

原始输出：`rfb2-before-after.json`；复跑：`node artifacts/acceptance/C01/backend/RF-B/rfb2-before-after.cjs`。

## 2 根因

`runCoverage()` 其实**已经返回** `status`，但 `main()` 从未读取它；唯一的检查是：

```js
const fail = /^ℹ fail (\d+)/m.exec(out);
if (fail && Number(fail[1]) > 0) { … }
```

子进程被杀死或异常退出而来不及打印末尾摘要时，`fail` 为 `null` → 一条问题都不报，
于是门禁只看 LCOV 数字并打印"通过"。**有合法 LCOV 不等于测试正常结束。**

## 3 修法

| 位置 | 改动 |
|---|---|
| `runCoverage()` | 返回值补 `signal`／`error`（原来只带 `status`／`out`） |
| 新增 `judgeChildRun(run)` | 四项都要满足才健康：无 spawn 错误、无信号终止、`status===0`、**摘要齐备**（`ℹ tests`／`pass`／`fail` 都能读到）且 `fail=0` |
| `main()` | 子进程健康**先于**覆盖率数字：不健康直接计入问题清单 |
| 交叉校验 | 由"只比行"扩为**行／分支／函数三项**都比（同一份报告两个口径必须一致） |
| `--lcov` 离线模式 | 显式打印"不校验测试是否正常结束"，避免被当成"测试也通过了" |
| `main(argv, deps)` | 可注入 runner，便于契约用例用**真实子进程**构造失败场景 |

## 4 改后验证（真实子进程，不是只对 parser 打桩）

`test/backend/contracts/coverage-gate-childrun-contract.test.js`（7 项，全通过）：

| 用例 | 构造方式 | 期望 |
|---|---|---|
| ① 非零退出 | 真实子进程 `process.exit(7)`，LCOV 合法完整 | 门禁非零 |
| ② 信号终止 | 真实子进程自我 `SIGTERM` | 门禁非零 |
| ③ 摘要缺失 | 真实子进程正常退出但不打印摘要 | 门禁非零 |
| ④ 有失败用例 | 摘要 `fail 1` | 门禁非零 |
| ⑤ **合法对照** | 真实子进程退出 0 ＋ 摘要齐备 ＋ 100% 报告 | **门禁通过**（防止修成"一律拒绝"） |
| ⑥ 单测 | `judgeChildRun` 覆盖 spawn 错误等五类 | 逐类命中 |
| ⑦ 离线模式 | 缺报告必须非零；合法离线报告通过 | 语义明确 |

## 5 真实门禁仍通过（阈值未降）

```text
✓ 全局行 92.72%  ✓ 分支 88.77%  ✓ 函数 91.09%
✓ API 家族行 94.39%  ✓ 分支 89.27%
· 旧口径对照（文本表格 all files）：行 92.72% / 分支 88.77% / 函数 91.09%
✓ 覆盖率门禁通过
```

三项交叉校验一致，说明扩面后的校验没有误报。阈值仍为全局 92/84/86、API 家族 85/75。

## 6 门禁

| 检查 | 结果 |
|---|---|
| 全量测试 | **2438 / 0 失败**（较 RF-B2 前 +7） |
| `npm run coverage` | 通过（退出码 0） |
| `npm run lint` | 532 文件通过 |
| `npx eslint .` | 0 error / 7 warning（未新增） |

## 7 边界

- 未放宽任何阈值；本次是**新增**原本不存在的阻断判定（子进程健康）。
- 未删除任何测试、未删断言；`--lcov` 离线模式的能力保留，但把它的前提写清楚了。
- 未推送、未打包、未合主线。
