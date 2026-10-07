# Evaluation & Quality Harness (`scripts/eval`)

## 1. 概述 (Overview)
`scripts/eval` 是 Werewolf AI 的离线评估与决策质量基准体系。通过确定性回放、多情境模拟（Scenario Benchmark）以及严格的输出契约（Contracts），量化评估不同 LLM 模型、提示词版本和推理调度策略在逻辑博弈、合规发言与阵营配合方面的综合质量。

---

## 2. 目录文件结构 (File Structure)

```
scripts/eval/
├── decision-contract.js   # 决策契约断言器：校验合法目标、死者不可操作、夜间技能限制
├── speech-contract.js     # 发言契约断言器：校验反时间幻觉、阵营立场忠诚、字数与语气规范
├── eval-harness.js        # 评估执行框架：驱动全自动离线对局、收集指标并输出报表
├── metrics.js             # 质量指标计算器：胜率、首夜刀中率、投中狼率、Token 与耗时统计
├── quality-bench.js       # 多板子基准测试脚本：自动化批处理测试入口
├── quality-scenarios.js   # 标准测试情境集：预设残局、真假预言家对跳、倒钩/悍跳博弈用例
└── README.md              # 本节点说明文档
```

---

## 3. 核心机制与契约 (Core Mechanisms & Contracts)

### 3.1 决策契约 (`decision-contract.js`)
- **目标合法性**：校验返回的 target 是否在可选 candidates 集合内。
- **存活状态约束**：除遗言或特殊技能外，死亡玩家绝不可被指派日间/夜间主动动作。
- **不可撤销性与单次性**：校验女巫解药/毒药单局单次、守卫不可同人连守（按局规）等状态约束。

### 3.2 发言契约 (`speech-contract.js`)
- **身份防泄漏**：严禁好人方在未知情况下声称全知全能，严禁狼人在公开日间发言泄露夜间狼队讨论与刀口机密。
- **反时间幻觉**：严禁 AI 引用尚未发生或已发生天数错误的事件。
- **格式规范**：发言必须经过过滤清理，不得输出未经解析的 Raw JSON 或系统控制字符。

### 3.3 质量基准与场景测试 (`quality-bench.js`, `quality-scenarios.js`)
- **场景覆盖**：涵盖 9 人标准局、10 人进阶局、12 人白狼王骑士局、摄梦人狼美人局与石像鬼守墓人局等经典板子。
- **评分雷达图**：从「立场忠诚度」、「逻辑闭环度」、「技能精准度」、「格式合规率」四大维度综合评定 AI 表现。
