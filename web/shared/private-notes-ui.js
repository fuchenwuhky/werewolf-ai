/** Shared owner-private annotation behavior. Layout hosts are injected; no gameplay or paid work on open. */
(function (root) {
  'use strict';
  function knownRole(view, player, roleRevealed, godMode = false) {
    if (!view || !player) return null;
    if (player.seat === view.me?.seat && !view.finished && !godMode) return roleRevealed ? view.me.role || null : null;
    return player.role && (player.revealed || view.finished || godMode) ? player.role : null;
  }
  function create(env) {
    const { state, I18N, api, el, elText, ln, lb, document, confirm, flash, updateSeats, possibleRolesFor, roleInfo,
      sessionStorage, localStorage, WWIcons, GameLocale, GameDraft, DraftStore, model, legacyPrefix, errorId,
      closeSheet, openSheet, closeModalTop, openModal, replaceModal, renderNotesList: renderNotesList } = env;
    const window = { WWIcons, WWGameLocale: GameLocale, WWGameDraft: GameDraft, WWDraftStore: DraftStore };
    const AM = () => model;
    const bindButton = (button, key) => {
      I18N.bind(button, key);
      I18N.bind(button, key, null, 'aria-label');
    };
    function saveTags() { try { return GameDraft.writeTags(localStorage, legacyPrefix, state.game.gameId, state.tags); } catch (_) { return false; } }
    function annotationContext() {
      const game = state.game, doc = state.anno;
      if (!game?.gameId || !doc) return null;
      const gameId = game.gameId, token = game.playerToken || game.godToken;
      const owner = game.ownerProfileId || null;
      const active = () => state.game?.gameId === gameId && state.anno === doc && (state.game.ownerProfileId || null) === owner && (state.game.playerToken || state.game.godToken) === token;
      return { gameId, token, doc, active, apply(response) {
        if (!active() || !Number.isInteger(response?.revision) || response.revision < doc.rev) return false;
        doc.rev = response.revision; doc.seats = response.annotations.seats || {}; doc.noteDisplays = response.noteDisplays || {};
        if (state.view) updateSeats(state.view);
        renderNotesList(); return true;
      } };
    }

    function noteDisplayText(seat, original) {
      if (I18N.getLang() !== 'en' || !/\p{Script=Han}/u.test(original)) return original;
      const display = state.anno?.noteDisplays?.[seat];
      if (display?.sourceNote === original && display.status === 'current' && display.translation?.text) return display.translation.text;
      return display?.translation ? I18N.t('translation.staleShort') : window.WWGameLocale.sourceText(original, I18N.getLocale());
    }

    async function openNoteTranslation(seat) {
      const ctx = annotationContext();
      if (!ctx?.active() || ctx.doc.busy) return;
      const owner = state.game.ownerProfileId || state.view?.ownerProfileId;
      if (!owner) { flash(I18N.t('translation.failed')); return; }
      const at = { ownerProfileId: owner, gameId: ctx.gameId, seat, targetLocale: 'en-US' };
      const store = window.WWDraftStore;
      const restored = store.readTranslationDraft(sessionStorage, at);
      let alive = true, saving = false, generating = false, base = null, needsReview = false, previewAbort = null, loaded = false;
      let draft = restored && typeof restored.text === 'string' ? { ...restored } : { text: '', sourceHash: null, expectedRevision: 0 };
      let openedText = draft.text;
      const previousFocus = document.activeElement;
      const wrap = el('div'), head = el('div', 'mhead note-translation-head'), body = el('div', 'mbody note-translation-body');
      const title = ln('h2', null, 'translation.title', { seat }); head.appendChild(title);
      const close = lb('btn ghost small', 'common.close', 'close'); close.addEventListener('click', closeModalTop); head.appendChild(close);
      const status = ln('p', 'hint', 'notes.loading'); status.setAttribute('role', 'status');
      body.append(ln('p', 'hint', 'translation.intro'), status);
      const original = ln('p', 'note-translation-source', 'profile.text', () => ({ text: base ? window.WWGameLocale.sourceText(base.sourceNote, I18N.getLocale()) : '' }));
      body.append(ln('h4', null, 'translation.original'), original);
      const saved = el('div', 'note-translation-saved'); body.appendChild(saved);
      const label = el('label'); label.appendChild(ln('span', null, 'translation.label'));
      const input = el('textarea'); input.rows = 5; input.maxLength = 2000; label.appendChild(input); body.appendChild(label);
      const invalid = ln('p', 'hint', 'translation.protectedDraft');
      const editChinese = lb('btn ghost', 'translation.editDraftChinese');
      editChinese.addEventListener('click', () => { I18N.setLang('zh-CN'); window.WWIcons.mount(document); });
      body.append(invalid, editChinese);
      const operations = el('div', 'note-translation-ops'); body.appendChild(operations);
      const generate = lb('btn ghost', 'translation.generate');
      const review = lb('btn ghost', 'translation.loadLatest');
      const keep = lb('btn ghost', 'translation.keep'); operations.append(generate, review, keep);
      const error = el('p', 'hint'); error.setAttribute('role', 'status'); body.appendChild(error);
      const foot = el('div', 'btnrow note-translation-actions');
      const cancel = lb('btn ghost', 'common.cancel'); cancel.addEventListener('click', closeModalTop);
      const save = lb('btn primary', 'translation.save'); foot.append(save, cancel); wrap.append(head, body, foot);
      const active = () => alive && ctx.active() && title.isConnected;
      const persist = () => { if (!store.writeTranslationDraft(sessionStorage, at, draft)) I18N.bind(error, 'notes.storageFailed'); };
      const valid = () => !!draft.text.trim() && draft.text.length <= 2000 && !/\p{Script=Han}/u.test(draft.text);
      const refresh = () => {
        const hidden = I18N.getLang() === 'en' && /\p{Script=Han}/u.test(draft.text);
        const preservedOnly = loaded && !base?.sourceNote;
        if (input.value !== (hidden ? '' : draft.text)) input.value = hidden ? '' : draft.text;
        input.readOnly = hidden || loaded && !base?.sourceNote; input.disabled = saving || generating || !loaded;
        I18N.bind(input, hidden ? 'notes.originalPlaceholder' : 'translation.placeholder', null, 'placeholder');
        invalid.hidden = !hidden; editChinese.hidden = !hidden;
        save.disabled = saving || generating || !loaded || !base?.sourceNote || !valid() || needsReview;
        save.hidden = preservedOnly;
        generate.disabled = saving || generating || !loaded || !base?.sourceNote || needsReview;
        generate.hidden = preservedOnly;
        // The saved copy is readable above; do not present an inert duplicate editing form.
        label.hidden = preservedOnly && draft.text === (base.translation?.text || '');
        review.disabled = saving || generating; review.hidden = loaded && !needsReview;
        keep.hidden = base?.status !== 'stale' || !base?.sourceNote || needsReview; keep.disabled = saving || generating || !loaded;
        close.disabled = saving; cancel.disabled = saving;
        bindButton(save, saving ? 'translation.saving' : 'translation.save');
        bindButton(generate, generating ? 'translation.generating' : 'translation.generate');
        if (base) I18N.bind(original, base.sourceNote ? 'profile.text' : 'translation.originalEmpty', () => ({ text: window.WWGameLocale.sourceText(base.sourceNote, I18N.getLocale()) }));
      };
      const displaySaved = () => {
        saved.replaceChildren();
        if (base?.translation) saved.append(ln('h4', null, 'translation.saved'), elText('p', null, base.translation.text));
      };
      const fetchLatest = async () => {
        const r = await api('GET', `/api/games/${ctx.gameId}/annotations?token=${encodeURIComponent(ctx.token)}`);
        if (!active()) return null;
        ctx.doc.noteDisplays = r.noteDisplays || {}; // Do NOT advance the source editor's optimistic revision.
        return r.noteDisplays?.[seat] || { sourceNote: '', sourceHash: null, translation: null, status: 'missing' };
      };
      const report = e => {
        const key = { NOTE_TRANSLATION_MODEL_REQUIRED: 'translation.modelRequired', MODEL_BINDING_INVALID: 'translation.modelRequired',
          NOTE_TRANSLATION_OUTPUT_INVALID: 'translation.outputInvalid', NOTE_TRANSLATION_TIMEOUT: 'translation.timeout', NOTE_TRANSLATION_BUSY: 'translation.busy' }[e.errorCode] || 'translation.failed';
        if (e.status === 409 && ['NOTE_TRANSLATION_CHANGED', 'NOTE_TRANSLATION_SOURCE_CHANGED'].includes(e.errorCode)) {
          needsReview = true; I18N.bind(error, 'translation.conflict');
        } else I18N.bind(error, key);
      };
      const commit = async (text = draft.text) => {
        if (!active() || saving || generating || !loaded || !base?.sourceNote || needsReview) return;
        if (!text.trim() || /\p{Script=Han}/u.test(text) || text.length > 2000) { I18N.bind(error, 'translation.invalid'); return; }
        saving = true; refresh();
        try {
          const r = await api('PUT', `/api/games/${ctx.gameId}/annotations/translation`, { token: ctx.token, seat, targetLocale: 'en-US',
            sourceHash: draft.sourceHash, expectedRevision: draft.expectedRevision, text });
          if (!active()) return;
          ctx.doc.noteDisplays = r.noteDisplays || {}; renderNotesList();
          base = r.noteDisplays[seat]; draft.sourceHash = base.sourceHash; draft.expectedRevision = base.translation.revision;
          document.dispatchEvent(new CustomEvent('ww:notedisplaychange', { detail: { seat, gameId: ctx.gameId } }));
          if (!store.clearTranslationDraft(sessionStorage, at)) { I18N.bind(error, 'notes.storageFailed'); return; }
          openedText = draft.text; saving = false; closeModalTop(true);
        } catch (e) { if (active()) report(e); }
        finally { saving = false; if (active()) refresh(); }
      };
      input.addEventListener('input', () => { draft.text = input.value; persist(); refresh(); });
      save.addEventListener('click', () => commit());
      keep.addEventListener('click', () => { if (base?.translation && confirm(I18N.t('translation.keepConfirm'))) commit(base.translation.text); });
      review.addEventListener('click', async () => {
        if (!active() || saving || generating) return;
        saving = true; refresh();
        try {
          const next = await fetchLatest(); if (!next) return;
          base = next; draft.sourceHash = next.sourceHash; draft.expectedRevision = next.translation?.revision || 0;
          loaded = true; needsReview = false; persist(); displaySaved(); I18N.bind(status, 'translation.' + (next.sourceNote ? next.status : 'removed')); I18N.bind(error, 'translation.reviewed');
        } catch (e) { if (active()) report(e); }
        finally { saving = false; if (active()) refresh(); }
      });
      generate.addEventListener('click', async () => {
        if (!active() || generating || saving || !loaded || !base?.sourceNote || needsReview) return;
        if (draft.text !== (base.translation?.text || '') && draft.text && !confirm(I18N.t('translation.replaceDraft'))) return;
        if (!confirm(I18N.t('translation.paidConfirm'))) return;
        generating = true; previewAbort = new AbortController(); refresh();
        try {
          const out = await api('POST', `/api/games/${ctx.gameId}/annotations/translation/preview`, { token: ctx.token, seat, targetLocale: 'en-US',
            sourceHash: draft.sourceHash, expectedRevision: draft.expectedRevision, confirmPaid: true }, { signal: previewAbort.signal });
          if (!active()) return;
          draft.text = out.text; persist(); I18N.bind(error, 'translation.previewReady');
        } catch (e) { if (active() && !previewAbort.signal.aborted) report(e); }
        finally { generating = false; if (active()) refresh(); }
      });
      const languageChanged = () => { if (active()) refresh(); };
      document.addEventListener('ww:languagechange', languageChanged);
      openModal(wrap, { vetoClose: () => saving || draft.text !== openedText && !confirm(I18N.t('translation.closeDraft')),
        onTeardown: () => { alive = false; previewAbort?.abort(); document.removeEventListener('ww:languagechange', languageChanged);
          Promise.resolve().then(() => { if (previousFocus?.isConnected) previousFocus.focus(); }); } });
      refresh();
      try {
        base = await fetchLatest(); if (!base) return;
        if (!restored) draft = { text: base.translation?.text || '', sourceHash: base.sourceHash, expectedRevision: base.translation?.revision || 0 };
        else needsReview = draft.sourceHash !== base.sourceHash || draft.expectedRevision !== (base.translation?.revision || 0);
        openedText = draft.text; loaded = true; displaySaved(); I18N.bind(status, 'translation.' + (base.sourceNote ? base.status : 'removed'));
        if (needsReview) I18N.bind(error, 'translation.conflict'); refresh();
      } catch (e) { if (active()) { report(e); refresh(); } }
    }

    function noteSeatEqual(a, b) {
      return JSON.stringify(a ? AM().normalizeSeatAnnotation(a) : null) === JSON.stringify(b ? AM().normalizeSeatAnnotation(b) : null);
    }

    function noteError(key, error) {
      const vars = () => ({ error: I18N.displayText(error?.message, 'common.unknownError') });
      const box = document.getElementById(errorId);
      if (box) I18N.bind(box, key, vars); else flash(I18N.t(key, vars()));
    }

    async function undoAnnotation(undo, button) {
      const ctx = annotationContext();
      if (!ctx || undo.gameId !== ctx.gameId || ctx.doc.busy || state.annoUndo !== undo) return;
      if (!noteSeatEqual(ctx.doc.seats[undo.seat], undo.after)) { flash(I18N.t('notes.undoConflict')); return; }
      ctx.doc.busy = true; button.disabled = true;
      const write = () => undo.prev
        ? api('PUT', `/api/games/${ctx.gameId}/annotations`, { token: ctx.token, expectedRevision: ctx.doc.rev, seats: { [undo.seat]: undo.prev } })
        : api('DELETE', `/api/games/${ctx.gameId}/annotations?token=${encodeURIComponent(ctx.token)}&seat=${undo.seat}&expectedRevision=${ctx.doc.rev}`);
      try {
        let result;
        try { result = await write(); } catch (e) {
          if (e.status !== 409 || !ctx.active()) throw e;
          const fresh = await api('GET', `/api/games/${ctx.gameId}/annotations?token=${encodeURIComponent(ctx.token)}`);
          if (!ctx.apply(fresh)) return;
          if (!noteSeatEqual(ctx.doc.seats[undo.seat], undo.after)) { flash(I18N.t('notes.undoConflict')); return; }
          result = await write();
        }
        if (!ctx.active()) return;
        if (state.annoUndo === undo) state.annoUndo = null;
        ctx.apply(result);
      } catch (e) { if (ctx.active()) flash(I18N.t('notes.undoFailed', { error: I18N.displayText(e.message, 'common.unknownError') })); }
      finally { ctx.doc.busy = false; if (ctx.active()) renderNotesList(); }
    }

    async function initAnnotations() {
      const ctx = annotationContext();
      if (!ctx) return;
      const gid = ctx.gameId, token = ctx.token, roles = state.meta.roles;
      // --- 迁移（NOTE-05，复审 P1-1）：逐座位合并 + 无损容纳检查；确认落盘后才清理本地 key ---
      // mergeLegacyTags 返回 { fill, pending }：pending 是候选/备注都放不下的座位 ——
      // 保留在本地 key 里待确认并弹提示，绝不静默丢弃，也绝不靠截断原备注腾位置。
      let legacy = null;
      try { legacy = window.WWGameDraft.readLegacyTags(localStorage, legacyPrefix, gid); } catch (_) {}
      if (legacy && Object.keys(legacy).length) {
        let migrated = false;
        try {
          const cur = await api('GET', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}`);
          if (!ctx.active()) return;
          const serverSeats = (cur.annotations && cur.annotations.seats) || {};
          const { fill, pending } = AM().mergeLegacyTags(serverSeats, legacy, (rid) => (roles && roles[rid]) || null);
          let rev = cur.revision;
          let seats = serverSeats;
          if (Object.keys(fill).length) {
            const put = await api('PUT', `/api/games/${gid}/annotations`, { token, expectedRevision: cur.revision, seats: fill });
            if (!ctx.active()) return;
            rev = put.revision;
            seats = put.annotations.seats || {};
          }
          if (rev < ctx.doc.rev) return;
          state.anno.rev = rev;
          state.anno.seats = seats;
          state.anno.noteDisplays = {}; // Regular GET below supplies hashes after source migration.
          state.anno.available = true;
          if (Object.keys(pending).length) {
            // 待确认：本地 key 只保留未解决的座位，下次迁移仍会尝试
            try { window.WWGameDraft.writeTags(localStorage, legacyPrefix, gid, pending); } catch (_) {}
            state.tags = pending;
            openLegacyPendingPrompt(pending);
          } else {
            window.WWGameDraft.clearTags(localStorage, legacyPrefix, gid); // 全部落盘确认后才清理
            state.tags = {};
          }
          migrated = true;
        } catch (_) { /* 迁移失败（无归属档案/离线/409）：保留本地旧格式继续显示，不阻塞对局 */ }
        if (!ctx.active()) return;
        if (!migrated) { try { state.tags = legacy; } catch (_) {} }
      }
      // --- 常规拉取 ---
      try {
        const r = await api('GET', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}`);
        if (!ctx.active()) return;
        if (r.revision < ctx.doc.rev) return;
        state.anno.rev = r.revision;
        state.anno.seats = r.annotations.seats || {};
        state.anno.noteDisplays = r.noteDisplays || {};
        state.anno.available = true;
      } catch (_) { /* 旧局无归属档案（404）：标注功能降级为旧格式本地标记，不阻塞对局 */ }
      if (!ctx.active()) return;
      state.anno.loaded = true;
      if (state.view) updateSeats(state.view); // 角标按最新标注重画
      renderNotesList(); // 笔记页（若已打开）同步可编辑列表
    }

    function openLegacyPendingPrompt(pending) {
      const ctx = annotationContext();
      if (!ctx) return;
      const seats = Object.keys(pending);
      if (!seats.length) return;
      const wrap = el('div');
      const head = el('div', 'mhead note-legacy-head');
      head.appendChild(ln('h2', null, 'notes.legacyTitle'));
      const close = lb('btn ghost small', 'common.close', 'close');
      close.addEventListener('click', closeModalTop);
      head.appendChild(close);
      const body = el('div', 'mbody');
      body.appendChild(ln('p', 'hint', 'notes.legacyHint'));
      const list = el('div', 'pm-list note-legacy-list');
      for (const seat of seats) {
        const rid = pending[seat];
        const row = el('div', 'pm-row');
        const main = el('div', 'pm-main');
        main.appendChild(ln('div', 'pm-name', 'notes.legacySeat', () => ({ seat, role: roleInfo(rid).name })));
        row.appendChild(main);
        const ops = el('div', 'pm-ops');
        const edit = lb('btn ghost small', 'notes.legacyEdit');
        edit.addEventListener('click', () => {
          if (!ctx.active()) return;
          // 编辑弹层替换本提示层（返回键一层层关，不留下已关闭的影子层）
          replaceModal();
          openTagModal(Number(seat)); // 保存成功后即并入；取消则仍留在待确认记录里
        });
        const drop = lb('btn small danger', 'notes.legacyDrop');
        drop.addEventListener('click', () => {
          if (!ctx.active() || !confirm(I18N.t('notes.legacyDropConfirm', { seat }))) return;
          let latest;
          try { latest = window.WWGameDraft.readLegacyTags(localStorage, legacyPrefix, ctx.gameId) || {}; }
          catch (_) { flash(I18N.t('notes.storageFailed')); return; }
          if (latest[seat] !== rid) { closeModalTop(); return; }
          delete latest[seat];
          let ok = false;
          try { ok = Object.keys(latest).length
            ? window.WWGameDraft.writeTags(localStorage, legacyPrefix, ctx.gameId, latest)
            : window.WWGameDraft.clearTags(localStorage, legacyPrefix, ctx.gameId); }
          catch (_) { /* Keep the pending marker when storage rejects the write. */ }
          if (!ok) { flash(I18N.t('notes.storageFailed')); return; }
          state.tags = latest;
          closeModalTop();
          if (Object.keys(latest).length) openLegacyPendingPrompt(latest);
        });
        ops.append(edit, drop);
        row.appendChild(ops);
        list.appendChild(row);
      }
      body.appendChild(list);
      wrap.append(head, body);
      openModal(wrap);
    }

    function saveAnnotations(seat, entry, options = {}) {
      const ctx = options.context || annotationContext();
      if (!ctx?.active() || ctx.doc.busy) return Promise.resolve(false);
      const gid = ctx.gameId, token = ctx.token;
      const prev = state.anno.seats[seat] ? JSON.parse(JSON.stringify(state.anno.seats[seat])) : null; // 撤销快照（§11 行11）
      ctx.doc.busy = true;
      if (options.onBusy) options.onBusy(true);
      return api('PUT', `/api/games/${gid}/annotations`, { token, expectedRevision: state.anno.rev, seats: { [seat]: entry } })
        .then((r) => {
          if (!ctx.active()) return false;
          state.annoUndo = { gameId: gid, seat, prev, after: r.annotations.seats[seat] || null };
          ctx.apply(r);
          if (options.onSaved) options.onSaved();
          return true;
        })
        .catch((e) => {
          if (!ctx.active()) return false;
          if (e.status === 409 && !options.attempt) {
            // 并发冲突：另一窗口更新过。给"载入最新并保留我这份"的人工合并路径，绝不静默覆盖。
            const keep = entry; // 本地正在编辑的这份
            const box = el('div');
            const title = ln('h3', 'mtitle note-conflict-title', 'notes.conflictTitle');
            box.appendChild(title);
            const body = el('div', 'mbody'); body.appendChild(ln('p', 'hint', 'notes.conflictHint'));
            const previewBox = el('div', 'note-conflict-preview'); body.appendChild(previewBox);
            const errorLine = el('p', 'hint'); errorLine.setAttribute('role', 'status'); body.appendChild(errorLine); box.appendChild(body);
            const br = el('div', 'btnrow note-conflict-actions');
            const current = () => ctx.active() && title.isConnected;
            let resolving = false, reviewed = null;
            const lock = value => { resolving = value; merge.disabled = value; discard.disabled = value; };
            const showPreview = (key, value) => {
              const part = el('section'); part.appendChild(ln('h4', null, key));
              part.appendChild(ln('p', 'hint', 'profile.text', () => ({ text: `${I18N.t(`notes.lean.${value?.leaning || 'neutral'}`)} · ${I18N.t(`notes.conf.${value?.confidence || 'low'}`)}` })));
              part.appendChild(ln('p', 'hint', 'notes.guess', () => ({ roles: value?.candidateRoleIds?.length ? value.candidateRoleIds.map(id => roleInfo(id).name).join(' / ') : I18N.t('notes.noGuess') })));
              if (value?.claimedRoleId) part.appendChild(ln('p', 'hint', 'notes.claim', () => ({ role: roleInfo(value.claimedRoleId).name })));
              part.appendChild(ln('p', 'hint', 'profile.text', () => ({ text: value?.note ? window.WWGameLocale.sourceText(value.note, I18N.getLocale()) : I18N.t('notes.noNote') })));
              return part;
            };
            const merge = lb('btn primary', 'notes.reviewLatest');
            merge.addEventListener('click', async () => {
              if (!current() || resolving) return;
              lock(true);
              try {
                const r = await api('GET', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}`);
                if (!current()) return;
                const latest = r.annotations.seats[seat] || null;
                if (!reviewed || !noteSeatEqual(reviewed.seat, latest)) {
                  if (reviewed) I18N.bind(errorLine, 'notes.previewUpdated');
                  reviewed = { seat: latest ? JSON.parse(JSON.stringify(latest)) : null };
                  previewBox.replaceChildren(showPreview('notes.savedPreview', latest), showPreview('notes.yourPreview', keep));
                  bindButton(merge, 'notes.useMine'); return;
                }
                if (!ctx.apply(r)) return;
                closeModalTop();
                await saveAnnotations(seat, keep, { ...options, context: ctx, attempt: 1 });
              } catch (_) { if (current()) I18N.bind(errorLine, 'notes.mergeFailed'); }
              finally { lock(false); }
            });
            const discard = lb('btn ghost', 'notes.keepSaved');
            discard.addEventListener('click', async () => {
              if (!current() || resolving) return;
              lock(true);
              try {
                const r = await api('GET', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}`);
                if (!current()) return;
                if (!ctx.apply(r)) return;
                closeModalTop();
                if (options.onDiscard) options.onDiscard();
              } catch (_) { if (current()) I18N.bind(errorLine, 'notes.mergeFailed'); }
              finally { lock(false); }
            });
            const cancel = lb('btn ghost', 'common.cancel'); cancel.addEventListener('click', closeModalTop);
            br.append(merge, discard, cancel);
            box.appendChild(br);
            openModal(box);
          } else {
            // 其它失败：底部弹层不关，草稿保留在输入框，把错误写在弹层里
            noteError('notes.saveFailed', e);
          }
          return false;
        }).finally(() => { ctx.doc.busy = false; if (ctx.active()) { if (options.onBusy) options.onBusy(false); renderNotesList(); } });
    }

    function clearSeatAnnotation(seat) {
      const ctx = annotationContext();
      if (!ctx?.active() || ctx.doc.busy) return Promise.resolve(false);
      const gid = ctx.gameId, token = ctx.token;
      const prev = state.anno.seats[seat] ? JSON.parse(JSON.stringify(state.anno.seats[seat])) : null;
      ctx.doc.busy = true;
      const del = () => api('DELETE', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}&seat=${seat}&expectedRevision=${state.anno.rev}`);
      return del()
        .catch((e) => {
          if (e.status !== 409) throw e;
          if (!ctx.active()) return null;
          return api('GET', `/api/games/${gid}/annotations?token=${encodeURIComponent(token)}`).then((fresh) => {
            if (!ctx.apply(fresh)) return null;
            if (!noteSeatEqual(ctx.doc.seats[seat], prev)) { noteError('notes.clearConflict'); return null; }
            return del();
          });
        })
        .then((r) => {
          if (!r || !ctx.active()) return false;
          state.annoUndo = { gameId: gid, seat, prev, after: null };
          ctx.apply(r);
          return true;
        })
        .catch((e) => {
          if (ctx.active()) noteError('notes.clearFailed', e);
          return false;
        }).finally(() => { ctx.doc.busy = false; if (ctx.active()) renderNotesList(); });
    }

    function acknowledgeLegacyAnnotation(ctx, seat, entry) {
      if (!ctx.active()) return;
      const rid = state.tags?.[seat];
      if (!rid) return;
      if (!(entry.candidateRoleIds || []).includes(rid) && entry.claimedRoleId !== rid) { flash(I18N.t('notes.legacyKept')); return; }
      let latest;
      try { latest = window.WWGameDraft.readLegacyTags(localStorage, legacyPrefix, ctx.gameId); }
      catch (_) { flash(I18N.t('notes.storageFailed')); return; }
      if (!latest || latest[seat] !== rid) return;
      delete latest[seat];
      let ok = false;
      try { ok = Object.keys(latest).length
        ? window.WWGameDraft.writeTags(localStorage, legacyPrefix, ctx.gameId, latest)
        : window.WWGameDraft.clearTags(localStorage, legacyPrefix, ctx.gameId); }
      catch (_) { /* Saved annotation stays intact; pending marker is not discarded. */ }
      if (ok) state.tags = latest; else flash(I18N.t('notes.storageFailed'));
    }

    function openTagModal(seat) {
      const v = state.view;
      if (!state.anno?.loaded) { flash(I18N.t('notes.loading')); return; }
      // 无归属档案的旧局（服务端 404）：退回旧版本地标记，保持可用可读（NOTE-05）
      if (!state.anno || !state.anno.available) return openLegacyTagModal(seat);
      const A_ = AM();
      if (!A_) return openLegacyTagModal(seat); // 共享模型未加载（离线缓存旧包）时的兜底
      const cur = state.anno.seats[seat] || {};
      const ctx = annotationContext(), legacyRole = state.tags?.[seat];
      const blank = () => ({
        leaning: cur.leaning || 'neutral',
        candidateRoleIds: [...(cur.candidateRoleIds || [])],
        claimedRoleId: cur.claimedRoleId || null,
        confidence: cur.confidence || 'low',
        note: cur.note || '',
        evidenceSeq: cur.evidenceSeq || null,
        day: cur.day || (v ? v.day : null),
        phase: cur.phase || (v ? v.phase : null),
      });
      const draft = blank();

      // §9.3 :302 笔记草稿按 **owner + gameId + seat** 保存（**不按当前浏览档案归属**）：
      // 打开时先看看这个座位有没有上次没提交的草稿 —— 切到别的档案看一眼战绩再回来，内容必须还在。
      // ⚠ Capture the host draft hook's owner/game address before asynchronous work; never rebind a pending save to the current player.
      const hook = state.noteDraftHook?.bindTo ? state.noteDraftHook.bindTo(seat) : state.noteDraftHook || null;
      const savedDraft = hook ? hook.load(seat) : null;
      if (savedDraft && typeof savedDraft === 'object') {
        Object.assign(draft, A_.normalizeSeatAnnotation({ ...draft, ...savedDraft }));
      }
      const roles = [...new Set([...possibleRolesFor(v, seat), ...(draft.candidateRoleIds || []), ...(legacyRole ? [legacyRole] : [])])];
      /**
       * dirty 的基准是**打开这一刻（含草稿恢复之后）的样子**，不是"服务端已保存的值"。
       * 为什么（两件事都要成立）：
       *   · 恢复出来的草稿**不会**被当成"未保存的修改"：否则每次打开一个还有草稿的座位，
       *     点 X/遮罩/取消都会弹"有未保存的修改，确定放弃？"——而关掉弹层并不会删掉草稿，
       *     这个对话框纯属噪音，还会在 ui-check 里把页面挡住（那里没有原生对话框的自动处理器）；
       *   · **在本次打开里真改过** ⇒ 照样判 dirty（下面的既有用例钉的就是这一条）。
       * 二者都不损失数据：草稿只在"保存成功"或"显式清除"时才删。
       */
      const openedAs = JSON.stringify(draft);
      const dirty = () => JSON.stringify(draft) !== openedAs;
      /** 草稿变更即落**会话存储**（切档/关弹层都不销毁它；保存成功或显式清除才删） */
      let editorActive = true, busy = false;
      const persist = () => { if (editorActive && ctx.active() && hook && hook.save(seat, draft) === false) I18N.bind(err, 'notes.storageFailed'); };

      const body = el('div');
      const player = v.players.find((p) => p.seat === seat) || {};
      const pname = player.name || '';
      const intro = ln('p', 'hint', 'notes.intro', () => ({ name: window.WWGameLocale.seatName(seat, pname, I18N.getLocale(), player.englishName) }));
      body.appendChild(intro);
      if (legacyRole) body.appendChild(ln('p', 'hint note-legacy-hint', 'notes.legacyInEditor', () => ({ role: roleInfo(legacyRole).name })));

      // ① 倾向 + ② 把握
      body.appendChild(ln('h4', null, 'notes.leanTitle'));
      const leanRow = el('div', 'chip-row');
      for (const lv of A_.LEANINGS) {
        const c = lb('chip' + (draft.leaning === lv ? ' sel' : ''), `notes.lean.${lv}`);
        c.type = 'button';
        c.setAttribute('aria-pressed', String(draft.leaning === lv));
        c.addEventListener('click', () => { draft.leaning = lv; [...leanRow.children].forEach((x) => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); }); c.classList.add('sel'); c.setAttribute('aria-pressed', 'true'); });
        leanRow.appendChild(c);
      }
      body.appendChild(leanRow);
      const confRow = el('div', 'chip-row');
      for (const cv of ['low', 'medium', 'high']) {
        const c = lb('chip' + (draft.confidence === cv ? ' sel' : ''), `notes.conf.${cv}`);
        c.type = 'button';
        c.setAttribute('aria-pressed', String(draft.confidence === cv));
        c.addEventListener('click', () => { draft.confidence = cv; [...confRow.children].forEach((x) => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); }); c.classList.add('sel'); c.setAttribute('aria-pressed', 'true'); });
        confRow.appendChild(c);
      }
      body.appendChild(confRow);

      // ③ 候选身份（≤3）：只列"仍可能"的身份；再点一次取消
      body.appendChild(ln('h4', null, 'notes.candidates', { n: A_.MAX_CANDIDATES }));
      const candRow = el('div', 'chip-row');
      for (const rid of roles) {
        const r = roleInfo(rid);
        const sel = () => draft.candidateRoleIds.includes(rid);
        const c = ln('button', 'chip' + (sel() ? ' sel' : ''), 'profile.text', () => ({ text: `${r.emoji || ''} ${roleInfo(rid).name}`.trim() }));
        c.type = 'button';
        c.setAttribute('aria-pressed', String(sel()));
        c.addEventListener('click', () => {
          if (sel()) draft.candidateRoleIds = draft.candidateRoleIds.filter((x) => x !== rid);
          else { if (draft.candidateRoleIds.length >= A_.MAX_CANDIDATES) { I18N.bind(err, 'notes.candidateFull'); return; } draft.candidateRoleIds.push(rid); }
          c.classList.toggle('sel');
          c.setAttribute('aria-pressed', String(sel()));
        });
        candRow.appendChild(c);
      }
      body.appendChild(candRow);

      // ④ 自称身份（TA 声称的，不等于你信的）。AC-07：列出全板子角色（可记录对跳），不按候选池过滤
      body.appendChild(ln('h4', null, 'notes.claimTitle'));
      const claimSel = el('select');
      I18N.bind(claimSel, 'notes.claimTitle', null, 'aria-label');
      claimSel.appendChild(ln('option', null, 'notes.noClaim')).value = '';
      for (const rid of [...new Set([...Object.keys(v.board || {}).filter((id) => v.board[id] > 0), draft.claimedRoleId])]) {
        const r = state.meta.roles[rid];
        if (!r) continue;
        claimSel.appendChild(ln('option', null, 'profile.text', () => ({ text: `${r.emoji || ''} ${roleInfo(rid).name}`.trim() }))).value = rid;
      }
      claimSel.value = draft.claimedRoleId || '';
      claimSel.addEventListener('change', () => { draft.claimedRoleId = claimSel.value || null; });
      body.appendChild(claimSel);

      // ⑤ 笔记正文 + 依据出处（事件序号）
      const noteL = el('label');
      noteL.appendChild(ln('span', null, 'notes.noteLabel', { n: A_.MAX_NOTE }));
      const noteI = el('textarea');
      noteI.maxLength = A_.MAX_NOTE;
      noteI.rows = 3;
      noteI.value = draft.note || '';
      noteI.addEventListener('input', () => { draft.note = noteI.value; refreshNoteField(); });
      noteL.appendChild(noteI);
      body.appendChild(noteL);
      const originalHint = ln('p', 'hint', 'notes.originalOnly');
      const translate = lb('btn ghost', 'translation.edit');
      const translateHint = ln('p', 'hint', 'translation.saveOriginalFirst');
      translate.addEventListener('click', () => { if (draft.note === (cur.note || '')) openNoteTranslation(seat); });
      const editOriginal = lb('btn ghost', 'notes.editChinese');
      editOriginal.addEventListener('click', () => { I18N.setLang('zh-CN'); window.WWIcons.mount(document); });
      body.append(originalHint, editOriginal, translate, translateHint);
      const refreshNoteField = () => {
        const originalOnly = I18N.getLang() === 'en' && /\p{Script=Han}/u.test(draft.note);
        const value = originalOnly ? '' : draft.note;
        if (noteI.value !== value) noteI.value = value;
        noteI.readOnly = originalOnly;
        noteI.placeholder = I18N.t(originalOnly ? 'notes.originalPlaceholder' : 'notes.placeholder');
        originalHint.hidden = !originalOnly; editOriginal.hidden = !originalOnly;
        const display = ctx.doc.noteDisplays?.[seat];
        if (originalOnly && display?.status === 'current' && display.sourceNote === draft.note) {
          I18N.bind(originalHint, 'translation.originalKept'); noteI.placeholder = I18N.t('translation.originalPlaceholder');
        } else I18N.bind(originalHint, 'notes.originalOnly');
        translate.hidden = !/\p{Script=Han}/u.test(cur.note || ''); translate.disabled = draft.note !== (cur.note || '');
        translateHint.hidden = translate.hidden || !translate.disabled;
      };
      refreshNoteField();
      const languageChanged = () => { if (editorActive) refreshNoteField(); };
      document.addEventListener('ww:languagechange', languageChanged);
      document.addEventListener('ww:notedisplaychange', languageChanged);
      const evL = el('label');
      evL.appendChild(ln('span', null, 'notes.evidence'));
      const evI = el('input');
      evI.type = 'number';
      evI.min = '1';
      evI.value = draft.evidenceSeq || '';
      evI.addEventListener('input', () => { draft.evidenceSeq = evI.value ? Number(evI.value) : null; });
      evL.appendChild(evI);
      body.appendChild(evL);

      const err = el('p', 'hint'); err.style.color = '#ff8080'; err.id = errorId; err.setAttribute('role', 'status');
      body.appendChild(err);

      const foot = el('div', 'btnrow note-editor-actions');
      // X / 遮罩 / 取消 / 系统返回键都先过同一道 veto：有未保存修改必须显式确认，不静默丢草稿
      const vetoClose = () => { if (busy) { I18N.bind(err, 'notes.busy'); return true; } return dirty() && !confirm(I18N.t('notes.closeDraft')); };
      const cancel = lb('btn ghost', 'common.cancel');
      cancel.addEventListener('click', () => { if (!vetoClose()) closeSheet(); });
      foot.appendChild(cancel);
      const setBusy = (value, key) => {
        busy = value;
        for (const control of [...body.querySelectorAll('button,input,textarea,select'), ...foot.querySelectorAll('button')]) control.disabled = value;
        bindButton(save, value ? key : 'notes.save');
        if (!value) refreshNoteField();
      };
      const finish = () => { if (editorActive && ctx.active()) { if (hook) hook.clear(seat); closeSheet(); } };
      const save = lb('btn primary', 'notes.save');
      save.addEventListener('click', async () => {
        if (!editorActive || busy || !ctx.active()) return;
        const entry = A_.normalizeSeatAnnotation({
          leaning: draft.leaning,
          candidateRoleIds: draft.candidateRoleIds,
          claimedRoleId: draft.claimedRoleId,
          confidence: draft.confidence,
          note: draft.note,
          evidenceSeq: evI.value ? Number(evI.value) : null,
          day: draft.day, phase: draft.phase,
        });
        setBusy(true, 'notes.saving');
        await saveAnnotations(seat, entry, { onBusy: value => { if (editorActive) setBusy(value, 'notes.saving'); },
          onSaved: () => { acknowledgeLegacyAnnotation(ctx, seat, entry); finish(); }, onDiscard: finish });
        if (editorActive) setBusy(false);
      });
      foot.appendChild(save);
      if (cur && ((cur.leaning || 'neutral') !== 'neutral' || (cur.candidateRoleIds || []).length || cur.claimedRoleId || cur.note)) {
        foot.classList.add('with-clear');
        const clr = lb('btn danger', 'notes.clear');
        clr.addEventListener('click', async () => {
          if (!editorActive || busy || !ctx.active()) return;
          setBusy(true, 'notes.clearing');
          // FIX-07：真正删除（DELETE），不是写一份空标注 —— 否则座位键留在 doc.seats 里，计数只增不减
          const okFlag = await clearSeatAnnotation(seat);
          if (okFlag) finish();
          else if (editorActive) setBusy(false);
        });
        foot.appendChild(clr);
      }
      openSheet(I18N.t('notes.title', { seat }), body, foot, { vetoClose, icon: 'notes', titleKey: 'notes.title', titleVars: { seat },
        onTeardown: () => { editorActive = false; document.removeEventListener('ww:languagechange', languageChanged); document.removeEventListener('ww:notedisplaychange', languageChanged); } });
      // 草稿落盘用**事件委托**挂一次：弹层里几十个控件（倾向/把握/候选/自称/正文/依据）逐个挂必然漏，
      // 漏掉的那个字段在切档或换座位时就串了。各控件自己的监听器先跑，冒泡到这里时 draft 已经是最新的。
      // ⚠ 挂在**本弹层的 body 上**（不是 #m-sheet 根节点）：弹层根节点的 innerHTML 每次重开都被清空，
      //   但挂在根节点上的监听器会跨弹层活下来 —— 那样已关闭弹层的旧 draft 会在下一层被"复活"再写回去。
      body.addEventListener('input', persist);
      body.addEventListener('change', persist);
      body.addEventListener('click', persist);
      // §5.2 登记给切档守卫：本窗口有未保存笔记 ⇒ 切档先确认。
      // 必须在 openSheet **之后**登记 —— 打开/换页都会清掉上一层的 dirty 引用。
      state.noteDirty = dirty;
    }

    function openLegacyTagModal(seat) {
      const v = state.view;
      const ctx = annotationContext();
      if (!ctx) return;
      const wrap = el('div');
      const head = el('div', 'mhead');
      head.appendChild(ln('h2', null, 'notes.legacyLocalTitle', { seat }));
      const close = lb('btn ghost small', 'common.close', 'close');
      close.addEventListener('click', closeModalTop);
      head.appendChild(close);
      const body = el('div', 'mbody');
      body.appendChild(ln('p', 'hint', 'notes.legacyLocalHint'));
      const chips = el('div', 'chip-row');
      for (const rid of possibleRolesFor(v, seat)) {
        const r = roleInfo(rid);
        const c = ln('button', 'chip' + (state.tags[seat] === rid ? ' sel' : ''), 'profile.text', () => ({ text: `${r.emoji || ''} ${roleInfo(rid).name}`.trim() }));
        c.addEventListener('click', () => {
          if (!ctx.active()) return;
          const before = { ...state.tags }; state.tags[seat] = rid;
          if (!saveTags()) { state.tags = before; flash(I18N.t('notes.storageFailed')); return; }
          closeModalTop(); updateSeats(state.view);
        });
        chips.appendChild(c);
      }
      body.appendChild(chips);
      if (state.tags[seat]) {
        const clr = lb('btn danger', 'notes.legacyClear');
        clr.style.marginTop = '12px';
        clr.addEventListener('click', () => {
          if (!ctx.active()) return;
          const before = { ...state.tags }; delete state.tags[seat];
          if (!saveTags()) { state.tags = before; flash(I18N.t('notes.storageFailed')); return; }
          closeModalTop(); updateSeats(state.view);
        });
        body.appendChild(clr);
      }
      wrap.append(head, body);
      openModal(wrap);
    }

    return { context: annotationContext, displayText: noteDisplayText, openTranslation: openNoteTranslation, seatEqual: noteSeatEqual, noteError: noteError, undo: undoAnnotation, init: initAnnotations, openLegacyPending: openLegacyPendingPrompt, save: saveAnnotations, clear: clearSeatAnnotation, acknowledgeLegacy: acknowledgeLegacyAnnotation, openEditor: openTagModal, openLegacyEditor: openLegacyTagModal };
  }
  const api = { create, knownRole };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WWPrivateNotesUI = api;
})(typeof window !== 'undefined' ? window : globalThis);
