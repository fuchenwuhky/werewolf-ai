# API 架构与服务端核心模块 (`src/api/`)

本目录承载狼人杀 AI 核心服务端的 REST API 与事件流管道架构。遵循项目架构治理规范，大文件拆分遵循单一职责原则，单文件行数不超过 300 行，且各级目录均具备架构说明文档。

## 目录与模块树状架构

```
src/api/
├── common/                             # 通用基础工具与协议常量
│   ├── constants.js                    # 静态常量、时间窗口、资产扫描与密钥指纹
│   ├── http-utils.js                   # HTTP 响应、Header 解析、Body 异步读取封装
│   ├── rate-limiter.js                 # 内存滑动窗口限流器
│   └── README.md                       # 通用工具模块架构说明
├── routes/                             # 细粒度业务路由处理器
│   ├── system-routes.js                # 元数据、鉴权与管理安全门禁
│   ├── config-routes.js                # LLM 配置读写、测试与探测
│   ├── device-routes.js                # 设备账本与用量查询
│   ├── creation-routes.js              # 幂等建局与开局流水线
│   ├── game-crud-routes.js             # 对局存档列表与全局多局统计
│   ├── game-action-routes.js           # 玩家决策、随时自爆、决斗与狼队夜谈
│   ├── game-runtime-routes.js          # 对局视图（脱敏）、日志与复盘
│   ├── game-notes-routes.js            # 私人单局笔记与翻译
│   ├── game-review-routes.js           # 教练复盘生成、重试与翻译
│   ├── stream-routes.js                # SSE 事件流实时长连接推送
│   ├── translation-routes.js           # 批量异步翻译任务管理
│   ├── profile-crud-routes.js          # 档案 CRUD、软删除与回收站管理
│   ├── profile-avatar-routes.js        # 档案头像缓存与乐观并发控制
│   ├── profile-transfer-routes.js      # 数据包导入导出与安全回滚
│   ├── profile-stats-routes.js         # 专属战绩统计与对局分页查询
│   ├── profile-history-routes.js       # 战局历史事件分页读取
│   ├── profile-history-display-routes.js # 历史展示层本地化翻译
│   └── README.md                       # 路由分发模块架构说明
└── README.md                           # 本节点架构文档
```

## 设计与治理准则

1. **门面调度 (Facade Pattern)**: `src/api.js` 作为轻量门面类，负责依赖注入、定时器初始化及顶层 HTTP 路径分发，具体业务委托给各子路由模块。
2. **零运行时外部依赖**: 仅使用 Node.js 原生标准库（`node:http`, `node:fs`, `node:crypto`, `node:path`）。
3. **安全与隔离**:
   - `saveDir` 与 `dataDir` 路径严格隔离，支持自动化测试独占环境；
   - 外部未授权访问由 `AuthManager` 统一拦截；
   - 敏感文件采用原子写（`tmpPathFor` + `rename`），服务启动时自动回收残留 `.tmp` 文件。
4. **测试契约保护**: 保留必要的方法签名与正则检测特征，确保上层与历史用例 100% 兼容。
