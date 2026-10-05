/** Bounded JSON round trips for both clients. No retries, credentials, or UI side effects. */
'use strict';
(function (root) {
  const BUDGET = Object.freeze({ read: 15000, write: 30000, transfer: 60000, test: 45000, probe: 180000 });
  function budgetFor(method, url) {
    let pathname;
    try { pathname = new URL(url, 'http://local.invalid').pathname; } catch (_) { pathname = ''; }
    if (method === 'POST' && pathname === '/api/config/test') return BUDGET.test;
    if (method === 'POST' && pathname === '/api/config/probe') return BUDGET.probe;
    if (/^\/api\/profiles\/(?:import(?:\/preview)?|[^/]+\/export)$/.test(pathname)) return BUDGET.transfer;
    return ['GET', 'HEAD'].includes(method) ? BUDGET.read : BUDGET.write;
  }
  function create(deps = {}) {
    const fetchRequest = deps.fetch || ((url, init) => root.fetch(url, init));
    const setTimer = deps.setTimeout || ((fn, ms) => root.setTimeout(fn, ms));
    const clearTimer = deps.clearTimeout || (id => root.clearTimeout(id));
    const Controller = deps.AbortController || root.AbortController;
    function request(method, url, body, options = {}) {
      method = String(method).toUpperCase();
      const timeoutMs = options.timeoutMs === undefined ? budgetFor(method, url) : options.timeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300000) throw new RangeError('Invalid request deadline');
      // Serialize before issuing a request. Local serialization errors are not network-unknown results.
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const controller = new Controller(); const external = options.signal;
      const mayApply = !['GET', 'HEAD'].includes(method);
      return new Promise((resolve, reject) => {
        let settled = false; let timer = null; let dispatched = false;
        const error = (code, name = 'RequestError') => Object.assign(new Error(code), {
          name, errorCode: code, status: 0, requestMayHaveApplied: mayApply && dispatched,
          params: { limit: Math.ceil(timeoutMs / 1000) },
        });
        function finish(value, problem) {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimer(timer);
          external?.removeEventListener('abort', cancel);
          if (problem) reject(problem); else resolve(value);
        }
        function cancel() {
          finish(null, error('FRONTEND_REQUEST_CANCELLED', 'AbortError'));
          controller.abort();
        }
        if (external?.aborted) { cancel(); return; }
        external?.addEventListener('abort', cancel, { once: true });
        timer = setTimer(() => {
          finish(null, error(mayApply ? 'FRONTEND_WRITE_TIMEOUT' : 'FRONTEND_READ_TIMEOUT', 'TimeoutError'));
          controller.abort();
        }, timeoutMs);
        // The outer promise bounds fetch AND body decoding, even if either ignores AbortSignal.
        Promise.resolve().then(async () => {
          if (settled) return;
          dispatched = true;
          const response = await fetchRequest(url, { method, signal: controller.signal,
            headers: encoded === undefined ? undefined : { 'Content-Type': 'application/json' }, body: encoded });
          let data;
          try { data = response.status === 204 ? {} : await response.json(); }
          catch (_) {
            if (response.ok) throw error('FRONTEND_RESPONSE_INVALID');
            data = { errorCode: 'FRONTEND_RESPONSE_INVALID' };
          }
          if (!data || typeof data !== 'object') {
            if (response.ok) throw error('FRONTEND_RESPONSE_INVALID');
            data = { errorCode: 'FRONTEND_RESPONSE_INVALID' };
          }
          finish({ response, data });
        }).catch(problem => finish(null, problem?.errorCode ? problem : error('FRONTEND_NETWORK_UNKNOWN')));
      });
    }
    return Object.freeze({ request });
  }
  const api = Object.freeze({ create, budgetFor, BUDGET, request: (...args) => defaultClient.request(...args) });
  const defaultClient = create();
  root.WWHttpRequest = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
