/**
 * @file HTTP 错误封包：把业务响应统一补上**稳定的 errorCode**。
 *
 * 为什么需要：错误文案是给人看的中文/英文，会随语言与措辞变化；前端与测试需要的是**与文案无关的稳定标识**，
 * 因此错误体里必须带 `errorCode`。同时保留历史遗留的数字 `code` 语义（既有消费方依赖它）。
 */
'use strict';

// Error identity is independent of localized text. Preserve legacy numeric `code` consumers.
const STATUS_CODES = Object.freeze({
  400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND',
  409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED', 500: 'INTERNAL_ERROR', 502: 'UPSTREAM_ERROR', 503: 'UNAVAILABLE', 504: 'TIMEOUT',
});

/**
 * 给错误响应补 `errorCode` 与 `params`；非错误响应原样返回。
 *
 * 判定为"错误响应"的条件：状态码 ≥ 400 且 `data.error` 是非空字符串。
 * 其余情况（成功响应、非标准错误体）一律不改动——不猜测、不补默认字段。
 *
 * `errorCode` 的取值优先级：显式 `errorCode` → 字符串型 `code` → 状态码映射 → `REQUEST_FAILED`。
 *
 * @param {number} status HTTP 状态码
 * @param {*} data 响应体
 * @returns {*} 补好 errorCode／params 的响应体（或原样返回）
 */
function errorEnvelope(status, data) {
  if (status < 400 || !data || typeof data.error !== 'string') return data;
  const errorCode = data.errorCode || (typeof data.code === 'string' ? data.code : STATUS_CODES[status] || 'REQUEST_FAILED');
  return { ...data, errorCode, params: data.params || {} };
}

module.exports = { errorEnvelope };
