# 赛后复盘与点评系统 (src/reviews/)

`src/reviews/` 负责管理对局终局后的智能复盘报告（Post-Match Review & AI Coaching）。在比赛结束后，系统自动提取全局事实与人类视角表现，调度大模型生成深度的局后复盘报告。

---

## 1. 架构定位与核心逻辑

- **全局上帝视角客观推演**：赛后点评不受人类玩家视角限制，结合整局完整暗牌底牌，精确指出人类玩家的逻辑破绽、关键轮次站边失误或高光操作；
- **异步后台作业队列（Job Store）**：复盘生成属于长耗时任务，采用独立作业机制（Review Job）异步排队生成，前端可通过轮询或 SSE 监听完成进度；
- **缓存与防重防刷**：基于终局事件流哈希（`sourceHash`）进行幂等缓存，相同对局不会重复耗费 Token 重复生成。

---

## 2. 树状功能结构

```
src/reviews/
├── README.md                      # [当前文档] 复盘点评系统架构说明文档
├── jobs.js                        # 复盘后台作业仓储与状态管理 (ReviewJobStore)
├── display.js                     # 复盘展示模型投影与状态快照
├── display-copy.js                # 复盘内容的多语言翻译副本持久化
└── transfer.js                    # 档案导入导出中的复盘数据提取与打包工具
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `jobs.js` | 维护复盘后台异步执行任务状态（pending/done/error）与结果落盘 | `ReviewJobStore`, `reviewSourceHash` |
| `display.js` | 投影复盘结构体为前端所需的安全展示视图，过滤敏感凭据 | `projectReview`, `snapshot` |
| `display-copy.js` | 管理复盘报告的双语副本存储（支持人工修正译文） | `ReviewDisplayStore` |
| `transfer.js` | 归档与解包复盘报告以支持跨设备迁移 | `completedReview` |
