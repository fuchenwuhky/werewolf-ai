# C01 后端任务

任务：TASK-20261008-002。分支：`codex/c01-backend-debt`。后端先行，串行实施。

- [研究与设施评估](research/RES-20261008-002-backend-v1.0.md)
- [继承工作区基线核对（BE-B0）](research/STA-20261008-002-inherited-baseline-v1.0.md)
- [当前计划 PLN-20261008-002 v1.1](planning/PLN-20261008-002-backend-v1.1.md)：承接原批准与最小路径补充。
- [施工路线图 RMP-20261008-002 v1.0](planning/RMP-20261008-002-backend-v1.0.md)
- [施工与验收清单 CHK-20261008-002 v1.0](planning/CHK-20261008-002-backend-v1.0.md)
- [共享模块交接路线增补](planning/RMP-20261008-002-shared-import-addendum-v1.0.md)与[补充清单](planning/CHK-20261008-002-shared-import-addendum-v1.0.md)：原路线之外必须一并执行，不重置主 CHK 进度。
- [问题与裁决](issues/README.md)
- [交付与证据](delivery/README.md)
- [周期合同与 Git 规则](../README.md)

## 本节点负责什么

服务端实现与拆分收尾、后端测试与离线评测、共用质量检查基础、后端相关说明文档。

## 本节点不负责什么

页面视觉与前端业务（前端 PLN）、安装包构建与发布（本轮按 GOV §7.4 暂停）、真实模型质量评测（预算 0，另周期授权）。

## 当前状态

- 计划：已批准（2026-10-08）。
- 施工：DEL v1.0 已交，首次验收不通过，等待返工批准；历史步骤与原始证据以主 CHK 为准，本入口不代施工方勾选。共享路径 DEC 不豁免其他前置或验收项。
- 打包：延期（不是已修复／已通过）。
- 验收：**首次独立验收 FAIL（2026-10-09，受测 dd5b2a9）**；见 [ACC R1](delivery/review-r1/ACC-20261008-002-backend-r1-v1.0.md) 与 [EVD R1](delivery/review-r1/EVD-20261008-002-backend-r1-v1.0.md)。完整 gate 通过不等于治理合同完成。
- 接续：施工方已交 DEL v1.0；[RWK R1](planning/rework-r1/RWK-20261008-002-backend-r1-v1.0.md)待用户批准，批准后再生成返工路线与清单。未批准前不施工、不交前端接入。
