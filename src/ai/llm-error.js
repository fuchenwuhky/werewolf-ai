/**
 * llm-error.js — LLM 服务商错误分类、业务码解析与退避计算
 *
 * 负责区分瞬时限流退避重试与致命配额/套餐耗尽，
 * 解析 Retry-After 头部、死连接判定与平方抖动退避时延计算。
 */
'use strict';

// 瞬时限流 → 退避重试（1302 已达速率限制 / 1305 模型访问量过大）
const TRANSIENT_BIZ_CODES = new Set(['1302', '1305']);

// 配额耗尽 → 重试无意义，必须暂停对局等待重置（1308 用量上限 / 1310 周月上限 / 1316~1321 各档上限 / 1113 欠费）
const QUOTA_BIZ_CODES = new Set(['1113', '1308', '1310', '1316', '1317', '1318', '1319', '1320', '1321']);

// 套餐与合规 → 需人工处理（1309 套餐到期 / 1311 未开放该模型 / 1313 使用模式不符合公平使用策略 / 1315 Key 类型不符）
const POLICY_BIZ_CODES = new Set(['1309', '1311', '1313', '1315']);

// 死连接错误码：服务端/防火墙掐断空闲连接，重试几乎必成
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ERR_SOCKET_CLOSED']);

let connErrorCount = 0;
let connErrorWarned = false;

/**
 * 从响应文本中解析业务错误码与错误信息（兼容嵌套及扁平格式）
 * @param {string} text - 响应文本
 * @returns {{code: string, message: string}}
 */
function parseBusinessError(text) {
  try {
    const j = JSON.parse(text);
    const e = j && j.error;
    if (e && typeof e === 'object' && (e.code != null || e.type != null || e.message != null)) {
      return { code: String(e.code != null ? e.code : (e.type || '')), message: String(e.message || '') };
    }
    if (j && j.code != null) return { code: String(j.code), message: String(j.message || '') };
  } catch (_) { /* 非 JSON 响应体（如网关 HTML 错误页） */ }
  return { code: '', message: '' };
}

/**
 * 从错误信息中提取配额重置时间
 * @param {string} message - 错误信息文本
 * @returns {string|null}
 */
function parseFlushTime(message) {
  const m = String(message || '').match(/将在\s*([^，。；]+?)\s*重置/);
  return m ? m[1].trim() : null;
}

/**
 * 解析 HTTP 响应头中的 Retry-After（支持秒数或 HTTP 日期）
 * @param {Headers|object} headers - 响应头对象
 * @returns {number|null} 等待毫秒数
 */
function parseRetryAfter(headers) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : null;
}

/**
 * 取 fetch 失败的最底层 errno
 * @param {Error} err - 错误对象
 * @returns {string} 底层错误码
 */
function errnoOf(err) {
  let e = err;
  for (let i = 0; i < 4 && e; i++) {
    if (e.code) return String(e.code);
    e = e.cause;
  }
  return '';
}

/**
 * 判断本次失败是否属于复用连接已失效
 * @param {Error} err - 错误对象
 * @returns {boolean}
 */
function isStaleSocketError(err) {
  return STALE_SOCKET_CODES.has(errnoOf(err));
}

/**
 * 计算指数退避与抖动时延
 * @param {object} opts
 * @param {number} opts.attempt - 尝试轮次
 * @param {number|null} [opts.retryAfterMs] - 服务商给出的等待时间
 * @param {boolean} [opts.noBackoff] - 是否免等待
 * @param {Function} [opts.rand] - 随机数生成器
 * @returns {number} 等待毫秒数
 */
function backoffMs({ attempt, retryAfterMs = null, noBackoff = false, rand = Math.random }) {
  if (noBackoff) return 0;
  if (retryAfterMs != null) return Math.min(retryAfterMs, 120000);
  const base = 800 * attempt * attempt;
  return Math.round(base * (0.7 + rand() * 0.6));
}

/**
 * 将 HTTP 状态码与响应体分类为重试或致命处置
 * @param {number} status - HTTP 状态码
 * @param {string} text - 响应文本
 * @param {Headers|object} headers - 响应头
 * @returns {{retryable: boolean, fatal: boolean, kind?: string, code: string, message: string, nextFlushTime?: string|null, retryAfterMs?: number|null, rateLimited?: boolean}}
 */
function classifyFailure(status, text, headers) {
  const biz = parseBusinessError(text);
  const code = biz.code;
  if (QUOTA_BIZ_CODES.has(code)) {
    return {
      retryable: false, fatal: true, kind: 'quota', code,
      message: biz.message || `账户配额已用尽（业务码 ${code}）`,
      nextFlushTime: parseFlushTime(biz.message),
    };
  }
  if (POLICY_BIZ_CODES.has(code)) {
    return {
      retryable: false, fatal: true, kind: 'policy', code,
      message: biz.message || `套餐/权限受限（业务码 ${code}）`,
      nextFlushTime: null,
    };
  }
  if (TRANSIENT_BIZ_CODES.has(code)) {
    return {
      retryable: true, fatal: false, code, rateLimited: true,
      message: biz.message || `触发速率限制（业务码 ${code}）`,
      retryAfterMs: parseRetryAfter(headers),
    };
  }
  if (status === 401 || status === 403) {
    return {
      retryable: false, fatal: true, kind: 'policy', code,
      message: biz.message || `鉴权/权限失败（HTTP ${status}），请检查 API Key 与模型权限`,
      nextFlushTime: null,
    };
  }
  return {
    retryable: status === 429 || status >= 500, fatal: false, code,
    rateLimited: status === 429,
    message: biz.message || `HTTP ${status}`,
    retryAfterMs: parseRetryAfter(headers),
  };
}

/** 获取 keep-alive 相关的死连接错误统计 */
function connErrorStats() {
  return { count: connErrorCount, warned: connErrorWarned };
}

/** 重置死连接错误统计 */
function resetConnErrorStats() {
  connErrorCount = 0;
  connErrorWarned = false;
}

/** 记录一次死连接发生并返回是否应告警及底层 errno */
function recordConnError(err) {
  connErrorCount++;
  const shouldWarn = !connErrorWarned;
  if (shouldWarn) connErrorWarned = true;
  return { shouldWarn, errno: errnoOf(err) };
}

module.exports = {
  TRANSIENT_BIZ_CODES,
  QUOTA_BIZ_CODES,
  POLICY_BIZ_CODES,
  STALE_SOCKET_CODES,
  parseBusinessError,
  parseFlushTime,
  parseRetryAfter,
  errnoOf,
  isStaleSocketError,
  backoffMs,
  classifyFailure,
  connErrorStats,
  resetConnErrorStats,
  recordConnError,
};
