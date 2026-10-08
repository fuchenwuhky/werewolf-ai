# BE-B1 导入恢复路由证据（受测源码 `19370b8`）

对应 STEP-002（先写失败反例）、AC-B01。**这是修复前的失败先例**，保留原样，不用最终成功日志替代。

## 文件

| 文件 | 内容 |
|---|---|
| `step-002-failing-precedent.txt` | 在 `19370b8` 上执行 `node --test test/import-recovery-routes.test.js` 的完整输出，退出码 1，4 项失败 |

## 复现

```powershell
git checkout 19370b8
node --test test/import-recovery-routes.test.js
```

## 失败项与判定

| 用例 | 实测 | 期望 | 含义 |
|---|---|---|---|
| AC-B01a | 有效记录的 item 带 `reason: 'corrupt'` | 无 `reason`，字段如实 | BE-D01 本体：`route-dispatcher.js` 缺 `path` 依赖，读取时抛 `ReferenceError`，被紧邻 catch 统一标成 corrupt |
| AC-B01c | `reason: 'corrupt'`（注入 EACCES） | `reason: 'unreadable'` + `code: 'EACCES'` | 记录读取 IO 故障与 JSON 损坏混为一谈 |
| AC-B01f | 保存目录 EPERM 时返回 200 `{items:[]}` | 5xx | 目录读不了被静默当成「没有待清理记录」 |
| AC-B01i | `kept[0].reason: 'corrupt'`（注入 EACCES） | `'unreadable'` | retry 路径同样混淆两类失败 |

6 项通过（损坏分类、空目录、目录缺失、retry 消化与幂等、权限 401），说明反例不是「全都红」的无效夹具。

## 边界

本目录的失败日志对应修复**前**的源码。修复后的通过记录见同阶段后续 SHA 目录；两者必须同时保留。
