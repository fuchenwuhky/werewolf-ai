# STEP-013 测试树重组：已准备但未完成

STEP-013 的迁移**已试做并完整回退**，原因见
[ISS-20261008-004](../../../../../../docs/work-items/2026/C01-web-debt/backend/issues/ISS-20261008-004-test-tree-move-path-forms-v1.0.md)。
本目录保留可直接复用的准备成果，避免下一轮从零重做。

## 文件

| 文件 | 内容 |
|---|---|
| `test-tree-map.tsv` | 241 个测试文件的分类映射（旧路径 → 新路径，制表符分隔） |

## 分类分布（按显式规则表 + 42 个人工补正）

| 目标 | 文件数 |
|---|---|
| `test/frontend/` | 78 |
| `test/backend/engine/` | 47 |
| `test/backend/api/` | 35 |
| `test/backend/ai/` | 32 |
| `test/backend/data/` | 25 |
| `test/backend/contracts/` | 16 |
| `test/helpers/`（共享夹具单列） | 6 |
| `test/tooling/quality/` | 2 |

## 试验中已验证可行的配套改法

1. **`require` 重算**：迁移工具处理 222 个文件、900 处（纯 require 行变化）。
2. **`__dirname` 路径段修正**（两种形态，共 113 处）：
   - 逗号式 `path.join(__dirname, '..', 'src', ...)`：30 文件 / 53 处；
   - 单字符串式 `path.join(__dirname, '../../src', ...)`：36 文件 / 60 处；
   - 规则：`delta = 新目录段数 − 1`，把上溯层数加 `delta`。
3. **发现契约与夹具登记表**：`HELPERS` 键改为 `test/helpers/helpers-*.js`；
   `test/backend/contracts/tmp-isolation-guard.test.js` 的 `SELF` 常量改为新路径，
   其"不得硬编码仓库数据目录"的正则改为接受**任意层数**的上溯（原来是固定 1 段）。

以上三项在试验中都已跑通（发现契约通过），**卡点不在这里**。

## 卡点（下一轮必须先解决）

移动后仍有一批**源码级 pin 用例**判红：它们按路径读取生产源码并断言其中存在某段实现
（例如"导出路由必须 `strict:true` 读笔记与对局"）。这类用例故意对路径与内容敏感，属于守卫层，
不能靠机械改写路径解决，必须逐个读懂意图后再等价更新或重新锚定 —— 需用户裁决范围
（见 ISS-20261008-004 §5）。

## 复现

```powershell
# 试验时的完整步骤（已回退，可重放）
node <migrate.js> <map.json> --apply        # 移动 + 重算 require
node <fix-dirname-depth.js> <map.json>      # 逗号式上溯层数
node <fix-dirname-depth2.js> <map.json>     # 单字符串式上溯层数
node scripts/checks/backend/test-discovery.js
node --test
```

## 边界

- 本目录只保留**准备成果**；STEP-013 未完成，`test/` 现为 241 个平铺文件（回退后状态）。
- 回退后门禁：全量 2408 / 0 失败、`lint` 528 文件通过、结构门禁基线外新增 0。
- 环境：Windows，Node v24.14.0，分支 `codex/c01-backend-debt`。
