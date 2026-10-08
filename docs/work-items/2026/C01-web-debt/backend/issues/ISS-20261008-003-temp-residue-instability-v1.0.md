# 临时目录残留门禁仍不稳定（清单外新失败）

任务：TASK-20261008-002。文档：ISS-20261008-003 v1.0。日期：2026-10-08，Asia/Shanghai。上报方：施工方（后端）。状态：**等待用户裁决**；STEP-005 已停工，B2 及之后未开工。

关联：[PLN v1.1](../planning/PLN-20261008-002-backend-v1.1.md) §6 BE-B1／§8／§9、[RMP STEP-005](../planning/RMP-20261008-002-backend-v1.0.md)、[CHK §3](../planning/CHK-20261008-002-backend-v1.0.md)、[GOV §7.2](../../../../../collaboration/GOV-0001-collaboration-rules-v1.1.md)、[STA-20261008-002](../research/STA-20261008-002-inherited-baseline-v1.0.md) §5 R-01。

## 1 问题

STEP-005 的目标是修好 `node scripts/tmp-residue-check.js` 的不稳定失败（R-01）。R-01 的根因已确证并修复（见 §3），但**该门禁仍然不稳定**，且失败原因换成了另外两个既有弱点。按 PLN §6「出现清单以外新失败按 ISS 停工」与 GOV §7.2「意外失败立即触发 ISS」，本 STEP 停工等待裁决。

这不是我这次施工引入的回归：失败用例 `test/save.test.js` 与它依赖的实现自 B0 基线 `ea1e5f1` 以来**未被本线程改动过**（`git log ea1e5f1..HEAD -- test/save.test.js` 为空，`git diff --stat ea1e5f1 HEAD -- src/api/common/game-persistence.js src/api/common/constants.js` 为空）；该用例早在 `0abf7af` 就存在。它属于继承存量。

## 2 复现与证据

命令：`node scripts/tmp-residue-check.js`（私有空 TEMP 跑全量测试），以及等价的
`TEMP/TMP/TMPDIR=<空目录> node --test` 以拿到完整输出。

| 运行 | 结果 | 子进程 | 观察 |
|---|---|---|---|
| 门禁 run 1 | PASS | pass 2367 / fail 0 | 沙箱顶层新增 0 项 |
| 门禁 run 2 | **FAIL** | pass 2361 / fail 1 | 沙箱残留 `ww-sse-9V5PTs`；退出码 1 |
| 门禁 run 3 | PASS | pass 2367 / fail 0 | 沙箱顶层新增 0 项 |
| 私有 TEMP run 4 | PASS | pass 2367 / fail 0 | 残留 0 项、无 `[TMP-LEAK]` |
| 私有 TEMP run 5 | PASS | pass 2367 / fail 0 | 残留 0 项、无 `[TMP-LEAK]` |
| 私有 TEMP run 6 | **FAIL** | pass 2366 / fail 1 | `test/save.test.js:153` 断言失败；残留 0 项 |

原始输出：`artifacts/acceptance/C01/backend/B1/a4fe6b7/`（`residue-run-*.txt`、`private-temp-run-*.txt`）。
另有单文件复跑 `node --test test/sse.test.js` 连续 8 次全通过（15/15），说明它需要**并发负载**才复现。

## 3 R-01 已修复部分（本 ISS 不推翻）

根因已用探针确证：`node:test` 的 `t.after` **按注册顺序执行**（探针：注册 A、B、C，输出 `ORDER=A,B,C`）。
`test/device-cost-ledger.test.js` 原先先注册 `cleanupAfter`（删独占根）、后注册 `terminateAfter(t, api)`（先等档案迁移收尾再删），于是「删目录」跑在「等迁移写完」之前，Windows 上撞 EPERM/ENOTEMPTY；`helpers-tmpdir` 的有限重试（5 次、20 ms 起线性退避）耗尽后 `removeQuietly` 只打 `[TMP-LEAK]` 警告、**不改判用例**，目录便留在私有 TEMP 里。

修复见 `a4fe6b7`：该用例改为只用 `terminateAfter(t, () => api, dir)`，并在 Api 构造前注册。修复后 `ww-device-api-test-*` 残留不再出现。

## 4 剩余两个弱点（本 ISS 请求裁决的对象）

### R-10 定时等待式并发断言（`test/save.test.js:137`，主要）

- 复现：全量并发负载下约 3 次 1 次；单文件连跑 8 次不复现。
- 实际：`AssertionError: Expected values to be strictly equal: true !== false`，位置 `test/save.test.js:153`。
- 源码：`await p1; await new Promise((r) => setTimeout(r, 20)); assert.strictEqual(entry.saving, false);`
- 判定：用例用**固定 20 ms 睡眠**等「待补写」落地，而不是等待那次写真正完成。负载下补写未在 20 ms 内结束，`entry.saving` 仍为 `true`。断言的是真实契约（并排写被禁止、补写会落地），失败的是**等待方式不确定**，不是被测行为错。
- 影响：`npm run gate` 与 `node --test` 会偶发红，直接削弱 BE-B2／B6 要建立的「门禁可信」。
- 备选处置：(a) 改为等待真实完成信号（补写 Promise／事件／轮询到 `saving === false` 且带超时上限），断言口径不变；(b) 登记为已知不稳定并暂缓。推荐 (a)，但**需裁决**，因为它超出本 STEP 的既定范围。

### R-11 清理重试预算在负载下可能耗尽，且门禁不回显原因（次要）

- 观测：门禁 run 2 残留 `ww-sse-9V5PTs`，而 `test/sse.test.js` 用的是**正确**写法（先 `terminateAfter`、再起服务）。私有 TEMP 三次复跑未再出现，也未打印 `[TMP-LEAK]`，故**未能确证**是重试耗尽还是别的路径；按 GOV 不把猜测写成已确认根因。
- 已确证的次生问题（门禁可观测性）：`scripts/tmp-residue-check.js` 在**同时**出现残留与子进程失败时，先报残留并 `exit`，于是**失败用例名与 `[TMP-LEAK]` 行都不回显**——本次 run 2 的失败用例名就是这样丢掉的，只能另起私有 TEMP 复跑才拿到。该脚本自己的注释承认这个顺序是有意为之（避免「度量无效」盖住真问题），但没有把两者都输出。
- 备选处置：(a) 该脚本改为残留与子进程失败**同时**完整回显（含失败用例名与 `[TMP-LEAK]` 行），属 BE-B2「先让检查可信」范围；(b) 加固 `dispose` 的重试预算——**注意**该函数的「最终失败仍抛出」语义被 `test/helpers-tmpdir-contract.test.js` 钉住，改动需先复核该契约；(c) 登记并暂缓。

## 5 已采取的保全措施

- 只保留日志与证据，未再修改其它业务代码；未推送、未打包、未合主线。
- R-01 的修复单独成提交（`a4fe6b7`），与未完成的判断分开记录，不冒充 STEP-005 通过。
- 未放宽任何门禁阈值、未往残留门禁的 `ALLOW` 名单加名字、未删断言、未用重试掩盖。
- STEP-005 在 CHK 中标为「等待裁决」；BE-B2～B6 未开工。

## 6 需要裁决

请选择其一：

1. **批准按 §4 备选 (a) 处理 R-10 与 R-11**（改等待方式＋让残留门禁完整回显），仍在 BE-B1／B2 范围内，不改任何验收口径与阈值。**推荐**。
2. 只批准 R-10，R-11 登记为已知债务延后。
3. 全部登记为已知不稳定并延后，STEP-005 以「R-01 已修、门禁仍不稳定」如实记录后继续 B2。
4. 其他范围／归属安排。

复工条件：用户明确选择，并记录 DEC（注明允许修改的文件范围与是否需要补回归）。沉默或超时不视为同意。
