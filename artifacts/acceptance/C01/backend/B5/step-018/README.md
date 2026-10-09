# BE-B5 STEP-018 证据：文档与说明债务同步

对应 STEP-018、AC-B03／AC-B10。核心是**甄别**：哪些文档是"当前面向"（必须与实现同步），
哪些是**带日期的既成记录**（按本 STEP「不改写历史报告与已接受决策」必须保持原样）。

## 1 甄别规则（写进审计脚本，可复算）

| 归入 | 判据 |
|---|---|
| **历史快照（不改写）** | `artifacts/**`；`docs/collaboration/reports/**` 与 `GOV-*`；表单类 `ISS-／DEC-／CHG-／STA-／RES-／RMP-／CHK-／PLN-`；文件名含日期（含旧交付报告 `docs/b1*-…-2026-10-0*.md`）；`docs/` 根下的历史计划与报告 |
| **当前面向（须同步）** | 各节点 `README.md`；`docs/work-items/*/*/delivery/**` |

复扫结果：**当前面向 4 处**（3 个文件）、历史快照 47 个文件（保持原样）。

## 2 实际修改（3 个文件、3 行）

| 文件 | 旧 | 新 |
|---|---|---|
| `scripts/README.md` | `src/ai/llm-attempt.js`、`src/ai/probe.js` | `src/ai/gateway/llm/llm-attempt.js`、`src/ai/gateway/transport/probe.js` |
| `src/platform/persistence/README.md` | `src/ai/gateway/model-connection.js` | `src/ai/gateway/transport/model-connection.js` |
| `README.md`（根） | `src/request-scope.js` | `src/platform/request/scope.js` |

这三处都是**声明的物理出口／依赖清单**类事实：写错会让读者按错路径去核对守卫，
属于"说明与实现不一致"，必须同步。

## 3 一处**看起来像**旧引用、实际是设计如此的地方

`docs/.../delivery/shared-module-handoff.md` 被审计标出 23 处旧路径，但那是**表头语义**决定的：

```text
| 模块（旧路径） | 消费者（迁移前路径） | 消费者交接路径（BE-X02 已回填） | 使用的导出 |
```

第 1、2 列**本来就要写旧路径**（"旧"是列名的一部分），第 3 列才是当前真实路径。
把它"修掉"反而会毁掉这张表的作用（前后对照）。**故不改**，并在本文件留证。

## 4 README 覆盖报告（AC-B10）

`readme-coverage.csv`：遍历 `src/`、`test/`、`scripts/` 下的自有节点（含代码或有子目录的目录），
逐个记录直接代码文件数、子目录数与是否有 README。

| 项 | 值 |
|---|---|
| 自有节点 | **54** |
| 缺 README | **0** |

与结构门禁的 `readme` 规则交叉验证：`fresh = 0`（门禁侧独立复算，与本报告一致）。

覆盖到的本次治理节点包括：`src/api/{routing,transport,domains/**}`、`src/platform/{config,persistence,security,observability,errors,request}`、
`src/profiles/{catalog,avatar,transfer,migration,display}`、`src/ai/{agent/**,context,gateway/**,scheduling/**,accounting/**,learning}`、
`src/engine/{game,phases,resolution,rules,render}`、`test/{backend/**,frontend,helpers,tooling/quality}`。

## 5 未做的事（以及为什么）

- **不改写历史报告与已接受决策**：`docs/collaboration/reports/STA-20261008-001`、各 `ISS-／DEC-／CHG-`、
  `PLN／RMP／CHK`、`artifacts/**` 里的旧路径**保持原样**——它们是带日期的快照，改写会让"当时看到了什么"
  无法复核，也会掩盖"当时确实写的是旧路径"这一事实。
- **不夸大保证**：本次没有把任何"离线样本得分"改写成"真实模型质量"，也没有把"延期打包"写成通过。
  相关措辞在 STEP-017 已按"区分离线／受控网关／真实模型证据"处理。
- **不靠改文档掩盖缺陷**：本步只同步了 3 处**说明与实现不一致**；没有发现需要按缺陷处理并补回归的冲突
  （若有，会按停止条件走 ISS 而不是改文档）。

## 6 门禁（本步为文档改动，仍复核）

| 检查 | 结果 |
|---|---|
| 全量测试 | 2421 项 / 0 失败 |
| `npm run lint` | 529 文件通过 |
| 结构门禁 | 基线外新增 0（`readme` 规则 fresh=0） |
| 测试发现契约 | 通过 |

## 7 复现

```powershell
node <audit-doc-paths.js>        # 当前面向 4 处 / 历史快照 47 文件
node <gen-readme-coverage.js>    # 自有节点 54 / 缺 README 0
```

## 边界

- 只改**说明**，未改任何实现、接口、阈值或数据；文档反向补丁即可回滚。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
