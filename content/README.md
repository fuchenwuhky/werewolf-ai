# Game Content Specifications (`content`)

## 1. 概述 (Overview)
`content` 目录是 Werewolf AI 的官方游戏规则、板子编目、角色元数据与外部权威规则来源的集中定义层。它独立于执行引擎，作为静态数据与真相之源（Source of Truth），为引擎的角色注册、校验门禁与板子设计提供可验证的数据依据。

---

## 2. 目录结构 (Directory Structure)

```
content/
├── rules/               # 官方规则库、角色编目与事实来源
│   ├── catalog.json     # 全量角色编目与引擎实现状态映射
│   ├── sources.json     # 官方资料来源清单与证据溯源
│   └── README.md        # rules 子节点说明文档
└── README.md            # 本节点说明文档
```

---

## 3. 核心职责与治理原则 (Responsibilities & Principles)
- **权威溯源 (Evidence-Backed)**：所有纳编的角色与板子设定均对应网易官方狼人杀或其他公开权威赛事的规则公布文档，严禁未经查证的主观臆造。
- **与引擎解耦 (Engine Decoupled)**：本目录仅存放静态元数据，不包含任何动态逻辑；引擎通过 `src/engine/roles.js` 和 `src/engine/rules.js` 读取或镜像这些数据。
- **自动化门禁保障**：由 `scripts/check-rule-catalog.js` 执行一致性检查（`npm run rules:check`），确保所有已声明引擎实现的身份均在引擎中有完整的测试覆盖与角色定义。
