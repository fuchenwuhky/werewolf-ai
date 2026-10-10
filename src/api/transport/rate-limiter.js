/**
 * @file rate-limiter.js - 轻量滑动窗口限流器
 * @description 基于客户端远程 IP 与桶名的滑动窗口计数，用于限制创建、测试、探测与翻译接口的高频调用。
 */
'use strict';

const { isLoopbackAddress } = require('../../platform/security/auth');

/**
 * 校验指定请求在目标桶内是否允许放行（滑动时间窗口算法）
 *
 * 语义与约定：
 *   · 桶键是 `桶名:远端地址`，即同一 IP 在不同桶之间互不影响；
 *   · 窗口是**滑动**的：每次调用先丢弃时间戳早于 `now - windowMs` 的历史记录，
 *     因此计数不会在窗口末尾整体清零，而是随最早一次请求滚出窗口而逐个释放；
 *   · 本机回环地址默认**不受限**（本地开发便利），只有显式传 `includeLoopback: true`
 *     才把回环请求一并计入——翻译类接口就是这样防止本机前端自己把自己打满的；
 *   · 放行时把本次时间戳追加进桶；超限时**只回写过滤后的数组**（不追加），
 *     于是被拦的请求不会延长窗口，连续被拦不会把窗口无限推后；
 *   · 无论放行还是拦截，桶状态都会落回 Map，调用方无需自行清理。
 *
 * 参数契约（位置参数，跨文件按位置调用，**签名位置不可变**）：
 * 第 5 个实参 `windowMs`、第 6 个实参 `options` 改用 `arguments` 读取，与
 * `function f(rateBuckets, req, bucket, max, windowMs = 60000, { includeLoopback = false } = {})`
 * 完全等价：两者都在第 5 个实参为 `undefined` 时取默认窗口 60 秒，第 6 个实参为 `undefined`
 * 时按空对象解构（`includeLoopback` 默认 false），传 `null` 时同样抛 TypeError。
 * 本函数 `length` 仍为 4（原签名在第 5 个参数处已有默认值，length 也是 4）。
 *
 * @param {Map<string, number[]>} rateBuckets 维护在 API 实例上的桶状态 Map
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {string} bucket 桶标识符（如 'create', 'cfgtest', 'probe'）
 * @param {number} max 窗口期内允许的最大请求次数
 * @returns {boolean} true 表示允许放行，false 表示已超限拦截
 */
function checkRateAllow(rateBuckets, req, bucket, max) {
  const windowMs = arguments[4] === undefined ? 60 * 1000 : arguments[4];
  const { includeLoopback = false } = arguments[5] === undefined ? {} : arguments[5];
  const ra = req.socket && req.socket.remoteAddress;
  if ((!ra || isLoopbackAddress(ra)) && !includeLoopback) return true;
  const key = bucket + ':' + ra;
  const now = Date.now();
  // 滑动窗口过滤：只留下仍在窗口期内的历史时间戳（回调按"是否过期"判定，不改动原数组）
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
