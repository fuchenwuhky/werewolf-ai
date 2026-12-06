# BE-B2 STEP-007 覆盖率门禁证据（受测源码 `cb2bd81`）

对应 STEP-007、BE-D04、AC-B02。改造内容：覆盖率报告改为按**仓库相对路径**识别，并新增 **API 家族**门禁。

## 文件

| 文件 | 内容 | 退出码 |
|---|---|---|
| `gate-pass.txt` | `node scripts/coverage-gate.js` 正例：全局与家族全部达标 | 0 |
| `gate-negative-missing-impl.txt` | 从真实 LCOV 里删掉 `src/api/routes/stream-routes.js` 一条记录后判定 | 1 |
| `gate-negative-missing-report.txt` | `--lcov=<不存在的文件>` | 1 |
| `gate-negative-empty-report.txt` | `--lcov=<只有空白的文件>` | 1 |
| `gate-negative-truncated.txt` | 去掉最后一个 `end_of_record` 的真实 LCOV | 1 |

## 实测数字（`cb2bd81`）

| 范围 | 行 | 分支 | 函数 | 阈值 |
|---|---|---|---|---|
| 全局 | **92.18%** | **88.75%** | **90.87%** | 92 / 84 / 86 |
| API 家族（门面＋`src/api/**`，36 个实现） | **94.28%** | **89.06%** | — | 85 / 75 |

- 覆盖率分母：全局 42266 行 / 15400 分支 / 3175 函数（207 个文件）；API 家族 6786 行 / 2440 分支。
- 旧口径对照（文本表格 `all files` 行）：行 92.18% / 分支 88.75% / 函数 90.87% —— 与 LCOV 聚合一致，
  交叉校验通过（差值 >0.05pp 即判红）。

## 负例逐条结果

| 注入 | 期望 | 实际 |
|---|---|---|
| 家族实现 `stream-routes.js` 记录被删 | 判红并点名该文件 | exit 1：`API 家族实现未进入覆盖率报告：src/api/routes/stream-routes.js`；家族分母由 36 文件降为 35 |
| 报告文件不存在 | 判红 | exit 1：`覆盖率报告不存在：…` |
| 报告为空（只有空白） | 判红 | exit 1：`覆盖率报告是空的…（"没测到"不等于"通过"）` |
| 报告被截断（末条缺 `end_of_record`） | 判红 | exit 1：`web/sw.js 的记录没有以 end_of_record 结束（报告被截断？）` |

## 本轮夹具发现的真实缺口（已修）

`parseLcov` 的初版只在**遇到下一条 `SF:`** 时才给上一条收尾，于是**末条记录被截断**（写盘中途进程被杀、磁盘满）会静默通过——半个报告被当成完整的用。现改为在 `end_of_record`、新 `SF:` 与文件结束三处统一收尾，未正常收尾即判红。负例 4 就是这条的回归。

## 口径说明（为什么家族聚合用原始计数）

各文件百分比做算术平均会让小文件与大文件等权：1000 行 90% 与 10 行 0% 平均成 45%，而按行加权是 89.11%。契约用例专门钉住这一点，防止实现退化成平均。

## 复现

```powershell
npm run coverage                                  # 正例
node scripts/coverage-gate.js --lcov=<file>       # 只判定已有报告
node --test test/coverage-report-contract.test.js # 7 项契约用例（含负例夹具）
```

## 边界

- 本目录只证明 Node 侧覆盖率门禁；真机、浏览器体验、真实模型质量均 NOT RUN。
- `gate-negative-*.txt` 里夹有 PowerShell 转发 stderr 的 `NativeCommandError` 噪声（`2>&1 | Out-File` 的已知副作用），不影响退出码与判据，原文保留未修饰。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
