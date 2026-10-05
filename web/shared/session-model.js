/** Both clients use server ownership and the same resume transaction. No UI or storage side effects. */
'use strict';
(function (root) {
  function sessionError(code, message) { return Object.assign(new Error(message), { errorCode: code }); }
  function canResume(row) {
    return !!row && !row.finished && row.started && (row.inMemory || row.resumable);
  }
  function canStart(row) {
    return !!row && row.started === false && !row.finished && (row.inMemory === true || row.resumable === true);
  }
  function findOwned(rows, profileId) {
    return profileId ? (rows || []).find((r) => r.ownerProfileId === profileId && (canResume(r) || canStart(r))) || null : null;
  }
  function withView(handle, view) {
    // A legacy match is Chinese; never inherit a stale handle or current UI preference.
    const contentLocale = view.contentLocale === undefined ? 'zh-CN' : view.contentLocale;
    if (contentLocale !== 'zh-CN' && contentLocale !== 'en-US') {
      throw sessionError('CONTENT_LOCALE_INVALID', '不支持的对局语言');
    }
    return { ...handle, ownerProfileId: view.ownerProfileId || null, ownerNickname: view.ownerNickname || null,
      ownerEnglishName: view.ownerEnglishName || '',
      contentLocale,
      mock: view.mock === undefined ? !!handle.mock : !!view.mock,
      mySeat: view.me ? view.me.seat : handle.mySeat };
  }
  async function inspectRecovery(api, handle) {
    if (!handle?.gameId) return null;
    const v = await api('GET', `/api/games/${handle.gameId}/session?token=${encodeURIComponent(handle.playerToken || handle.godToken || '')}`);
    if (v.gameId !== handle.gameId || !v.started || v.finished || !v.inMemory && !v.resumable) return null;
    if (v.inMemory && v.tokenValid !== false) return null;
    return { handle: withView(handle, v), kind: v.inMemory ? 'permission' : 'disk' };
  }
  async function prepare(api, handle, profileId, confirmOwner, options = {}) {
    const current = () => !options.isCurrent || options.isCurrent();
    const guardedApi = async (...args) => {
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      const response = await api(...args);
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      return response;
    };
    if (!current()) return null;
    let next = { ...handle };
    if (!next.playerToken && !next.godToken) {
      const t = await guardedApi('GET', `/api/games/${next.gameId}/tokens`);
      next = { ...next, playerToken: t.player, godToken: t.god };
    }
    const v = await guardedApi('GET', `/api/games/${next.gameId}/session?token=${encodeURIComponent(next.playerToken || next.godToken)}`);
    if (v.finished || !v.started) throw sessionError('SESSION_NOT_ACTIVE', '该对局已结束或尚未开始');
    next = withView(next, v); // Legacy/stale handles never override authoritative ownership.
    if (next.ownerProfileId && next.ownerProfileId !== profileId && !await confirmOwner(next)) return null;
    if (!current()) return null;
    if (v.tokenValid === false) {
      // 另一窗口已从磁盘恢复并轮换令牌；只允许有管理会话的客户端找回。
      const t = await guardedApi('GET', `/api/games/${next.gameId}/tokens`);
      next = { ...next, playerToken: t.player, godToken: t.god };
    }
    if (!v.inMemory) {
      const r = await guardedApi('POST', `/api/games/${next.gameId}/resume`, { token: next.playerToken || next.godToken });
      next = { ...next, gameId: r.gameId, playerToken: r.playerToken, godToken: r.godToken };
      if (r.contentLocale !== undefined) next = withView(next, { ...v, contentLocale: r.contentLocale });
    }
    return next;
  }
  /** Explicit Continue for a known, created-but-unstarted game; never creates a game. */
  async function prepareStart(api, handle, profileId, confirmOwner, options = {}) {
    const current = () => !options.isCurrent || options.isCurrent();
    const guardedApi = async (...args) => {
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      const response = await api(...args);
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      return response;
    };
    let next = { ...handle };
    if (!current()) return null;
    if (!next.godToken) {
      const tokens = await api('GET', `/api/games/${next.gameId}/tokens`);
      if (!current()) return null;
      next = { ...next, playerToken: tokens.player, godToken: tokens.god };
    }
    const session = await api('GET', `/api/games/${next.gameId}/session?token=${encodeURIComponent(next.godToken)}`);
    if (!current()) return null;
    if (session.finished) throw sessionError('SESSION_FINISHED', '该对局已结束');
    next = withView(next, session);
    if (next.ownerProfileId && next.ownerProfileId !== profileId && !await confirmOwner(next)) return null;
    if (!current()) return null;
    if (session.started) {
      return prepare(guardedApi, next, next.ownerProfileId, () => true);
    }
    if (!canStart(session)) throw sessionError('SESSION_NOT_STARTABLE', '尚未开始的对局已不在内存中，无法继续');
    if (session.tokenValid === false) {
      const tokens = await api('GET', `/api/games/${next.gameId}/tokens`);
      if (!current()) return null;
      next = { ...next, playerToken: tokens.player, godToken: tokens.god };
    }
    if (!session.inMemory) {
      const restored = await api('POST', `/api/games/${next.gameId}/resume`, { token: next.playerToken || next.godToken });
      if (!current()) return null;
      next = { ...next, gameId: restored.gameId, playerToken: restored.playerToken, godToken: restored.godToken };
      if (restored.started) return prepare(guardedApi, next, next.ownerProfileId, () => true);
    }
    if (options.beforeStart) await options.beforeStart(next);
    if (!current()) return null;
    try { await api('POST', `/api/games/${next.gameId}/start`, { token: next.godToken }); }
    catch (error) {
      // Another window may have started it, or the start response may also be lost.
      const after = await api('GET', `/api/games/${next.gameId}/session?token=${encodeURIComponent(next.godToken)}`);
      if (!current()) return null;
      if (!after.started || after.finished) throw error;
    }
    return current() ? next : null;
  }
  /** Explicit paused recovery. One POST per call; ambiguous replies are reconciled using reads only. */
  async function preparePaused(api, handle, profileId, confirmOwner, options = {}) {
    const current = () => !options.isCurrent || options.isCurrent();
    const guarded = async (...args) => {
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      const result = await api(...args);
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      return result;
    };
    let next = { ...handle }, owner, beforeEpoch = null;
    const validate = v => {
      if (v?.gameId !== handle.gameId || owner !== undefined && (v.ownerProfileId || null) !== owner) {
        throw sessionError('SESSION_RESUME_INVALID', 'Recovery context changed');
      }
    };
    async function readSession() {
      if (!next.playerToken && !next.godToken) {
        const tokens = await guarded('GET', `/api/games/${next.gameId}/tokens`);
        next = { ...next, playerToken: tokens.player, godToken: tokens.god };
      }
      if (typeof (next.playerToken || next.godToken) !== 'string' || !(next.playerToken || next.godToken)) {
        throw sessionError('SESSION_RESUME_INVALID', 'Current session unavailable');
      }
      let v = await guarded('GET', `/api/games/${next.gameId}/session?token=${encodeURIComponent(next.playerToken || next.godToken)}`);
      validate(v);
      if (v.tokenValid === false) {
        const tokens = await guarded('GET', `/api/games/${next.gameId}/tokens`);
        next = { ...next, playerToken: tokens.player, godToken: tokens.god };
        if (typeof (next.playerToken || next.godToken) !== 'string' || !(next.playerToken || next.godToken)) {
          throw sessionError('SESSION_RESUME_INVALID', 'Current session unavailable');
        }
        v = await guarded('GET', `/api/games/${next.gameId}/session?token=${encodeURIComponent(next.playerToken || next.godToken)}`);
        validate(v);
        if (v.tokenValid === false) throw sessionError('SESSION_RESUME_INVALID', 'Current session unavailable');
      }
      next = withView(next, v); return v;
    }
    async function readView(v) {
      if (!v.inMemory) return v;
      const full = await guarded('GET', `/api/games/${next.gameId}/view?token=${encodeURIComponent(next.playerToken || next.godToken)}&after=0`);
      validate(full);
      if (!full.observation || typeof full.observation.epoch !== 'string' || !full.observation.epoch) {
        throw sessionError('SESSION_RESUME_INVALID', 'Runtime verification unavailable');
      }
      return full;
    }
    let v = await readSession(); owner = next.ownerProfileId;
    if (owner && owner !== profileId && !await confirmOwner?.(next)) return null;
    if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
    if (!v.started && !v.finished) throw sessionError('SESSION_NOT_ACTIVE', 'This match has not started');
    if (v.finished || v.inMemory && !v.paused) return { handle: next, outcome: v.finished ? 'finished' : 'observed' };
    v = await readView(v);
    if (v.finished || v.inMemory && !v.paused) return { handle: next, outcome: v.finished ? 'finished' : 'observed' };
    if (options.checkOnly) return { handle: next, outcome: 'paused' };
    if (options.beforeResume && !await options.beforeResume(next)) return null;
    if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
    beforeEpoch = v.observation?.epoch || null;
    try {
      const receipt = await guarded('POST', `/api/games/${next.gameId}/resume`, {
        token: next.playerToken || next.godToken, ...(beforeEpoch ? { expectedEpoch: beforeEpoch } : {}),
      });
      if (receipt.gameId !== handle.gameId || !receipt.playerToken || !receipt.godToken) {
        throw sessionError('SESSION_RESUME_INVALID', 'Recovery response unavailable');
      }
      next = { ...next, playerToken: receipt.playerToken, godToken: receipt.godToken };
      if (receipt.contentLocale !== undefined) next = withView(next, { ...v, contentLocale: receipt.contentLocale });
      return { handle: next, outcome: 'continued' };
    } catch (error) {
      if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled');
      if (error.status && error.status < 500 && error.status !== 409) throw error;
      try {
        const after = await readView(await readSession());
        if (after.finished || after.inMemory && (!after.paused || beforeEpoch && after.observation?.epoch !== beforeEpoch)) {
          return { handle: next, outcome: after.finished ? 'finished' : 'observed' };
        }
      } catch (_) { if (!current()) throw sessionError('SESSION_CANCELLED', 'Recovery cancelled'); }
      throw Object.assign(sessionError('SESSION_RESUME_UNCERTAIN', 'Recovery status unconfirmed; check status before retrying'), { resumeEpoch: beforeEpoch });
    }
  }
  const model = { canResume, canStart, findOwned, withView, inspectRecovery, prepare, prepareStart, preparePaused };
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  else root.SessionModel = model;
})(typeof window === 'undefined' ? globalThis : window);
