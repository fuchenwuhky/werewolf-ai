/** Bounded offline playback. No TTS, API credentials, private text or gameplay waits. */
'use strict';
(function (root) {
  const Catalog = root.WWAudioCatalog || (typeof module !== 'undefined' && module.exports ? module.require('./audio-catalog') : null);
  const Locale = root.WWLocaleState || (typeof module !== 'undefined' && module.exports ? module.require('./locale-state') : null);
  const TRACKS = Object.freeze(['narration', 'speech', 'effects', 'music']);
  const VOLUME_KEYS = Object.freeze(Object.fromEntries(TRACKS.map(track => [track, `audio${track[0].toUpperCase() + track.slice(1)}Volume`])));
  const DEFAULTS = Locale.AUDIO_DEFAULTS, preferences = Locale.audioPreferences;
  function validateManifest(value) {
    if (!value || value.schemaVersion !== 1 || value.packVersion !== Catalog.VERSION || !Array.isArray(value.assets) || value.assets.length > 128) throw Error('AUDIO_MANIFEST_INVALID');
    const assets = new Map();
    for (const a of value.assets) {
      if (!a || typeof a !== 'object') throw Error('AUDIO_ASSET_INVALID');
      const key = `${a.locale}/${a.cueId}`;
      if (!['en-US', 'zh-CN'].includes(a.locale) || !Catalog.CUES[a.cueId] || assets.has(key)
        || !['wav', 'mp3'].includes(a.format) || a.path !== `/assets/audio/${a.locale}/${a.cueId}.${a.assetHash}.${a.format}`
        || !/^[a-f0-9]{64}$/.test(a.assetHash || '') || !/^[a-f0-9]{64}$/.test(a.scriptHash || '')
        || typeof a.voiceId !== 'string' || !a.voiceId.trim() || typeof a.model !== 'string' || !a.model.trim()
        || a.version !== Catalog.VERSION || !Number.isFinite(Date.parse(a.generatedAt))
        || !Number.isFinite(a.duration) || a.duration <= 0 || a.duration > 20 || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || a.bytes > 1024 * 1024) throw Error('AUDIO_ASSET_INVALID');
      assets.set(key, Object.freeze({ ...a }));
    }
    return assets;
  }
  function browserTransport() {
    let context;
    return {
      async unlock() {
        const Constructor = root.AudioContext || root.webkitAudioContext;
        if (!Constructor) throw Error('AUDIO_UNSUPPORTED');
        context ||= new Constructor(); await context.resume();
        if (context.state !== 'running') throw Error('AUDIO_AUTOPLAY_BLOCKED');
      },
      async load(asset, signal, transcript) {
        const digest = async bytes => [...new Uint8Array(await root.crypto.subtle.digest('SHA-256', bytes))].map(v => v.toString(16).padStart(2, '0')).join('');
        if (await digest(new TextEncoder().encode(transcript)) !== asset.scriptHash) throw Error('AUDIO_SCRIPT_CHANGED');
        let response = null;
        if (root.caches) {
          try {
            const packCache = await root.caches.open('ww-audio-' + asset.locale);
            response = await packCache.match(asset.path);
          } catch (_) {}
          if (!response) {
            try { response = await root.caches.match(asset.path); } catch (_) {}
          }
        }
        if (!response) {
          response = await root.fetch(asset.path, { signal });
        }
        if (!response.ok) throw Error('AUDIO_ASSET_MISSING');
        // A corrupt local pack must not allocate an unbounded response before validation.
        let bytes;
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader(), chunks = []; let total = 0;
          try {
            for (;;) {
              const chunk = await reader.read(); if (chunk.done) break;
              total += chunk.value.byteLength;
              if (total > asset.bytes) throw Error('AUDIO_ASSET_CHANGED');
              chunks.push(chunk.value);
            }
          } catch (error) { await reader.cancel().catch(() => {}); throw error; }
          const joined = new Uint8Array(total); let offset = 0;
          for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
          bytes = joined.buffer;
        } else {
          bytes = await response.arrayBuffer();
        }
        if (bytes.byteLength !== asset.bytes) throw Error('AUDIO_ASSET_CHANGED');
        const hash = await digest(bytes);
        if (hash !== asset.assetHash) throw Error('AUDIO_ASSET_CHANGED');
        const buffer = await context.decodeAudioData(bytes);
        if (Math.abs(buffer.duration - asset.duration) > .15 || buffer.duration > 20) throw Error('AUDIO_DURATION_CHANGED');
        return buffer;
      },
      play(buffer, volume, ended, paused = false) {
        const gain = context.createGain(); gain.gain.value = volume; gain.connect(context.destination);
        let node, offset = 0, started = 0, stopped = false;
        const begin = () => {
          node = context.createBufferSource(); node.buffer = buffer; node.connect(gain);
          node.onended = () => { if (!stopped) { stopped = true; gain.disconnect(); ended(); } };
          started = context.currentTime; node.start(0, Math.min(offset, buffer.duration));
        };
        const stopNode = () => { if (node) { node.onended = null; node.stop(); node.disconnect(); node = null; } };
        if (!paused) begin();
        return {
          stop() { stopped = true; stopNode(); gain.disconnect(); },
          pause() { if (!node || stopped) return; offset += context.currentTime - started; stopNode(); },
          resume() { if (!node && !stopped) begin(); },
          volume(value) { gain.gain.value = value; },
        };
      },
      suspend() { if (context?.state === 'running') void context.suspend().catch(() => {}); },
    };
  }
  function create({ transport = browserTransport(), text, onChange = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let scope = null, epoch = 0, cursor = 0, primed = false, unlocked = false, paused = false, prefs = preferences(), assets = new Map();
    let queue = [], current = null, last = null, state = 'idle', reason = null, controller = null, timer = null, handle = null;
    const listeners = new Set();
    const snapshot = () => ({ state, reason, cueId: current?.id || last?.id || null, subtitle: (current || last) ? text((current || last).key, scope?.locale || 'en-US') : '',
      queued: queue.length, enabled: prefs.audioEnabled, unlocked, paused, available: [...assets.keys()].filter(key => key.startsWith(`${scope?.locale}/`)).length });
    const emit = () => { const s = snapshot(); onChange(s); for (const listener of listeners) listener(s); };
    function cancel() { epoch++; controller?.abort(); controller = null; if (timer) clearTimer(timer); timer = null; handle?.stop(); handle = null; current = null; }
    function clear(status = 'idle') { cancel(); queue = []; last = null; state = status; reason = null; emit(); }
    function setScope(next) {
      const normalized = next?.profileId && next?.gameId && next?.viewer && ['zh-CN', 'en-US'].includes(next.locale)
        ? { profileId: String(next.profileId), gameId: String(next.gameId), viewer: String(next.viewer), locale: next.locale } : null;
      if (JSON.stringify(scope) === JSON.stringify(normalized)) return false;
      if (scope?.profileId !== normalized?.profileId) unlocked = false;
      clear(); scope = normalized; cursor = 0; primed = false; paused = false; emit(); return true;
    }
    async function drain() {
      if (current || paused || !scope || !queue.length) return;
      const item = queue.shift(); current = item.cue; last = item.cue; reason = null;
      const asset = assets.get(`${scope.locale}/${current.id}`);
      if (!prefs.audioEnabled || !asset || !unlocked || now() - item.at > 15000) {
        reason = !prefs.audioEnabled ? 'muted' : !asset ? 'missing' : !unlocked ? 'locked' : 'stale';
        current = null; state = reason === 'locked' ? 'locked' : 'skipped'; emit(); void drain(); return;
      }
      const ticket = ++epoch; controller = new AbortController(); state = 'loading'; emit();
      const finish = (status, why = null) => {
        if (ticket !== epoch) return;
        cancel(); state = status; reason = why; emit(); void drain();
      };
      timer = setTimer(() => finish('failed', 'timeout'), 12000);
      try {
        const buffer = await transport.load(asset, controller.signal, text(current.key, scope.locale));
        if (ticket !== epoch) return;
        if (now() - item.at > 15000) { finish('skipped', 'stale'); return; }
        if (timer) clearTimer(timer);
        handle = transport.play(buffer, prefs[VOLUME_KEYS[current.track]], () => finish('ended'), paused);
        state = paused ? 'paused' : 'playing';
        timer = paused ? null : setTimer(() => finish('failed', 'timeout'), (asset.duration + 5) * 1000); emit();
      } catch (_) { finish('failed', 'asset'); }
    }
    function enqueue(id, at = now()) {
      const cue = Catalog.CUES[id]; if (!scope || !cue) return false;
      if (queue.length >= 16) queue.shift(); queue.push({ cue, at }); state = current ? state : 'queued'; emit(); void drain(); return true;
    }
    function ingest(events) {
      const ordered = (events || []).filter(e => Number.isSafeInteger(e?.seq) && e.seq > cursor).sort((a, b) => a.seq - b.seq);
      if (!scope || !ordered.length) return;
      if (!primed) { cursor = ordered[ordered.length - 1].seq; primed = true; return; }
      // A new phase supersedes queued instructions from the old phase. Never narrate history on reconnect.
      const boundary = ordered.findLastIndex(e => e.visibleTo === 'all' && ['phase', 'game_over', 'game_paused'].includes(e.type));
      if (boundary >= 0) { cancel(); queue = []; last = null; }
      for (const event of ordered.slice(Math.max(0, boundary))) {
        if (event.seq <= cursor) continue;
        cursor = event.seq;
        const cue = Catalog.cueFor(event);
        if (cue && Number.isFinite(event.ts) && now() - event.ts <= 15000 && event.ts <= now() + 2000) enqueue(cue.id, event.ts);
      }
      cursor = ordered[ordered.length - 1].seq;
    }
    const api = { snapshot, setScope, ingest, enqueue,
      setManifest(value) { assets = validateManifest(value); emit(); },
      setPreferences(value) {
        const next = preferences(value);
        if (JSON.stringify(next) === JSON.stringify(prefs)) return;
        prefs = next;
        if (!prefs.audioEnabled) { clear('muted'); paused = false; }
        else handle?.volume(prefs[VOLUME_KEYS[current?.track || 'narration']]);
        emit();
      },
      async unlock() {
        const ticket = epoch;
        try { await transport.unlock(); if (ticket !== epoch) return false; unlocked = true; reason = null; if (state === 'locked') state = 'idle'; emit(); void drain(); return true; }
        catch (_) { if (ticket === epoch) { unlocked = false; state = 'locked'; reason = 'blocked'; emit(); } return false; }
      },
      pause() { paused = true; handle?.pause(); if (handle && timer) { clearTimer(timer); timer = null; } state = 'paused'; emit(); },
      resume() { if (!paused) return; paused = false; if (handle) { handle.resume(); state = 'playing'; const ticket = epoch; timer = setTimer(() => { if (ticket === epoch) { cancel(); state = 'failed'; reason = 'timeout'; emit(); void drain(); } }, 25000); } else void drain(); emit(); },
      skip() { cancel(); state = 'skipped'; reason = 'user'; emit(); void drain(); },
      replay() { const cue = last; if (!cue || !scope) return false; cancel(); queue = []; return enqueue(cue.id); },
      background() { clear(); paused = true; transport.suspend?.(); },
      clear,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    return api;
  }
  function createPackManager({ caches = root.caches, fetch = root.fetch ? root.fetch.bind(root) : null, crypto = root.crypto, ResponseClass = root.Response } = {}) {
    const digest = async bytes => {
      const subtle = crypto?.subtle;
      if (!subtle) throw Error('CRYPTO_UNSUPPORTED');
      const hashBuf = await subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(hashBuf)].map(v => v.toString(16).padStart(2, '0')).join('');
    };

    async function checkStatus(locale, manifest) {
      if (!['en-US', 'zh-CN'].includes(locale)) throw Error('AUDIO_LOCALE_INVALID');
      let assets = [];
      if (manifest && Array.isArray(manifest.assets)) {
        assets = manifest.assets.filter(a => a.locale === locale);
      }
      const totalBytes = assets.reduce((sum, a) => sum + (a.bytes || 0), 0);
      if (!assets.length) {
        return { locale, total: 0, cached: 0, totalBytes: 0, cachedBytes: 0, isReady: false, status: 'empty', staleCount: 0 };
      }
      if (!caches) {
        return { locale, total: assets.length, cached: 0, totalBytes, cachedBytes: 0, isReady: false, status: 'unsupported', staleCount: 0 };
      }
      try {
        const cache = await caches.open('ww-audio-' + locale);
        let cached = 0, cachedBytes = 0;
        const validPaths = new Set(assets.map(a => a.path));
        for (const a of assets) {
          const match = await cache.match(a.path);
          if (match) {
            cached++;
            cachedBytes += (a.bytes || 0);
          }
        }
        let staleCount = 0;
        if (typeof cache.keys === 'function') {
          const keys = await cache.keys();
          for (const req of keys) {
            const path = req.url ? new URL(req.url, 'http://localhost').pathname : (typeof req === 'string' ? req : '');
            if (!validPaths.has(path)) staleCount++;
          }
        }
        const isReady = cached === assets.length && assets.length > 0;
        return {
          locale,
          total: assets.length,
          cached,
          totalBytes,
          cachedBytes,
          isReady,
          status: isReady ? 'ready' : (cached > 0 ? 'partial' : 'unloaded'),
          staleCount,
        };
      } catch (_) {
        return { locale, total: assets.length, cached: 0, totalBytes, cachedBytes: 0, isReady: false, status: 'error', staleCount: 0 };
      }
    }

    async function downloadPack(locale, manifest, { onProgress, signal, concurrency = 2 } = {}) {
      if (!['en-US', 'zh-CN'].includes(locale)) throw Error('AUDIO_LOCALE_INVALID');
      if (!caches) throw Error('CACHE_UNSUPPORTED');
      if (!fetch) throw Error('FETCH_UNSUPPORTED');
      validateManifest(manifest);
      const assets = manifest.assets.filter(a => a.locale === locale);
      if (!assets.length) return { ok: true, completed: 0, total: 0, totalBytes: 0 };

      const cache = await caches.open('ww-audio-' + locale);
      const totalBytes = assets.reduce((sum, a) => sum + a.bytes, 0);
      const validPaths = new Set(assets.map(a => a.path));

      if (typeof cache.keys === 'function') {
        const keys = await cache.keys();
        for (const req of keys) {
          const path = req.url ? new URL(req.url, 'http://localhost').pathname : (typeof req === 'string' ? req : '');
          if (!validPaths.has(path)) {
            await cache.delete(req);
          }
        }
      }

      let completed = 0;
      let completedBytes = 0;
      const pendingAssets = [];
      for (const a of assets) {
        const match = await cache.match(a.path);
        if (match) {
          completed++;
          completedBytes += a.bytes;
        } else {
          pendingAssets.push(a);
        }
      }

      if (onProgress) {
        onProgress({
          completed,
          total: assets.length,
          completedBytes,
          totalBytes,
          percent: Math.round((completed / assets.length) * 100),
          cueId: null,
          skipped: true,
        });
      }

      if (pendingAssets.length === 0) {
        return { ok: true, completed, total: assets.length, totalBytes };
      }

      let nextIndex = 0;
      async function worker() {
        while (nextIndex < pendingAssets.length) {
          if (signal?.aborted) throw Error('AUDIO_DOWNLOAD_ABORTED');
          const a = pendingAssets[nextIndex++];
          if (!a) break;

          const res = await fetch(a.path, { signal });
          if (!res.ok) throw Error(`AUDIO_DOWNLOAD_FAILED: ${res.status}`);

          let bytes;
          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const chunks = [];
            let received = 0;
            try {
              for (;;) {
                if (signal?.aborted) throw Error('AUDIO_DOWNLOAD_ABORTED');
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                if (received > a.bytes) throw Error('AUDIO_ASSET_CHANGED');
                chunks.push(value);
              }
            } catch (err) {
              await reader.cancel().catch(() => {});
              throw err;
            }
            const joined = new Uint8Array(received);
            let offset = 0;
            for (const c of chunks) {
              joined.set(c, offset);
              offset += c.byteLength;
            }
            bytes = joined.buffer;
          } else {
            bytes = await res.arrayBuffer();
          }

          if (bytes.byteLength !== a.bytes) throw Error('AUDIO_ASSET_CHANGED');
          const hash = await digest(bytes);
          if (hash !== a.assetHash) throw Error('AUDIO_ASSET_CHANGED');

          const responseToCache = ResponseClass ? new ResponseClass(bytes, {
            headers: {
              'Content-Type': 'audio/' + a.format,
              'Content-Length': String(a.bytes),
            },
          }) : { ok: true, status: 200, arrayBuffer: async () => bytes };

          await cache.put(a.path, responseToCache);

          completed++;
          completedBytes += a.bytes;
          if (onProgress) {
            onProgress({
              completed,
              total: assets.length,
              completedBytes,
              totalBytes,
              percent: Math.round((completed / assets.length) * 100),
              cueId: a.cueId,
              skipped: false,
            });
          }
        }
      }

      const workers = [];
      const poolSize = Math.max(1, Math.min(concurrency, pendingAssets.length));
      for (let i = 0; i < poolSize; i++) {
        workers.push(worker());
      }
      await Promise.all(workers);

      return { ok: true, completed, total: assets.length, totalBytes };
    }

    async function deletePack(locale) {
      if (!['en-US', 'zh-CN'].includes(locale)) throw Error('AUDIO_LOCALE_INVALID');
      if (!caches) return { ok: false, error: 'CACHE_UNSUPPORTED' };
      await caches.delete('ww-audio-' + locale);
      return { ok: true };
    }

    return { checkStatus, downloadPack, deletePack };
  }
  const api = { TRACKS, VOLUME_KEYS, DEFAULTS, preferences, validateManifest, browserTransport, create, createPackManager };
  root.WWAudioPlayer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
