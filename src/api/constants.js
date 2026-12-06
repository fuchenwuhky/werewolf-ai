/**
 * @file constants.js - API 层全局共享常量与基础辅助函数
 * @description 存放 SSE 推送间隔、替身对局令牌、分页默认值、基础路径与角色素材映射等不可变配置。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROLES } = require('../engine/rules/roles');
const { scheduler: defaultScheduler } = require('../ai/scheduling/scheduler');

/** SSE 推送轮询周期（毫秒）：500ms 兼顾感知延迟与 CPU 消耗 */
const STREAM_TICK_MS = 500;

/** SSE 心跳周期倍率：32 个 tick（约 16 秒）发送一次 keep-alive 注释帧 */
const STREAM_PING_TICKS = 32;

/**
 * 替身对局的令牌哨兵（NEW-16）
 * Symbol 保证与任何请求中携带的字符串都不相等，防止存在性探针探测
 */
const GHOST_TOKEN = Symbol('no-such-game');

/** 自定义头像的 HTTP Cache-Control 策略：按内容哈希生成 URL，长久私有缓存 */
const AVATAR_CACHE_CONTROL = 'private, max-age=31536000, immutable';

/** 对局列表分页参数：默认每页 30 条，上限 100 条 */
const GAMES_PAGE_DEFAULT = 30;
const GAMES_PAGE_MAX = 100;

/** 历史记录分页参数：默认每批 100 条，上限 200 条 */
const HISTORY_PAGE_DEFAULT = 100;
const HISTORY_PAGE_MAX = 200;

/** 应用数据主目录 */
const APP_DATA_DIR = process.env.WW_DATA_DIR || process.env.DATADIR;

/**
 * 存档存储目录。
 *
 * 上溯层数必须与**本文件当前位置**一致：本文件在 `src/api/` 下，到仓库根是 2 层。
 * 它曾是 `src/api/common/constants.js`（3 层），STEP-011 搬到 `src/api/` 时这一处
 * `__dirname` 路径没有跟着改，于是默认存档目录指到了仓库的**父目录**，
 * 而这里的失败会被上层"目录不存在就跳过"吞掉 —— 只有跑到真实功能（e2e 的 roleArt）才暴露。
 * 搬家后请用"解析后目标必须存在"的扫描复核（见 B6 STEP-019 证据 §回归）。
 */
const SAVE_DIR = APP_DATA_DIR
  ? path.join(APP_DATA_DIR, 'saves')
  : path.join(__dirname, '..', '..', 'saves');

/** 角色卡片原画素材目录（上溯层数同上：本文件在 `src/api/` 下，2 层到仓库根） */
const ROLE_ASSETS_DIR = path.join(__dirname, '..', '..', 'web', 'assets', 'roles');

/**
 * 扫描已存在的角色卡图片（.png/.webp/.svg），png 优先级最高
 *
 * 约定：只收 `角色ID.png|webp|svg` 且角色 ID 必须在规则书的 ROLES 目录里；
 * 同一角色存在多种格式时按 rank 取优先级最高的一个（png > webp > svg）。
 * 素材目录不存在（例如尚未生成）时静默返回空字典，调用方以"无原画"降级。
 *
 * @returns {Record<string, string>} 角色ID到文件扩展名的映射字典
 */
function roleArtMap() {
  const rank = { '.png': 3, '.webp': 2, '.svg': 1 };
  const map = {};
  try {
    for (const f of fs.readdirSync(ROLE_ASSETS_DIR)) {
      const m = f.match(/^([a-z_]+)\.(png|webp|svg)$/i);
      // 先过滤掉不合规文件名与未知角色，避免继续下探造成多一层嵌套（等价于原先的 if 包裹）
      if (!m || !ROLES[m[1]]) continue;
      const ext = '.' + m[2].toLowerCase();
      // 同角色多格式时保留优先级更高的扩展名；map 里已有的更低优先级不会被覆盖
      if (!map[m[1]] || rank[ext] > rank[map[m[1]]]) map[m[1]] = ext;
    }
  } catch (_) { /* 目录不存在时静默跳过 */ }
  return map;
}

/**
 * 生成 16 字节的安全随机 Hex 令牌
 * @returns {string} 32 字符长度的 Hex 字符串
 */
function tokenId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * 计算 API 配置的 BaseUrl 与 Key 的强哈希绑定指纹（P0-1 防篡改）
 * @param {{ baseUrl?: string, apiKey?: string, apiKeys?: string[] }} cfg API 配置对象
 * @returns {string} SHA-256 哈希值
 */
function keyBindingOf(cfg) {
  return crypto.createHash('sha256').update(
    [`${cfg.baseUrl || ''}`, String(cfg.apiKey || ''), (cfg.apiKeys || []).join('|')].join('§')
  ).digest('hex');
}

/**
 * 调度器的 Key 池快照（"实际可用并发数"的唯一可信来源，见 /api/config 的 pool 字段）
 *
 * 约定：本函数是只读投影，不修改调度器状态；返回结构里 `keys`/`slots` 是逐项复制出来的
 * 纯数据，调用方（HTTP 响应序列化）拿到后再改动不会反向影响调度器内部状态。
 *
 * @returns {object} 包含各通道与 slot 槽位状态的快照对象
 */
function poolSnapshot() {
  const s = defaultScheduler.snapshot();
  return {
    channels: s.channels,
    keys: s.keys,
    maxPerKey: s.maxPerKey,
    adaptive: s.adaptive,
    rateLimited: s.rateLimited,
    ramps: s.ramps,
    // 逐槽位映射：只透出对外承诺的字段，保持 /api/config 的 pool.slots 形状稳定
    slots: s.slots.map((x) => ({
      slot: x.slot,
      limit: x.limit,
      inFlight: x.inFlight,
      disabled: x.disabled,
      rateLimited: x.rateLimited,
    })),
  };
}

module.exports = {
  STREAM_TICK_MS,
  STREAM_PING_TICKS,
  GHOST_TOKEN,
  AVATAR_CACHE_CONTROL,
  GAMES_PAGE_DEFAULT,
  GAMES_PAGE_MAX,
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  APP_DATA_DIR,
  SAVE_DIR,
  ROLE_ASSETS_DIR,
  roleArtMap,
  tokenId,
  keyBindingOf,
  poolSnapshot,
};
