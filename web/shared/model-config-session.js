/** Device connection form lifecycle. No automatic test/probe and no credentials in UI snapshots. */
(function (root) {
  'use strict';
  let operation = null;
  const error = code => Object.assign(new Error(code), { errorCode: code });
  function validConfig(value) {
    return value && typeof value.baseUrl === 'string' && typeof value.model === 'string' && typeof value.hasKey === 'boolean';
  }
  function validate(payload) {
    let url;
    try { url = new URL(payload.baseUrl); } catch (_) { throw error('CONFIG_ENDPOINT_INVALID'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw error('CONFIG_ENDPOINT_INVALID');
    if (!payload.model || !payload.model.trim()) throw error('CONFIG_MODEL_REQUIRED');
    for (const [key, min, max] of [['maxTokens', 128, 131072], ['temperature', 0, 2], ['contextBudget', 3000, 131072]]) {
      if (!Number.isFinite(payload[key]) || payload[key] < min || payload[key] > max || (key !== 'temperature' && !Number.isInteger(payload[key]))) throw error('CONFIG_NUMBERS_INVALID');
    }
    return payload;
  }
  function create({ request, onChange = () => {}, onSaved = () => {} }) {
    let alive = true, config = null, status = 'loading', busy = false, result = null, failure = null, diagnostic = null;
    const snapshot = () => ({ status, busy, cancellable: !!diagnostic && !diagnostic.signal.aborted, config, result, error: failure });
    const emit = () => { if (alive) onChange(snapshot()); };
    const change = (next, problem = null) => { status = next; failure = problem; emit(); };
    async function load() {
      if (!alive || busy) return false;
      busy = true; change('loading');
      try {
        // A previous, closed form may still be writing. Read only after that operation settles.
        if (operation) await operation;
        const next = await request('GET', '/api/config');
        if (!validConfig(next)) throw error('CONFIG_READ_INVALID');
        config = next; result = null; status = 'ready';
        return true;
      } catch (e) { config = null; status = 'loadError'; failure = e; return false; }
      finally { busy = false; emit(); }
    }
    async function run(kind, raw) {
      if (!alive || busy || operation || !config || ['saveUnknown', 'readbackError'].includes(status)) return false;
      let payload;
      try { payload = validate({ ...raw, ...(raw.apiKeys ? { apiKeys: [...raw.apiKeys] } : {}) }); }
      catch (e) { change('invalid', e); return false; }
      busy = true; result = null; change('saving');
      let acknowledged = false;
      const task = (async () => {
        try {
          const saved = await request('PUT', '/api/config', payload);
          if (saved?.ok !== true) throw error('CONFIG_SAVE_UNKNOWN');
          acknowledged = true;
          // Clear only this form's secret inputs after the server has acknowledged saving.
          if (alive) onSaved(saved);
          const next = await request('GET', '/api/config');
          if (!validConfig(next)) throw error('CONFIG_READ_INVALID');
          config = next;
          if (kind === 'save' || kind === 'clear' || !alive) { result = saved; status = kind === 'clear' ? 'cleared' : 'saved'; return true; }
          diagnostic = new AbortController();
          change(kind === 'test' ? 'testing' : 'probing');
          const answer = await request('POST', kind === 'test' ? '/api/config/test' : '/api/config/probe', kind === 'probe' ? { max: 4 } : undefined, { signal: diagnostic.signal });
          if (diagnostic.signal.aborted) throw error('FRONTEND_REQUEST_CANCELLED');
          if (kind === 'test' && answer?.connectionStatus) config = { ...config, connectionStatus: answer.connectionStatus };
          if (answer?.ok !== true) throw Object.assign(error(answer?.errorCode || 'REQUEST_FAILED'), { response: answer });
          if (kind === 'probe' && answer.pool) config = { ...config, pool: answer.pool };
          result = answer; status = kind === 'test' ? 'tested' : 'probed';
          return true;
        } catch (e) {
          if (kind === 'test' && diagnostic) config = { ...config,
            connectionStatus: e.response?.connectionStatus || { ...config.connectionStatus, status: 'unverified', checkedAt: null, latencyMs: null } };
          failure = e;
          status = diagnostic?.signal.aborted ? 'cancelled' : !acknowledged && (!e.status || e.errorCode === 'CONFIG_SAVE_UNKNOWN') ? 'saveUnknown'
            : acknowledged && status === 'saving' ? 'readbackError' : 'error';
          return false;
        } finally { diagnostic = null; busy = false; emit(); }
      })();
      operation = task;
      try { return await task; } finally { if (operation === task) operation = null; }
    }
    return { load, save: raw => run('save', raw), test: raw => run('test', raw), probe: raw => run('probe', raw),
      clearExtraKeys: raw => run('clear', { ...raw, apiKeys: [] }),
      edit() { if (!busy && config && !['saveUnknown', 'readbackError'].includes(status)) { result = null; change('edited'); } },
      cancel() { if (!diagnostic || diagnostic.signal.aborted) return false; diagnostic.abort(); change('cancelling'); return true; },
      snapshot, close() { alive = false; diagnostic?.abort(); },
    };
  }
  const api = { create, validate };
  root.WWModelConfigSession = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
