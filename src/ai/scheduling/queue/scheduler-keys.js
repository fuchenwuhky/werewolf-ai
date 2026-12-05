/**
 * scheduler-keys.js — LLM 调度器 Key 泳道对象管理与 AIMD 自适应算法模块
 *
 * 负责管理 Key 泳道对象的状态结构、AIMD（加性增长/乘性回退）自适应扩缩容、
 * 坏 Key 隔离与空闲泳道检索。
 */
'use strict';

/** 坏 Key 摘除时长：配额/鉴权类失败通常几分钟内不会自愈 */
const SLOT_COOLDOWN_MS = 300000;
/** 连续成功多少次、且泳道跑满，才允许 +1 条泳道 */
const RAMP_AFTER_OK = 3;
/** 两次加档之间至少隔这么久（防过冲） */
const RAMP_MIN_GAP_MS = 5000;
/** 被限流后多久内不再加档 */
const RATE_LIMIT_COOLDOWN_MS = 30000;
/** 探到过上限的那一档，多久内不再重试（避免周期性撞 429） */
const BAD_LIMIT_TTL_MS = 600000;
/** 每把 Key 默认的泳道上限（用户可用 config.maxChannelsPerKey 覆盖） */
const DEFAULT_MAX_PER_KEY = 4;

/**
 * 创建单把 Key 的泳道追踪对象
 * @param {number} index - Key 序号
 * @param {number} limit - 初始并发泳道限制
 * @param {number} maxPerKey - 最大允许泳道上限
 * @returns {object} Key 泳道状态对象
 */
function createKeySlot(index, limit, maxPerKey) {
  return {
    index,
    limit: Math.max(1, Math.floor(limit) || 1),
    max: maxPerKey,
    inFlight: 0,
    running: [],
    disabledUntil: 0,
    lastError: null,
    okStreak: 0,
    lastRampAt: 0,
    rampBlockedUntil: 0,
    badLimit: 0,
    badUntil: 0,
    hadBacklog: false,
    rateLimited: 0,
    ok: 0,
    ramps: 0,
  };
}

/**
 * 调整 Key 池大小（保留已有 Key 的自适应状态）
 * @param {Array<object>} oldKeys - 原有 Key 状态列表
 * @param {number} n - 目标 Key 数量
 * @param {number} perKeyLimit - 新增 Key 的初始限制
 * @param {number} maxPerKey - 最大允许泳道上限
 * @returns {Array<object>} 调整后的 Key 列表
 */
function resizeKeyPool(oldKeys, n, perKeyLimit, maxPerKey) {
  const keys = [];
  for (let i = 0; i < n; i++) {
    if (oldKeys[i]) {
      oldKeys[i].max = maxPerKey;
      keys.push(oldKeys[i]);
    } else {
      keys.push(createKeySlot(i, perKeyLimit, maxPerKey));
    }
  }
  return keys;
}

/**
 * 主动指定某把 Key 的泳道数
 * @param {object} k - Key 状态对象
 * @param {number} limit - 目标并发限制
 * @param {string} source - 来源标签
 * @param {object|null} logger - 日志输出器
 * @returns {number|null} 设定后的并发限制
 */
function applyKeyLimit(k, limit, source = 'manual', logger = null) {
  if (!k) return null;
  k.limit = Math.max(1, Math.min(Math.floor(Number(limit)) || 1, k.max));
  k.okStreak = 0;
  k.lastRampAt = Date.now();
  if (logger) logger.info('llm', `Key ${k.index} 并发上限设为 ${k.limit}（${source}）`);
  return k.limit;
}

/**
 * 处理 Key 触发限流时的乘性回退
 * @param {object} k - Key 状态对象
 * @param {object} globalStats - 全局统计对象
 * @param {object|null} logger - 日志输出器
 */
function applyRateLimited(k, globalStats, logger = null) {
  if (!k) return;
  const from = k.limit;
  k.rateLimited++;
  if (globalStats) globalStats.rateLimited++;
  k.badLimit = from;
  k.badUntil = Date.now() + BAD_LIMIT_TTL_MS;
  k.limit = Math.max(1, Math.floor(from / 2));
  k.rampBlockedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
  k.okStreak = 0;
  if (logger) {
    logger.warn('llm', `Key ${k.index} 触发限流 → 并发上限 ${from} → ${k.limit}（${Math.round(RATE_LIMIT_COOLDOWN_MS / 1000)}s 内不再加档；${Math.round(BAD_LIMIT_TTL_MS / 60000)} 分钟内不再试 ${k.badLimit} 这一档）`);
  }
}

/**
 * 是否满足加档条件：有排队、连续成功够久、冷却已过且未撞坏档
 * @param {object} k - Key 状态
 * @param {number} now - 当前时间戳
 * @returns {boolean}
 */
function canRamp(k, now) {
  if (!k.hadBacklog) return false;
  if (k.okStreak < RAMP_AFTER_OK) return false;
  if (now < k.rampBlockedUntil || now - k.lastRampAt < RAMP_MIN_GAP_MS) return false;
  if (k.limit + 1 === k.badLimit && now < k.badUntil) return false;
  return true;
}

/**
 * 处理任务成功时的加性增长判定
 * @param {object} k - Key 状态对象
 * @param {object} globalStats - 全局统计对象
 * @param {boolean} adaptive - 是否开启自适应
 * @param {object|null} logger - 日志输出器
 * @returns {boolean} 是否发生加档
 */
function applySuccess(k, globalStats, adaptive, logger = null) {
  if (!k) return false;
  k.ok++;
  k.okStreak++;
  if (!adaptive || k.limit >= k.max) return false;
  const now = Date.now();
  if (!canRamp(k, now)) return false;
  k.limit++;
  k.ramps++;
  if (globalStats) globalStats.ramps++;
  k.okStreak = 0;
  k.hadBacklog = false;
  k.lastRampAt = now;
  if (logger) logger.info('llm', `Key ${k.index} 连续 ${RAMP_AFTER_OK} 次"有人排队仍成功" → 并发上限加到 ${k.limit}`);
  return true;
}

/**
 * 临时停用异常 Key
 * @param {object} k - Key 状态对象
 * @param {string} reason - 停用原因
 * @param {object|null} logger - 日志输出器
 */
function disableKeySlot(k, reason, logger = null) {
  if (!k) return;
  k.disabledUntil = Date.now() + SLOT_COOLDOWN_MS;
  k.lastError = reason || '致命错误';
  if (logger) logger.warn('llm', `Key ${k.index} 已被临时摘除（${k.lastError}），${Math.round(SLOT_COOLDOWN_MS / 1000)}s 后自动恢复`);
}

/**
 * 寻找具有可用泳道且未被隔离的 Key 序号
 * @param {Array<object>} keys - Key 列表
 * @param {number} now - 当前时间戳
 * @returns {number} 选中的 Key 序号（若均被摘除则降级返回第一个有泳道的）
 */
function findFreeSlot(keys, now) {
  let anyFree = -1;
  for (const k of keys) {
    if (k.inFlight >= k.limit) continue;
    if (anyFree < 0) anyFree = k.index;
    if (k.disabledUntil <= now) return k.index;
  }
  return anyFree;
}

/** 应用每把 Key 的初始并发上限；非法或空值忽略 */
function applyPerKeyLimit(s, perKey) {
  if (perKey == null || !(Number(perKey) > 0)) return;
  const want = Math.max(1, Math.floor(Number(perKey)) || 1);
  for (const k of s._keys) k.limit = Math.max(k.limit, Math.min(want, k.max));
}

/** 池容量变化时写一条日志；无变化或无 logger 时不动 */
function logPoolChange(s, before) {
  if (s.channels === before || !s.logger) return;
  s.logger.info('llm', `LLM 调度器：${s._keys.length} 把 Key，当前并发容量 ${before} → ${s.channels}（每把上限 ${s.maxPerKey}${s.adaptive ? '，自适应开' : '，自适应关'}）`);
}

/** 解析目标 Key 数量；未指定时沿用当前数量 */
function resolveKeyCount(s, keys) {
  return keys != null ? Math.max(1, Math.floor(Number(keys)) || 1) : s._keys.length;
}

/** 应用每把 Key 的全局并发上限，并同步到现有 Key */
function applyMaxPerKey(s, maxPerKey) {
  if (maxPerKey != null) s.maxPerKey = Math.max(1, Math.floor(Number(maxPerKey)) || DEFAULT_MAX_PER_KEY);
  s.maxPerKey = Math.max(1, s.maxPerKey);
  for (const k of s._keys) k.max = s.maxPerKey;
}

/** 应用自适应开关；null 表示不改 */
function applyAdaptive(s, adaptive) {
  if (adaptive != null) s.adaptive = adaptive !== false;
}

/**
 * 调整调度器 Key 池配置与并发上限
 * @param {object} s - 调度器实例
 * @param {object} opts - 池配置参数
 * @returns {number} 最终 Key 数量
 */
function updateSchedulerPool(s, { keys = null, perKey = null, maxPerKey = null, adaptive = null } = {}) {
  const before = s.channels;
  const n = resolveKeyCount(s, keys);
  applyMaxPerKey(s, maxPerKey);
  applyAdaptive(s, adaptive);
  s._resize(n, 1);
  applyPerKeyLimit(s, perKey);
  logPoolChange(s, before);
  s._pump();
  return s._keys.length;
}

module.exports = {
  SLOT_COOLDOWN_MS,
  RAMP_AFTER_OK,
  RAMP_MIN_GAP_MS,
  RATE_LIMIT_COOLDOWN_MS,
  BAD_LIMIT_TTL_MS,
  DEFAULT_MAX_PER_KEY,
  createKeySlot,
  resizeKeyPool,
  updateSchedulerPool,
  applyKeyLimit,
  applyRateLimited,
  applySuccess,
  disableKeySlot,
  findFreeSlot,
};
