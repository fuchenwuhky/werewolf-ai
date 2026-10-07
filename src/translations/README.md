# 异步翻译流水线系统 (src/translations/)

`src/translations/` 实现了历史旧对局内容、自由文本笔记与复盘报告的多语言翻译辅助引擎。它允许在英文界面下流畅阅读中文历史对局，且保证原文不受破坏。

---

## 1. 架构定位与原则

- **非破坏性（Non-destructive Translation）**：所有翻译生成独立的 Display Copy 副本，原始中文对局事实、玩家自由发言和时间戳保持原始哈希不变；
- **有界异步批处理（Bounded Batch Processing）**：提供可取消、带配额预算上限的批量翻译作业管理器，防止一次性翻译大量历史导致 API 额度耗尽或阻塞实时对局；
- **即时预览与快速重试**：提供针对单条笔记、历史发言和复盘段落的轻量级预览接口，支持人工校阅与编辑。

---

## 2. 树状功能结构

```
src/translations/
├── README.md                      # [当前文档] 翻译系统架构说明文档
├── batch-manager.js               # 批量翻译任务调度管理器 (BatchTranslationManager)
├── history-preview.js             # 对局历史记录翻译与预览渲染器
├── note-preview.js                # 私人笔记翻译与预览渲染器
└── review-preview.js              # 复盘点评翻译与预览渲染器
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `batch-manager.js` | 维护后台批量翻译任务队列，控制最大并发量与取消状态 | `BatchTranslationManager` |
| `history-preview.js` | 格式化并翻译对局发言历史行，控制请求预算与最长字符限制 | `previewHistoryTranslation`, `BUDGET_MS` |
| `note-preview.js` | 轻量级翻译玩家的单条座位私人笔记 | `previewNoteTranslation` |
| `review-preview.js` | 格式化并分段翻译长篇赛后 AI 复盘报告 | `previewReviewTranslation` |
