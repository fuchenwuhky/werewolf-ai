# 私人标注与笔记系统 (src/annotations/)

`src/annotations/` 负责管理玩家在对局过程中记录的私人笔记（Private Notes）、座位标记（如标记某号为金水/狼/怀疑）以及针对笔记的多语言辅助展示。

---

## 1. 架构定位与安全隔离

- **绝对私密性**：笔记属于真人玩家的纯客户端私密思维记录，**绝对不会**进入任何 AI 玩家的上下文提示词（Prompt Context），防止人类的推测提前泄露给 AI 形成外挂感知；
- **乐观锁版本冲突保护**：每次修改携带 `revision` 版本号，服务端检测并发编辑冲突并提示，避免多端或恢复状态下覆盖最新草稿；
- **档案级持久化**：笔记随对局存档持久化存储在对应档案的子目录中，即便重新打开历史对局也能完整回显。

---

## 2. 树状功能结构

```
src/annotations/
├── README.md                      # [当前文档] 私人笔记架构说明文档
├── store.js                       # 笔记持久化仓储：按 profileId 与 gameId 管理笔记 JSON
└── note-translations.js           # 笔记译文映射与显示副本结构格式化工具
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `store.js` | 笔记实体的读取、更新与删除，提供基于 `revision` 的乐观并发控制 | `AnnotationStore`, `hasMeaningfulAnnotations` |
| `note-translations.js` | 管理笔记译文映射结构（displayMap），支持中英双向展示 | `NoteTranslation`, `displayMap` |
