# RF-B1 证据：清理重试的错误语义（ACC R1-01）

对应 [RMP RF-B1](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)、ACC R1-01。

## 1 改前确实坏（负例先行）

新增 `test/backend/api/import-recovery-retry-errors.test.js`，**先跑一次留证**（`rfb1-before-fix.log`）：

```text
✔ ① 目录不存在（ENOENT）＝没有待清理记录：200 且 cleaned=0
✖ ② 目录读不到（EACCES）必须 5xx，不得报 200 成功      ← ACC R1-01 的反例
✖ ③ GET 与 POST 对同一故障给出同一类语义              ← 一个 500 一个 200
✔ ④ 错误文案脱敏
✔ ⑤ 正常可读时仍照常清理
✖ ⑤b 内部入口成功语义（旧返回形状）
ℹ tests 6 / pass 3 / fail 3
```

复现方式：只对**该用例的 saves 目录**注入 errno（`EACCES`／`EPERM`／`EIO`），
经真实 HTTP 服务与真实分发调用；不动真实目录权限、不删用户数据。

## 2 根因（两处，第二处是修完第一处才暴露的）

1. **`retryImportRecoveries` 的目录级 catch 把两类混为一谈**：
   `catch (_) { return { cleaned: 0, kept: [] } }` —— `EACCES` 与 `ENOENT` 同一条路。
   而 GET 侧（`listImportRecoveries`）早已区分 ENOENT／其它故障，两个入口语义不一致。
2. **导入路由按白名单重建响应体**：`dispatchProfileTransfer` 只从 `importApplyRes` 的结果里挑
   `pendingRecoveries` 透传，于是即便被调方标记了"未确认"，也会被过滤掉，调用方仍只看到 `ok:true`。
   这一处是**测试 ⑥ 抓出来的**——只改 `importApplyRes` 不够。

## 3 修法

| 位置 | 改动 |
|---|---|
| `retryImportRecoveries` | 返回 `{ status, body }`（与 `listImportRecoveries`／`importApplyRes` 同一约定）：`ENOENT` → 200／cleaned=0；其它 IO 故障 → **500**，文案经 `sanitizeRecoveryError` 脱敏 |
| `route-dispatcher.js` 的 POST retry | 状态由被调方决定：`r.status !== 200` 时按该状态返回，不再硬写 200 |
| `importApplyRes` | 导入本身成功仍返回 200（数据已落盘，改 5xx 会让客户端重试并重复导入），但清理无法确认时标记 `recoveryUnconfirmed` ＋ 脱敏 `recoveryError` |
| 导入路由响应重建 | 透传 `recoveryUnconfirmed`／`recoveryError`，不再过滤掉 |
| `test/backend/api/import-rollback.test.js` | 既有断言跟随新返回形状（成功语义未变：`cleaned`／`kept` 仍在 `body` 里） |

**为什么导入不整体返回 5xx**：此时导入数据已经写入，返回 5xx 会诱导客户端重试并造成重复导入。
正确做法是"成功但如实说明清理结果未知"，这也正是 ACC 要求的"不回报虚假确认"。

## 4 改后全绿

```text
✔ ① ENOENT → 200／cleaned=0
✔ ② EACCES → 5xx（不再报 200 成功）
✔ ③ GET 与 POST 同类语义（都 5xx）
✔ ④ 响应不含本机绝对路径／盘符路径
✔ ⑤ 可读目录仍照常清理（未误伤成功路径）
✔ ⑤b 内部入口成功语义不变
✔ ⑥ importApplyRes 路径：成功则标记 recoveryUnconfirmed，失败则明确 4xx/5xx
ℹ tests 7 / pass 7 / fail 0
```

## 5 门禁

| 检查 | 结果 |
|---|---|
| 全量测试 | **2431 / 0 失败**（较 RF-B1 前 +7） |
| `npm run lint` | 531 文件通过 |
| `npx eslint .` | 0 error / 7 warning（未新增） |

## 6 边界

- 未改 HTTP URL、权限、状态码语义（仅把"错误的 200"改为正确的 5xx）；
- 未删除任何测试、未放宽任何断言；既有断言只跟随返回形状调整，判定口径未变；
- 未推送、未打包、未合主线。
