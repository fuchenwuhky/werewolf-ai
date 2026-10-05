/* Local player data operations. Hosts supply presentation, never duplicate writes. */
(function (global) {
  'use strict';
  function create(env) {
    const { state, I18N, api, el, ln, lb, getRequestGuard, document, confirm, alert } = env;
    const busy = new Set(), listReads = new WeakMap();
    let importBusy = false, pickerSeq = 0;
    const errorText = e => I18N.errorMessage(e, e?.status);
    const bind = (node, key, vars) => { if (node) I18N.bind(node, key, vars); };
    const nameOf = p => I18N.profileName({ ...p, id: p?.id || p?.profileId || p?.archiveId });
    function capture(root) {
      root = root?.closest?.('.modal, .m-sheet, .m-screen, #player-page') || root;
      const ticket = getRequestGuard().begin(state.profileId), epoch = env.pageEpoch?.() || 0;
      const pageActive = () => (!root || root.isConnected && !root.closest?.('[hidden], .hidden')) && (env.pageEpoch?.() || 0) === epoch;
      return { pageActive, active: () => pageActive() && getRequestGuard().isCurrent(ticket) && state.profileId === ticket.profileId };
    }
    function lock(button, on) {
      if (!button) return;
      button.disabled = on;
      button.setAttribute('aria-busy', String(on));
    }
    async function mutate(profile, kind, button, after) {
      if (!profile?.id || busy.has(profile.id)) return;
      const ctx = capture(button); if (!ctx.active()) return;
      busy.add(profile.id); lock(button, true);
      let saved = false;
      try {
        if (kind === 'archive') {
          let result;
          try { result = await api('GET', `/api/profiles/${profile.id}/games?status=unfinished&limit=100`); }
          catch (e) { if (ctx.active()) alert(I18N.t('profile.archiveReadFailed', { name: nameOf(profile), error: errorText(e) })); return; }
          if (!ctx.active()) return;
          const unfinished = Number.isFinite(Number(result?.total)) ? Number(result.total) : (result?.rows || []).length;
          const reason = env.archiveBlockReason({ unfinished, usableCount: state.profiles.filter(p => !p.archivedAt).length });
          if (reason) { alert(reason); return; }
        }
        if ((kind === 'archive' || kind === 'delete') && !confirm(I18N.t(kind === 'archive' ? 'profile.archiveConfirm' : 'profile.deleteConfirm', { name: nameOf(profile) }))) return;
        if (!ctx.active()) return;
        await api(kind === 'delete' ? 'DELETE' : 'PATCH', `/api/profiles/${profile.id}`,
          kind === 'delete' ? undefined : { expectedRevision: profile.revision, [kind === 'archive' ? 'archive' : 'restore']: true });
        saved = true;
        if (!ctx.active()) return;
        const refreshed = await env.reloadProfiles();
        // A successful archive may legitimately select the next usable player.
        // Only the guarded reload, not a late write reply, may authorize that change.
        if (!ctx.pageActive() || refreshed === false && !ctx.active()) return;
        if (refreshed === false) { alert(I18N.t('profile.refreshNeeded')); return; }
        await after?.();
      } catch (e) {
        if (ctx.active()) alert(I18N.t(saved ? 'profile.refreshNeeded' : e?.requestMayHaveApplied ? 'profile.writeUnknown' : `profile.${kind}Failed`, { error: errorText(e) }));
      } finally { busy.delete(profile.id); if (button?.isConnected) lock(button, false); }
    }
    function importProfile(trigger) {
      if (importBusy) return;
      const root = trigger?.currentTarget || trigger, ctx = capture(root), seq = ++pickerSeq;
      const input = document.createElement('input'); input.type = 'file'; input.accept = '.json,application/json';
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file || importBusy || seq !== pickerSeq || !ctx.active()) return;
        importBusy = true; lock(root, true);
        let saved = false;
        try {
          if (file.size > global.WWTransferStatus.MAX_EXPORT_BYTES) { alert(I18N.t('transfer.tooLarge')); return; }
          let pkg;
          try { pkg = JSON.parse(await file.text()); } catch (_) { if (ctx.active()) alert(I18N.t('transfer.invalidJson')); return; }
          if (!ctx.active()) return;
          let preview;
          try { preview = await api('POST', '/api/profiles/import/preview', { package: pkg }); }
          catch (e) { if (ctx.active()) alert(I18N.t('transfer.invalidPackage', { error: errorText(e) })); return; }
          if (!ctx.active() || !confirm(global.WWTransferStatus.describePreview(preview.preview, file.size)) || !ctx.active()) return;
          const result = await api('POST', '/api/profiles/import', { package: pkg }); saved = true;
          if (!ctx.active()) return;
          const refreshed = await env.reloadProfiles();
          if (!ctx.pageActive() || !ctx.active()) return;
          const imported = state.profiles.find(p => p.id === result.profileId) || { id: result.profileId };
          // Import creates a copy. It never changes the selected player or closes an editor.
          const message = I18N.t('transfer.imported', { n: result.imported, name: nameOf(imported) })
            + '\n' + I18N.t('transfer.chooseImported')
            + (refreshed === false ? '\n' + I18N.t('profile.refreshNeeded') : '')
            + (result.pendingRecoveries?.length ? '\n' + I18N.t('transfer.cleanupPending') : '');
          alert(message);
          if (refreshed !== false && ctx.pageActive()) await env.afterImport?.();
        } catch (e) {
          if (!ctx.active()) return;
          const unknown = e?.requestMayHaveApplied === true;
          alert(I18N.t(saved ? 'profile.refreshNeeded' : unknown ? 'transfer.importUnknown' : 'transfer.importFailed', { error: errorText(e) }));
        } finally { importBusy = false; if (root?.isConnected) lock(root, false); }
      });
      input.click(); return input;
    }
    function trashMeta(it) {
      const status = I18N.t(it.state === 'trashed' ? 'trash.deleted' : it.state === 'failed' ? 'trash.incomplete' : 'trash.unknownState', { state: I18N.displayText(it.state || '?', 'common.unavailable') });
      const date = new Date(it.trashedAt), valid = typeof it.trashedAt === 'string' && Number.isFinite(date.getTime());
      const time = valid ? I18N.t('trash.deletedOn', { date: new Intl.DateTimeFormat(I18N.getLocale(), { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date) }) : I18N.t('trash.unknownTime');
      return `${status} · ${time}${it.restorable ? '' : ' · ' + I18N.t('trash.missing')}`;
    }
    function restoreReason(e) {
      return [400, 404, 409].includes(e?.status)
        ? I18N.t(e.status === 404 ? 'trash.notFound' : e.status === 409 ? 'trash.conflict' : 'trash.rejected', { error: errorText(e) }) : errorText(e);
    }
    async function renderTrash(list, message) {
      const ctx = capture(list), seq = (listReads.get(list) || 0) + 1; listReads.set(list, seq);
      const active = () => ctx.active() && listReads.get(list) === seq;
      list.textContent = ''; list.dataset.state = 'loading'; list.setAttribute('aria-busy', 'true');
      list.appendChild(ln('p', 'hint', 'trash.loading')); if (message) I18N.clear(message);
      try {
        const result = await api('GET', '/api/profiles/trash'); if (!active()) return;
        const items = result?.items || []; list.textContent = ''; list.dataset.state = items.length ? 'items' : 'empty';
        if (!items.length) list.appendChild(ln('p', 'hint', 'trash.empty'));
        for (const it of items) {
          const row = el('div', 'pm-row' + (it.restorable ? '' : ' archived')); row.dataset.archiveId = it.archiveId;
          const main = el('div', 'pm-main');
          main.append(ln('div', 'pm-name', 'profile.name', () => ({ name: nameOf(it) })), ln('div', 'hint', 'profile.text', () => ({ text: trashMeta(it) })));
          const ops = el('div', 'pm-ops'), button = lb('btn small pm-restore', it.restorable ? 'profile.restore' : 'trash.notRestorable'); button.dataset.archiveId = it.archiveId;
          button.disabled = !it.restorable || busy.has(it.archiveId);
          if (it.restorable) button.addEventListener('click', () => restoreTrash(it, button, list, message));
          else I18N.bind(button, 'trash.missing', null, 'title');
          ops.appendChild(button); row.append(main, ops); list.appendChild(row);
        }
      } catch (e) {
        if (!active()) return;
        list.textContent = ''; list.dataset.state = 'error'; list.appendChild(ln('p', 'hint', 'trash.readFailed', () => ({ error: errorText(e) })));
      } finally { if (active()) list.setAttribute('aria-busy', 'false'); }
    }
    async function restoreTrash(it, button, list, message) {
      if (busy.has(it.archiveId)) return;
      const ctx = capture(list); if (!ctx.active()) return;
      busy.add(it.archiveId); lock(button, true); bind(message, 'trash.restoring', () => ({ name: nameOf(it) }));
      let saved = false;
      try {
        const result = await api('POST', `/api/profiles/trash/${encodeURIComponent(it.archiveId)}/restore`); saved = true;
        if (!ctx.active()) return;
        const refreshed = await env.reloadProfiles(); if (!ctx.pageActive() || !ctx.active()) return;
        if (refreshed === false) { bind(message, 'profile.refreshNeeded'); return; }
        await renderTrash(list, null); if (!ctx.pageActive()) return;
        bind(message, 'trash.restored', () => ({ name: nameOf(result?.profile || it) }));
      } catch (e) {
        if (!ctx.active()) return;
        bind(message, saved ? 'profile.refreshNeeded' : e?.requestMayHaveApplied ? 'trash.restoreUnknown' : 'trash.failed', () => ({ error: restoreReason(e) }));
        await renderTrash(list, null);
      } finally { busy.delete(it.archiveId); if (button?.isConnected) lock(button, false); }
    }
    function recoveryBlock(initial) {
      const box = el('div', 'profile-recoveries'), line = ln('p', 'hint', 'recovery.checking'), button = lb('btn ghost small', 'recovery.retry');
      line.setAttribute('role', 'status'); const list = el('div', 'profile-recovery-list'); box.append(line, list, button);
      const ctx = capture(box); let version = 0, writing = false;
      function paint(result) {
        const items = result?.items || []; list.textContent = ''; button.hidden = !items.length; button.disabled = false;
        bind(line, items.length ? 'recovery.count' : 'recovery.none', { n: items.length });
        for (const item of items) {
          const row = el('div', 'pm-row'), main = el('div', 'pm-main');
          main.append(ln('div', 'pm-name', 'profile.text', () => ({ text: I18N.displayText(item.file, 'recovery.record') })),
            ln('p', 'hint', 'recovery.residue', () => ({ n: (item.residue || []).length, reason: I18N.displayText(item.error || item.reason, 'common.unavailable') })));
          row.appendChild(main); list.appendChild(row);
        }
      }
      async function read() {
        const seq = ++version; button.disabled = true;
        try { const result = await api('GET', '/api/import/recoveries'); if (ctx.active() && seq === version) paint(result); }
        catch (e) { if (ctx.active() && seq === version) { bind(line, 'recovery.readFailed', () => ({ error: errorText(e) })); button.hidden = false; button.disabled = false; } }
      }
      button.addEventListener('click', async () => {
        if (writing || busy.has('recovery-cleanup') || !ctx.active()) return;
        writing = true; busy.add('recovery-cleanup'); ++version; lock(button, true);
        try {
          const result = await api('POST', '/api/import/recoveries/retry'); if (!ctx.active()) return;
          if (result.remaining) await read(); else { list.textContent = ''; button.hidden = true; bind(line, 'recovery.none'); }
        } catch (e) { if (ctx.active()) { bind(line, e?.requestMayHaveApplied ? 'recovery.unknown' : 'recovery.failed', () => ({ error: errorText(e) })); button.hidden = false; } }
        finally { writing = false; busy.delete('recovery-cleanup'); if (ctx.active()) lock(button, false); }
      });
      if (initial?.ok) paint(initial.data);
      else if (initial) { bind(line, 'recovery.readFailed', () => ({ error: errorText(initial.err) })); button.disabled = false; }
      else void read();
      return box;
    }
    return { capture, mutate, importProfile, renderTrash, restoreTrash, trashMeta, restoreReason, recoveryBlock };
  }
  global.WWProfileDataUI = { create };
  if (typeof module !== 'undefined' && module.exports) module.exports = global.WWProfileDataUI;
})(typeof window !== 'undefined' ? window : globalThis);
