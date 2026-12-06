# STEP-005 临时目录残留门禁证据（受测源码 `a4fe6b7`）

对应 STEP-005、AC-B02／AC-B10，以及问题单 [ISS-20261008-003](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/ISS-20261008-003-temp-residue-instability-v1.0.md)。

**本目录证明的是「R-01 已修，但门禁仍不稳定」——不是 STEP-005 通过。** STEP-005 在 CHK 中标为「等待裁决」。

## 文件

| 文件 | 内容 |
|---|---|
| `residue-run-1.txt` | `node scripts/tmp-residue-check.js` 第 1 次：PASS，沙箱新增 0 项 |
| `residue-run-2.txt` | 第 2 次：**FAIL**，`pass 2361 / fail 1`，沙箱残留 `ww-sse-9V5PTs` |
| `residue-run-3.txt` | 第 3 次：PASS，沙箱新增 0 项 |
| `private-temp-run-4.txt` | 等价命令（私有空 TEMP 跑全量）：PASS，残留 0、无 `[TMP-LEAK]` |
| `private-temp-run-5.txt` | 同上：PASS |
| `private-temp-run-6.txt` | 同上：**FAIL**，`pass 2366 / fail 1`，`test/save.test.js:153` 断言 `true !== false` |
| `sse-single-file-reruns.txt` | `node --test test/sse.test.js` 连续 8 次：8×15 项全通过 |

大日志已裁剪为「汇总段＋失败段＋`[TMP-LEAK]` 行」；完整输出可由 `TEMP=<空目录> node --test` 重现。

## 判定

| 项 | 结论 |
|---|---|
| R-01（`ww-device-api-test-*` 残留） | **已修**（`a4fe6b7`）：3 次门禁运行中该残留不再出现 |
| R-10（`test/save.test.js` 定时等待式并发断言） | **未修**，清单外新失败，已建 ISS 等待裁决；自 `0abf7af` 即存在，非本线程引入 |
| R-11（清理重试预算／门禁不回显原因） | **未确证**根因；门禁可观测性缺口已确证并写入 ISS |
| STEP-005 | **等待裁决**，不勾「施工完成」 |

## 复现

```powershell
node scripts/tmp-residue-check.js
# 需要完整输出（含失败用例名与 TMP-LEAK 行）时：
$sb = Join-Path $env:TEMP ("ww-manual-" + [guid]::NewGuid().ToString('N').Substring(0,6))
New-Item -ItemType Directory -Force -Path $sb | Out-Null
$env:TEMP=$sb; $env:TMP=$sb; $env:TMPDIR=$sb
node --test
```

环境：Windows，Node v24.14.0，npm 11.9.0，分支 `codex/c01-backend-debt`。
