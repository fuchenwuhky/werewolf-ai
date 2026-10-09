/**
 * @file rate-limiter.js - 轻量滑动窗口限流器
 * @description 基于客户端远程 IP 与桶名的滑动窗口计数，用于限制创建、测试、探测与翻译接口的高频调用。
 */
'use strict';

const { isLoopbackAddress } = require('../../platform/security/auth');

/**
 * 校验指定请求在目标桶内是否允许放行（滑动时间窗口算法）
 *
 * @param {Map<string, number[]>} rateBuckets 维护在 API 实例上的桶状态 Map
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {string} bucket 桶标识符（如 'create', 'cfgtest', 'probe'）
 * @param {number} max 窗口期内允许的最大请求次数
 * @param {number} [windowMs=60000] 窗口时间跨度（毫秒，默认 60 秒）
 * @param {object} [options] 额外选项
 * @param {boolean} [options.includeLoopback=false] 是否连同本机回环地址一并限流
 * @returns {boolean} true 表示允许放行，false 表示已超限拦截
 */
function checkRateAllow(rateBuckets, req, bucket, max, windowMs = 60 * 1000, { includeLoopback = false } = {}) {
  const ra = req.socket && req.socket.remoteAddress;
  if ((!ra || isLoopbackAddress(ra)) && !includeLoopback) return true;
  const key = bucket + ':' + ra;
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) {
    rateBuckets.set(key, arr);
    return false;
  }
  arr.push(now);
  rateBuckets.set(key, arr);
  return true;
}

module.exports = {
  checkRateAllow,
  isRateAllowed: checkRateAllow,
};
