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
        const response = await root.fetch(asset.path, { signal });
        if (!response.ok) throw Error('AUDIO_ASSET_MISSING');
        // A corrupt local pack must not allocate an unbounded response before validation.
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
        const bytes = joined.buffer;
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
  const api = { TRACKS, VOLUME_KEYS, DEFAULTS, preferences, validateManifest, browserTransport, create };
  root.WWAudioPlayer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
