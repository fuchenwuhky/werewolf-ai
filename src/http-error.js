'use strict';

// Error identity is independent of localized text. Preserve legacy numeric `code` consumers.
const STATUS_CODES = Object.freeze({
  400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND',
  409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED', 500: 'INTERNAL_ERROR', 502: 'UPSTREAM_ERROR', 503: 'UNAVAILABLE', 504: 'TIMEOUT',
});

function errorEnvelope(status, data) {
  if (status < 400 || !data || typeof data.error !== 'string') return data;
  const errorCode = data.errorCode || (typeof data.code === 'string' ? data.code : STATUS_CODES[status] || 'REQUEST_FAILED');
  return { ...data, errorCode, params: data.params || {} };
}

module.exports = { errorEnvelope };
