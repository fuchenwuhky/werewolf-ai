# BE-B0 接管证据（受测基线 `f986084`）

对应 STEP-001、AC-B11。本目录记录**继承工作区**的接管证据，不是阶段验收通过，也不代表门禁全绿。

## 文件

| 文件 | 内容 |
|---|---|
| `inherited-inventory.csv` | 124 项继承改动的逐文件清单：git 状态、仓库相对路径、字节数、SHA-256 |

## 生成方法（可复现）

在仓库根、分支 `codex/c01-backend-debt`、HEAD `f986084` 上：

```powershell
git status --porcelain=v1 -uall          # 展开目录，得到 124 项
Get-FileHash -Algorithm SHA256 <每个文件>  # 逐文件哈希，写入 CSV
```

## 核对结论

- 124 项 = 25 个已跟踪修改 + 99 个未跟踪文件，与 [STA-20261008-001](../../../../../../docs/collaboration/reports/STA-20261008-001-workspace-status-v1.0.md) 记载的 124 项一致。
- 7 类密钥／凭据模式扫描命中 **0**；玩家数据目录由 `.gitignore` 锚定忽略，未进入清单。
- 详细归属统计、门禁实测与已知红灯见 [STA-20261008-002](../../../../../../docs/work-items/2026/C01-web-debt/backend/research/STA-20261008-002-inherited-baseline-v1.0.md)。

## 边界

CSV 中的 SHA-256 是**接管时点**的工作区字节哈希；继承基线提交按仓库行尾（LF）入库后，工作区（CRLF）哈希会与仓库 blob 不同。复核哈希时须同时说明是工作区字节还是仓库字节。
