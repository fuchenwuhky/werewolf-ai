# BE-B1 STEP-005 返工证据（受测源码 `ee8f21a`）

对应 STEP-005、R-10、R-11、AC-B02／AC-B10，依据 [DEC-20261008-003](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/DEC-20261008-003-temp-residue-rework-v1.0.md)（用户选择备选 (a)：处理 R-10＋R-11）。
停工与返工缘起见 [ISS-20261008-003](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/ISS-20261008-003-temp-residue-instability-v1.0.md)；返工**前**的失败先例保留在 [`../a4fe6b7/`](../a4fe6b7/README.md)。

## 文件

| 文件 | 内容 |
|---|---|
| `residue-run-1..4.txt` | `node scripts/tmp-residue-check.js` 连续 4 次：**全部 exit 0**，沙箱顶层新增 0 项 |
| `full-suite.txt` | `node --test` 全量汇总（裁剪）：**2367 项 / 0 失败** |
| `r11-negative-fixture.txt` | R-11 的独立负例夹具原始输出：残留＋子进程失败同时出现 → exit 1 且两类信息都回显；换成合法用例 → exit 0 |

## 判定

| 项 | 返工前 | 返工后（`ee8f21a`） |
|---|---|---|
| `tmp-residue-check` 连续运行 | 3 次里 1~2 次红 | **4 次全绿** |
| R-10 `test/save.test.js:153` | 全量并发下约 3 次 1 次断言失败 | 单文件复跑 6 次全绿；全量 4 次全绿 |
| R-11 门禁回显 | 一见残留即 exit，失败用例名与 `[TMP-LEAK]` 行丢失 | 残留块＋`[TMP-LEAK]` 行＋失败片段**都回显** |
| 判据强度 | 残留算红、「没跑完」算红 | **未变**；`ALLOW` 名单未增项、未删断言 |

## R-10 的等待方式（为什么不是「把睡眠调长」）

`saveGameDoc` 在 `finally` 里以 fire-and-forget 方式再发一次补写，并在**同一个 `finally` 内**同步把 `entry.savePromise` 换成新 Promise。因此 `await p1` 返回后 `entry.saving` 必然是 `true`（补写在飞），固定睡眠只是赌它能在 20 ms 内结束。
`waitForSaves(entry)` 改为跟随 `entry.savePromise` 直到没有在飞写，最多 5 轮；超过则由断言直接失败，真实回归不会死等。**生产代码未改动，断言口径未改动。**

## R-11 负例夹具为什么是隔离的

夹具把 `scripts/tmp-residue-check.js` 复制到 `<fixture>/scripts/`——该脚本用 `__dirname/..` 取 ROOT，于是 `node --test` 只在夹具自己的 `test/` 树里跑，**仓库源码零污染**，符合 PLN §5.1「不得在真实源码注入未提交后门完成演示」。夹具运行后已整体删除并核对不存在。

## 边界

- 证据只覆盖 Node 侧检查；真机、浏览器体验、真实模型质量均 NOT RUN。
- `r11-negative-fixture.txt` 中夹有 PowerShell 转发 stderr 时的 `NativeCommandError` 噪声（`2>&1 | Out-String` 的已知副作用），不影响退出码与判据，原文保留未修饰。
- 环境：Windows，Node v24.14.0，npm 11.9.0，分支 `codex/c01-backend-debt`。
