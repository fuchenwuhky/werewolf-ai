/** Shared sound preferences and a compact, optional public-judge player. */
'use strict';
(function (root) {
  function create({ I18N, profile, context, save }) {
    const Player = root.WWAudioPlayer, Locale = root.WWLocaleState, panels = new Set(), draft = new Map();
    const player = Player.create({ text: (key, locale) => I18N.lookup(key, locale) || I18N.t('common.unavailable') });
    const packManager = Player.createPackManager ? Player.createPackManager() : null;
    let draftProfile = null, saveMessage = null;
    let currentManifest = null, packStatus = null;
    let isDownloading = false, downloadAbort = null, downloadProgress = null, downloadError = null;
    function prefs() { return Locale.normalizePrefs(profile()?.preferences); }
    function effectiveLocale(p) { return I18N.getLocale() === 'en-US' ? 'en-US' : p.audioLocale; }
    function node(tag, cls, key) {
      const n = document.createElement(tag); if (cls) n.className = cls;
      if (key) I18N.bind(n, key); return n;
    }
    function refreshPackStatus() {
      if (!packManager || !currentManifest) return;
      const targetLocale = effectiveLocale(prefs());
      packManager.checkStatus(targetLocale, currentManifest).then(st => {
        packStatus = st;
        draw();
      }).catch(() => {});
    }
    function refresh() {
      const p = profile();
      if (draftProfile !== p?.id) { draftProfile = p?.id; draft.clear(); saveMessage = null; }
      const values = { ...prefs(), ...Object.fromEntries(draft) };
      const c = context();
      player.setScope(p && c ? { profileId: p.id, ...c, locale: effectiveLocale(values) } : null);
      player.setPreferences(values);
      refreshPackStatus();
      draw();
    }
    async function change(key, value) {
      const pid = profile()?.id;
      draft.set(key, value); saveMessage = null; refresh();
      if (key === 'audioEnabled' && value) void player.unlock();
      let out;
      try { out = await save({ [key]: value }); } catch (_) { out = { status: 'error' }; }
      if (out?.current === false || profile()?.id !== pid) return;
      if (out?.status === 'saved') { if (draft.get(key) === value) draft.delete(key); saveMessage = 'audio.saved'; }
      else if (out?.status === 'conflict') saveMessage = 'audio.conflict';
      else { if (draft.get(key) === value) draft.delete(key); saveMessage = 'audio.saveFailed'; }
      refresh();
    }
    function draw() {
      const s = player.snapshot(), p = { ...prefs(), ...Object.fromEntries(draft) };
      for (const panel of panels) {
        // Menus assemble their body before opening the modal. Initialize that detached
        // body now; discard it only after it has actually been mounted and then closed.
        if (!panel.root.isConnected && panel.seenConnected) { panels.delete(panel); continue; }
        if (panel.root.isConnected) panel.seenConnected = true;
        for (const control of panel.root.querySelectorAll('[data-audio-key]')) {
          const key = control.dataset.audioKey, val = p[key];
          if (control.type === 'checkbox') control.checked = !!val;
          else control.value = key === 'audioLocale' ? effectiveLocale(p) : Math.round(val * 100);
          if (key === 'audioLocale') control.disabled = I18N.getLocale() === 'en-US';
        }
        for (const amount of panel.root.querySelectorAll('[data-audio-amount]')) amount.textContent = `${Math.round(p[amount.dataset.audioAmount] * 100)}%`;
        panel.pack.textContent = I18N.t(s.available ? 'audio.packReady' : 'audio.missingPack', { n: s.available });
        panel.saved.textContent = saveMessage ? I18N.t(saveMessage) : ''; panel.saved.hidden = !saveMessage;
        const stateKey = `audio.state.${s.state}`, reasonKey = `audio.reason.${s.reason}`;
        panel.status.textContent = I18N.t(stateKey)
          + (s.reason && I18N.lookup(reasonKey, I18N.getLocale()) ? ' · ' + I18N.t(reasonKey) : '');
        panel.subtitle.textContent = s.subtitle; panel.subtitle.hidden = !s.subtitle;
        panel.unlock.disabled = !p.audioEnabled;
        panel.preview.disabled = !p.audioEnabled || !s.available;
        panel.pause.disabled = !['loading', 'playing', 'paused'].includes(s.state);
        I18N.bind(panel.pause, s.paused ? 'audio.resume' : 'audio.pause');
        panel.skip.disabled = !s.queued && !['loading', 'playing', 'paused'].includes(s.state);
        panel.replay.disabled = !s.cueId || !p.audioEnabled;

        if (panel.offlineBox) {
          if (!currentManifest || !currentManifest.assets || !currentManifest.assets.length) {
            panel.offlineBox.hidden = true;
          } else {
            panel.offlineBox.hidden = false;
            if (isDownloading && downloadProgress) {
              panel.offlineStatus.textContent = I18N.t('audio.downloadingPack', {
                done: downloadProgress.completed,
                total: downloadProgress.total,
                percent: downloadProgress.percent,
              });
              panel.btnDownload.hidden = true;
              panel.btnCancel.hidden = false;
              panel.btnDelete.hidden = true;
            } else {
              panel.btnCancel.hidden = true;
              if (downloadError) {
                panel.offlineStatus.textContent = I18N.t(downloadError);
                panel.btnDownload.hidden = false;
                panel.btnDelete.hidden = !packStatus || packStatus.cached === 0;
              } else if (packStatus?.isReady) {
                const mb = (packStatus.totalBytes / (1024 * 1024)).toFixed(1) + ' MB';
                panel.offlineStatus.textContent = I18N.t('audio.packOfflineReady', { n: packStatus.total, size: mb });
                panel.btnDownload.hidden = true;
                panel.btnDelete.hidden = false;
              } else if (packStatus?.total > 0) {
                panel.offlineStatus.textContent = packStatus.cached > 0
                  ? I18N.t('audio.downloadInterrupted')
                  : I18N.t('audio.packNotDownloaded');
                panel.btnDownload.hidden = false;
                panel.btnDelete.hidden = !packStatus || packStatus.cached === 0;
              } else {
                panel.offlineStatus.textContent = I18N.t('audio.missingPack');
                panel.btnDownload.hidden = true;
                panel.btnDelete.hidden = true;
              }
            }
          }
        }
      }
    }
    function mount(host, controls = true) {
      if (!host || host.querySelector('.ww-audio-panel')) return;
      const box = node('section', 'ww-audio-panel');
      box.appendChild(node('h4', 'ww-audio-title', 'audio.title'));
      const label = node('label', 'ww-audio-enable'), input = node('input'); input.type = 'checkbox'; input.dataset.audioKey = 'audioEnabled';
      input.addEventListener('change', () => void change('audioEnabled', input.checked));
      label.append(node('span', null, 'audio.enabled'), input); box.appendChild(label);
      let offlineBox = null, offlineStatus = null, btnDownload = null, btnCancel = null, btnDelete = null;
      if (controls) {
        const language = node('label', 'ww-audio-language'), select = node('select'); select.dataset.audioKey = 'audioLocale';
        for (const [value, key] of [['zh-CN', 'audio.languageChinese'], ['en-US', 'audio.languageEnglish']]) {
          const option = node('option', null, key); option.value = value; select.appendChild(option);
        }
        select.addEventListener('change', () => void change('audioLocale', select.value));
        language.append(node('span', null, 'audio.language'), select); box.append(language, node('p', 'hint', 'audio.englishOnly'));
        const levels = node('div', 'ww-audio-levels');
        for (const track of Player.TRACKS) {
          const key = Player.VOLUME_KEYS[track], row = node('label', 'ww-audio-level'), range = node('input'), amount = node('output');
          range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1'; range.dataset.audioKey = key; amount.dataset.audioAmount = key;
          range.addEventListener('input', () => { draft.set(key, Number(range.value) / 100); player.setPreferences({ ...prefs(), ...Object.fromEntries(draft) }); draw(); });
          range.addEventListener('change', () => void change(key, Number(range.value) / 100));
          row.append(node('span', null, 'audio.' + track), range, amount); levels.appendChild(row);
        }
        box.append(levels, node('p', 'hint', 'audio.futureTracks'));

        if (packManager) {
          offlineBox = node('div', 'ww-audio-offline');
          const offlineTitle = node('h5', 'ww-audio-offline-title', 'audio.offlinePack');
          offlineStatus = node('p', 'hint');
          offlineStatus.setAttribute('role', 'status');
          offlineStatus.setAttribute('aria-live', 'polite');
          const offlineActions = node('div', 'ww-audio-actions');
          btnDownload = node('button', 'btn ghost', 'audio.downloadPack');
          btnDownload.type = 'button';
          btnDownload.addEventListener('click', async () => {
            if (!packManager || !currentManifest || isDownloading) return;
            const targetLocale = effectiveLocale(prefs());
            isDownloading = true;
            downloadError = null;
            downloadAbort = new AbortController();
            draw();
            try {
              await packManager.downloadPack(targetLocale, currentManifest, {
                signal: downloadAbort.signal,
                onProgress: p => { downloadProgress = p; draw(); },
              });
              downloadProgress = null;
            } catch (e) {
              downloadError = e.message === 'AUDIO_DOWNLOAD_ABORTED' ? 'audio.downloadInterrupted' : 'audio.downloadFailed';
            } finally {
              isDownloading = false;
              downloadAbort = null;
              refreshPackStatus();
            }
          });
          btnCancel = node('button', 'btn ghost', 'audio.cancelDownload');
          btnCancel.type = 'button';
          btnCancel.addEventListener('click', () => {
            if (downloadAbort) downloadAbort.abort();
          });
          btnDelete = node('button', 'btn ghost', 'audio.deletePack');
          btnDelete.type = 'button';
          btnDelete.addEventListener('click', async () => {
            if (!packManager) return;
            const targetLocale = effectiveLocale(prefs());
            await packManager.deletePack(targetLocale);
            refreshPackStatus();
          });
          offlineActions.append(btnDownload, btnCancel, btnDelete);
          offlineBox.append(offlineTitle, offlineStatus, offlineActions);
          box.append(offlineBox);
        }
      }
      const pack = node('p', 'hint'), status = node('p', 'ww-audio-status'), subtitle = node('p', 'ww-audio-subtitle'), saved = node('p', 'hint');
      saved.setAttribute('role', 'status');
      status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      const buttons = node('div', 'ww-audio-actions');
      const button = (key, action) => { const b = node('button', 'btn ghost', key); b.type = 'button'; b.addEventListener('click', action); buttons.appendChild(b); return b; };
      const unlock = button('audio.unlock', async () => { if (await player.unlock()) player.resume(); });
      const preview = button('audio.preview', async () => { if (await player.unlock()) player.enqueue('sound-check'); });
      const pause = button('audio.pause', () => { if (player.snapshot().paused) { void player.unlock().then(ok => { if (ok) player.resume(); }); } else player.pause(); });
      const skip = button('audio.skip', () => player.skip()), replay = button('audio.replay', async () => { if (await player.unlock()) player.replay(); });
      box.append(pack, saved, status, subtitle, buttons); host.appendChild(box);
      panels.add({ root: box, seenConnected: box.isConnected, pack, saved, status, subtitle, unlock, preview, pause, skip, replay,
        offlineBox, offlineStatus, btnDownload, btnCancel, btnDelete }); refresh();
      void Promise.resolve().then(draw);
    }
    player.subscribe(draw);
    document.addEventListener('ww:languagechange', refresh);
    document.addEventListener('ww:profilepreferencesaved', refresh);
    document.addEventListener('visibilitychange', () => { if (document.hidden) { player.background(); player.setScope(null); } else refresh(); });
    root.addEventListener('pagehide', () => { player.background(); player.setScope(null); });
    root.addEventListener('pageshow', refresh);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
    root.fetch('/assets/audio/manifest.json', { signal: controller.signal }).then(r => { if (!r.ok) throw Error('AUDIO_MANIFEST_MISSING'); return r.json(); })
      .then(value => {
        currentManifest = value;
        player.setManifest(value);
        refreshPackStatus();
      }).catch(() => {}).finally(() => clearTimeout(timer));
    return { player, mount, refresh, ingest(events) { refresh(); player.ingest(events); }, leave() { player.setScope(null); } };
  }
  root.WWAudioUI = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
})(typeof window !== 'undefined' ? window : globalThis);
