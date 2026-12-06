# RF-C2 证据：档案／标注／翻译／复盘领域债务清零

对应 [RMP RF-C2](../../../../../../docs/work-items/2026/C01-web-debt/backend/planning/rework-r1/RMP-20261008-002-backend-r1-v1.0.md)。

## 1 结果

| 项 | 值 |
|---|---|
| 范围 | `src/{profiles,annotations,translations,reviews}/**` |
| 清理前 | 326 处（注释 263、复杂度 45、嵌套 13、参数 2、函数行数 3） |
| 清理后 | **0** |
| 结构基线 | 1611 → **1285（−326）**，与清理量完全吻合 |

## 2 做法：只改注释 + 机械拆分，行为零改动

拆分时把原代码**原样搬进**新函数，只调整形参传递；不改判断条件、默认值、返回值、执行顺序、
错误语义与字段名。超出 4 参数的调用改为传 `opts`/`ctx` 对象（未新增对象语义）。

涉及的文件与主要拆分（复杂度 前 → 后）：

| 文件 | 前 → 后 | 主要拆分 |
|---|---:|---|
| `profiles/catalog/store.js` | 44 → 0 | `_updateInner` 22→2（拆出 5 个）、`list` 14→7、`_cleanupStaleTmp` 13→7、`_createInner` 12→6 |
| `profiles/display/public-history.js` | 38 → 0 | `displayEvent` 60→3（22 个 switch 分支改为查表 ＋ 19 个投影器）、`projectPublicHistoryRow` 34→3、`auxiliaryText` 32→5、`isPublicHistoryEvent` 12→3 |
| `profiles/display/private-history.js` | 30 → 0 | `projectPrivateHistoryRow` 54→8（含 17 个 case 分 4 组）、`isPrivateHistoryEvent` 13→2 |
| `profiles/display/history-displays.js` | 25 → 0 | `normalizeMap` 21→7、`checkSnapshot` 14→8、`peek` 12→8；`_write` 参数 5→1（跨文件位置契约，用 `...args` 保留） |
| `profiles/display/private-displays.js` | 24 → 0 | `projectPrivateDisplayRow` 20→2、`sourceText` 17→4、`validateSourceMap` 16→6 |
| `annotations/store.js` | 20 → 0 | `_readFile` 17→4、`normalizeSeatAnnotation` 16→8、`isMeaningfulSeatAnnotation` 13→6 |
| `reviews/jobs.js` | 19 → 0 | `valid` 33→8、`reviewCopy` 27→6、`read` 13→7 |
| `profiles/display/live-displays.js` | 16 → 0 | `project` 35→5、`streamPatch` 21→6 |
| `reviews/display-copy.js` | 15 → 0 | 无超标（最大复杂度正好 10），只补注释 |
| `profiles/transfer/transfer.js` | 14 → 0 | `validateImportPackage` 94→拆 18 个分步校验、`collectExportableGames` 32→、`buildExportPackage` 17→ |
| 其余 6 个文件 | 各 1～11 → 0 | 主要是补注释；`readCustomAvatar` 12→拆 2 个、翻译预览拆输入/提示词/输出校验 |

## 3 行为等价证据（每处拆分都有，且**校验器自证能报错**）

| 文件 | 验证方式 | 强度 |
|---|---|---|
| `public-history.js` | 旧版 vs 新版同 filename 编译，逐案例比 5 层（公开判定／最终行 JSON 含字段顺序／**内部投影**／中英辅助文案／是否抛异常） | **141,676 案例 / 1,273,756 条断言 / 0 不一致**；另注入 12 处变异，**12/12 全被检出** |
| `private-history.js` | 同上（含入参未被改动检查） | **197,650 条用例 / 0 不一致** |
| `history-displays.js` | 差分模糊 ＋ 存储往返 ＋ 提交前回调抛错路径 | 21,414 组 × 4 种子 ≈ **85,656 组全一致** |
| `private-displays.js` | 全分支 ＋ 存储类（并发/冻结/损坏/导入/409/413/目录穿越） | **1517 个比对点 / 0 不一致** |
| `store.js` | HEAD 版与新版同进程跑 48 步场景，归一化随机值 | **diff = 0** |
| `annotations/store.js` | 对抗输入 ＋ 种子模糊 ＋ 端到端（含落盘字节） | **0 差异** |
| `reviews/jobs.js` | 145 个比对项 ＋ **4 次反向对照** | **0 不一致**，反向对照全部报错 |
| `transfer.js` | 146 组输入（含约 100 个校验全分支） | **0 差异** |
| `display-copy.js` | ESLint **token 流**比对 | 1168 = 1168 token，**0 差异** |
| 其余 | 结构检查 0 ＋ 相关测试全绿 | — |

**"反向对照／变异注入"是本批最有价值的做法**：它证明"0 差异"不是因为校验器恒真。
这正是 RF-B 里发现的教训（校验器必须自证能报错）在施工中的落地。

## 4 自查抓到的真实偏差（如实记录）

- `public-history.js`：拆分时两次把**原始数据**与**投影后副本**搞混。
  ① 被项目自带测试抓住（`data` 为 null 时崩溃）；
  ② **单元测试未覆盖**，只有差分脚本抓到（原始计票表的非法键被投影丢弃后判定不同，
  会导致展示少一句"总票数缺失"）。两处均已修正。
- `live-displays.js`：一度把 `const` 变量重新赋值，运行期抛 `TypeError`；由回归用例暴露，已修。
- `reviews/jobs.js`：一度把 `priorRequests` 的逐条谓词写反（`some(valid)` 应为 `some(invalid)`），
  3 个用例响应码从 409/202 变 503；用 HEAD 版对照确认后逐字还原。

这三条说明：**"测试通过"不足以证明零行为改动**，差分验证是必要补充。

## 5 门禁

| 检查 | 结果 |
|---|---|
| `npm run gate` | **退出码 0**（17 步） |
| 全量测试 | **2462 / 0 失败** |
| `npm run lint` | 537 文件通过 |
| `npx eslint .` | 0 error / 7 warning（余属打包链路，延期） |
| 结构门禁 | 基线外新增 **0**；基线内 1285 |

完整日志：`rfc2-complete-gate.log`。

## 6 过程记录（并发施工的教训）

本批用了并行子代理（每文件一个），规则统一：只改注释与机械拆分、行为零改动、自己跑清零检查与
差分验证、不 commit。**教训：中途"提交全部改动"会把半成品写进历史** —— 提交 `6bbddc4` 恰好抓到
`public-history.js` 修 bug 之前的中间态。因此：
- 验收若要钉提交号，**不要钉 `6bbddc4`**，用 `a8fcb09` 或之后；
- 后续批次改为**等整批报告完成、统一验证通过后再提交**。

## 7 遗留（转交后续批次）

- `src/reviews/README.md` 表格写 `reviewSourceHash`，实际导出为 `sourceHash` —— 既有文档漂移，属 RF-D。
- 部分文件为压住 `file-lines-target` 顾问阈值做了**纯换行重排**（未改 token／运算符／字段名／顺序），
  等价性由差分与全量用例背书。

## 8 边界

- 未删除任何测试、未放宽任何断言或阈值；`live-display-sync` 那次判红是**真 bug**，改的是源码不是测试。
- 未新增依赖；未改 `web/**`；未推送、未打包、未合主线。
