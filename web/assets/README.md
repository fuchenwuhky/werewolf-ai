# Static Asset System (`web/assets`)

## 1. 概述 (Overview)
`web/assets` 目录集中存放 Werewolf AI 客户端的静态媒体与视觉资产，包括界面音效、头像素材、品牌标志、实体风格角色卡框、Nocturne 哥特质感贴图以及全套角色图鉴插画。所有资产均经过无损压缩与标准化命名，适配桌面端与移动端的高分辨率渲染。

---

## 2. 目录架构 (Directory Structure)

```
web/assets/
├── audio/               # 游戏音效包（阶段转换、落刀、投票结算、提示音等）
├── avatars/             # 玩家与 AI 预设头像素材库
├── brand/               # 品牌视觉标识（Logo、Banner、暗色与亮色版图腾）
├── card-frames/         # 实体卡牌边框资源（包含 v3 纯 CSS / 矢量高精纹理边框）
├── nocturne/            # Nocturne 暗黑哥特视觉材质（羊皮纸背景、暗金边框、阴影纹理）
├── roles/               # 标准化角色立绘与头像图鉴（预言家、女巫、猎人、守卫、白痴、骑士、狼人等）
├── apple-touch-icon.png # iOS 主屏幕高清图标
├── icon-192.png         # PWA 标准 192x192 图标
├── icon-512.png         # PWA 标准 512x512 图标
├── icon-maskable-512.png# Android 自适应遮罩图标
├── icon.svg             # 矢量品牌主图标
└── README.md            # 本节点说明文档
```

---

## 3. 核心资产规范 (Asset Conventions)

### 3.1 角色图鉴规范 (`roles/`)
- **角色标识一致性**：图片文件名严格与 `src/engine/roles.js` 中的英文 `roleId` 映射（例如 `seer.png`、`witch.png`、`hunter.png`、`guard.png`、`wolfking.png`、`hiddenwolf.png` 等）。
- **透明通道与分辨率**：所有立绘使用 32-bit PNG 格式，带 Alpha 透明通道，确保在深色羊皮纸卡面与各种背景色调下自然融合。

### 3.2 声音与提示音包 (`audio/`)
- **低延迟轻量化**：采用标准压缩音频（MP3 / WebM），保证在移动端弱网环境下秒级加载与低内存占用。
- **阶段触发对应**：由 `web/shared/audio-player.js` 根据服务端下发的阶段切换事件（`phase`、`night_step`）精准同步播放。

### 3.3 品牌与卡面体系 (`brand/`, `card-frames/`, `nocturne/`)
- **Nocturne 哥特基调**：提供暗金描边、裂纹羊皮纸、神秘蜡印等材质，强化沉浸式悬疑博弈氛围。
- **PWA 与离线支持**：全套应用图标涵盖 Standard 和 Maskable 规格，支持安装到桌面或移动设备主屏幕。
