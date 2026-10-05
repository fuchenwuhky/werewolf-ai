/** Locale identity and profile preferences shared by browser and server. No DOM or IO. */
'use strict';
(function (root) {
  const LOCALES = Object.freeze(['zh-CN', 'en-US']);
  const AUDIO_DEFAULTS = Object.freeze({ audioEnabled: false, audioNarrationVolume: .8, audioSpeechVolume: .85, audioEffectsVolume: .35, audioMusicVolume: .15 });
  const DEFAULT_PREFS = Object.freeze({ fontScale: 1, layout: 'reading', reducedMotion: false,
    uiLocale: 'zh-CN', audioLocale: 'zh-CN', ...AUDIO_DEFAULTS });

  function audioPreferences(input = {}, base = AUDIO_DEFAULTS) {
    input = input && typeof input === 'object' ? input : {};
    base = base || AUDIO_DEFAULTS;
    const out = { audioEnabled: typeof input.audioEnabled === 'boolean' ? input.audioEnabled : !!base.audioEnabled };
    for (const key of Object.keys(AUDIO_DEFAULTS).filter(key => key !== 'audioEnabled')) {
      out[key] = typeof input[key] === 'number' && Number.isFinite(input[key]) ? Math.max(0, Math.min(1, input[key])) : base[key] ?? AUDIO_DEFAULTS[key];
    }
    return out;
  }

  function normalizeLocale(value, fallback = null) {
    if (typeof value !== 'string') return fallback;
    const lower = value.trim().toLowerCase();
    if (lower === 'en' || lower === 'en-us') return 'en-US';
    if (lower === 'zh' || lower === 'zh-cn') return 'zh-CN';
    return fallback;
  }

  function detectLocale(saved, browserLanguage) {
    const previous = normalizeLocale(saved);
    if (previous) return previous;
    return /^en\b/i.test(browserLanguage || '') ? 'en-US' : 'zh-CN';
  }

  function normalizePrefs(input, base = DEFAULT_PREFS) {
    const p = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const b = base || DEFAULT_PREFS;
    const uiLocale = normalizeLocale(p.uiLocale, normalizeLocale(b.uiLocale, 'zh-CN'));
    return {
      fontScale: Number.isFinite(Number(p.fontScale)) && Number(p.fontScale) > 0 ? Math.min(Number(p.fontScale), 3) : (b.fontScale || 1),
      layout: ['reading', 'compact'].includes(p.layout) ? p.layout : (b.layout || 'reading'),
      reducedMotion: typeof p.reducedMotion === 'boolean' ? p.reducedMotion : !!b.reducedMotion,
      uiLocale,
      audioLocale: normalizeLocale(p.audioLocale, normalizeLocale(b.audioLocale, uiLocale)),
      ...audioPreferences(p, b),
    };
  }

  /** Missing old profile locales inherit the launch-time legacy setting, never another profile. */
  function profileLocales(profile, legacyLocale) {
    const prefs = profile?.preferences || {};
    const uiLocale = normalizeLocale(prefs.uiLocale, normalizeLocale(legacyLocale, 'zh-CN'));
    return { uiLocale, audioLocale: normalizeLocale(prefs.audioLocale, uiLocale),
      needsMigration: !normalizeLocale(prefs.uiLocale) || !normalizeLocale(prefs.audioLocale) };
  }

  /** Effects are injected; epoch guards A→B→A and rapid toggles against late rollback. */
  function createProfileLocaleController({ getProfile, setLocale, save, onFailure = () => {}, legacyLocale }) {
    const legacy = normalizeLocale(legacyLocale, 'zh-CN');
    let currentId = null;
    let epoch = 0;
    let pending = Promise.resolve(null);
    const migrating = new Set();

    async function persist(profile, patch, ticket, migration = false) {
      let out;
      try { out = await save(profile.id, patch); }
      catch (error) { out = { status: 'failed', error }; }
      if (migration) migrating.delete(profile.id);
      if (out?.profile && (!profile.revision || out.profile.revision >= profile.revision)) {
        profile.preferences = out.profile.preferences; profile.revision = out.profile.revision;
      }
      if (ticket !== epoch || getProfile()?.id !== profile.id) return out;
      if (out?.status !== 'saved') {
        // Roll back only the currently active attempt. Retain unsaved migration display preferences.
        const effective = profileLocales(getProfile(), legacy);
        setLocale(effective.uiLocale, 'profile');
        onFailure(out);
      }
      return out;
    }

    function activate(profile) {
      if (!profile) { currentId = null; epoch++; return Promise.resolve(null); }
      if (currentId !== profile.id) { currentId = profile.id; epoch++; }
      const effective = profileLocales(profile, legacy);
      setLocale(effective.uiLocale, 'profile');
      if (!effective.needsMigration || migrating.has(profile.id)) return Promise.resolve(null);
      migrating.add(profile.id);
      return pending = persist(profile, { uiLocale: effective.uiLocale, audioLocale: effective.audioLocale }, epoch, true);
    }

    function changed(locale, source = 'user') {
      if (source !== 'user') return Promise.resolve(null);
      const profile = getProfile();
      const next = normalizeLocale(locale);
      if (!profile || !next) return Promise.resolve(null);
      currentId = profile.id;
      const ticket = ++epoch;
      return pending = persist(profile, { uiLocale: next, audioLocale: next }, ticket);
    }

    async function whenSettled() {
      let observed;
      do { observed = pending; await observed; } while (pending !== observed);
    }

    return { activate, changed, whenSettled };
  }

  const api = { LOCALES, DEFAULT_PREFS, AUDIO_DEFAULTS, audioPreferences, normalizeLocale, detectLocale, normalizePrefs, profileLocales, createProfileLocaleController };
  root.WWLocaleState = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
