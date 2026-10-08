# 本机玩家档案与历史系统 (src/profiles/)

`src/profiles/` 负责管理用户的本机个性化档案（Profile）、自定义头像、战绩统计、对局历史回溯以及跨设备导入导出。

---

## 1. 架构定位与安全原则

- **免密本机多档案模型**：适用于家庭或单机环境，无需复杂云端账户密码，多个玩家可在同一设备上独立维护昵称、战绩和头像；
- **软删除与回收站机制（Trash & Recovery）**：删除档案默认移入回收站（`trash`），避免用户因误触导致战绩与历史归档永久灭失；
- **对局归属与私密数据隔离**：每局比赛记录其归属档案 `ownerProfileId`。仅持有对应档案授权或单局私密令牌的请求，才被允许访问该局的私密内心笔记与视角历史。

---

## 2. 树状功能结构

```
src/profiles/
├── store.js                       # 档案核心持久化仓储主入口 (ProfileStore: 乐观并发 CRUD, 原子写)
├── store-validation.js            # 档案字段校验、长度码点检查与异常类定义
├── store-avatar.js                # 自定义头像二进制落盘、SHA-256 核验与安全回滚
├── store-trash.js                 # 档案回收站物理安全删除、恢复与启动自愈对账
├── avatar.js                      # 头像处理与缓存服务 (裁剪, WebP/PNG 格式检测, 缓存头)
├── migration.js                   # 旧版本对局与无档案数据向现代多档案架构的安全迁移器
├── transfer.js                    # 档案数据跨设备导入导出打包与包完整性校验
├── public-history.js              # 档案公开对局历史归档与游标分页读取
├── private-history.js             # 档案私密历史事实流水（含查验、毒杀等真实记录）
├── history-displays.js            # 对局公开历史的多语言显示副本存储
├── private-displays.js            # 对局私密历史的多语言显示副本存储
├── live-displays.js               # 正在运行中的对局显示副本内存缓存
├── display-text.js                # 历史事件与字段在各语言下的安全文本转换工具
└── history-capabilities.js        # 历史记录访问权能与临时授权令牌管理
```

---

## 3. 核心模块单一职责说明

| 模块文件 | 单一职责说明 | 关键暴露方法/类 |
|---|---|---|
| `store.js` | 维护 `profiles/index.json` 与各档案目录，实现创建、更新、归档与使用痕迹标记 | `ProfileStore`, `avatarUrlOf` |
| `store-validation.js` | 档案字段规则校验、Unicode 码点长度计算与统一异常体系 | `cleanNickname`, `cleanBio`, `ValidationError` |
| `store-avatar.js` | 自定义头像双重读取校验、SHA-256 哈希比对与故障安全回滚 | `saveCustomAvatar`, `readCustomAvatar` |
| `store-trash.js` | 物理隔离软删除、安全搬移、墓碑生成与系统启动未决对账 | `trashProfile`, `restoreProfileFromTrash` |
| `avatar.js` | 验证用户上传头像的字节尺寸、MIME 类型（PNG/JPEG/WebP）与安全写盘 | `AVATAR_MIME`, `MAX_AVATAR_BYTES` |
| `migration.js` | 扫描历史存档，自动将遗留对局打标归入默认档案，确保平滑升级 | `ProfileMigration`, `readLegacyExperienceOwner` |
| `transfer.js` | 生成与解析符合安全格式规范的 `.json` 档案导出包，包含对局与笔记校验 | `validateImportPackage`, `previewImport` |
| `public-history.js` | 提取对局内全员可见的公开历史事件流，支持按事件游标轻量分页 | `PublicHistory` |
| `private-history.js` | 提取当前玩家的夜晚专属事实（如真预查验结果、狼刀记录），严格受令牌约束 | `PrivateHistory` |
| `history-capabilities.js`| 签发与注销用于查看私密历史的短期临时 Capability 令牌 | `HistoryCapabilities` |
