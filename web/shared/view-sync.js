/** Single-flight match reads, ordered frames, and uncertain-action protection. No retries or storage. */
'use strict';
(function (root) {
  function create({ getContext, getReadContext = getContext, onStatus = () => {} }) {
    let epoch = 0, readEpoch = 0, key = null, active = null, write = null, needsSync = false, actionUncertain = false;
    const channels = new Map();
    const contextKey = () => JSON.stringify(getContext());
    const problem = code => Object.assign(new Error(code), { errorCode: code, local: true });
    function invalidate() {
      epoch++; key = null; channels.clear(); needsSync = false; actionUncertain = false; write = null;
      cancelReads();
      onStatus({ kind: 'ready' });
    }
    // Reconnecting the same match must not unlock an in-flight action or erase its input.
    function cancelReads() {
      readEpoch++;
      if (active) { active.controller.abort(); active = null; }
      if (needsSync) onStatus({ kind: 'unconfirmed' });
    }
    function capture() {
      const next = contextKey();
      if (key !== next) { invalidate(); key = next; }
      return Object.freeze({ epoch, key, gameId: getContext().gameId, viewEpoch: channel('player').observation?.epoch || null });
    }
    const current = ticket => !!ticket && ticket.epoch === epoch && ticket.key === key && key === contextKey();
    const captureRead = () => Object.freeze({ ...capture(), readEpoch, readKey: JSON.stringify(getReadContext()) });
    const currentRead = ticket => current(ticket) && ticket.readEpoch === readEpoch && ticket.readKey === JSON.stringify(getReadContext());
    function requireSync(ticket) {
      if (!current(ticket)) return false;
      // A read begun before the uncertain write is not a confirmation of that write.
      if (active) { active.controller.abort(); active = null; }
      needsSync = true; actionUncertain = true; onStatus({ kind: 'unconfirmed' }); return true;
    }
    function channel(kind) {
      if (!channels.has(kind)) channels.set(kind, { counter: 0, observation: null });
      return channels.get(kind);
    }
    const validObservation = o => !!o && typeof o.epoch === 'string' && !!o.epoch && Number.isSafeInteger(o.revision) && o.revision > 0;
    function epochChanged(ticket, kind, view) {
      return current(ticket) && view?.gameId === ticket.gameId && validObservation(view.observation)
        && !!channel(kind).observation && channel(kind).observation.epoch !== view.observation.epoch;
    }
    function requireEpochSync(ticket) {
      if (!current(ticket)) return false;
      if (active) { active.controller.abort(); active = null; }
      needsSync = true; onStatus({ kind: 'checking' }); return true;
    }
    function applyOrdered(ticket, kind, view, apply, baseline, rebase = false) {
      if (!current(ticket) || !view || view.gameId !== ticket.gameId) return false;
      const c = channel(kind), observation = view.observation;
      if (c.ownerProfileId !== undefined && view.ownerProfileId !== c.ownerProfileId) return false;
      if (observation !== undefined) {
        if (!validObservation(observation)) return false;
        if (c.observation && (c.observation.epoch !== observation.epoch
          ? !rebase || baseline !== c.counter || observation.fullHistory !== true
          : c.observation.revision >= observation.revision)) return false;
      } else if (c.observation || baseline !== undefined && baseline !== c.counter) {
        // Old servers have no ordering field. A read begun before a push cannot replace that push.
        return false;
      }
      apply(view);
      if (!current(ticket)) return false;
      c.counter++; if (observation) c.observation = { ...observation };
      if (Object.hasOwn(view, 'ownerProfileId')) c.ownerProfileId = view.ownerProfileId;
      if (kind === 'player' && !actionUncertain && !rebase) { needsSync = false; onStatus({ kind: 'ready' }); }
      return true;
    }
    // Pushes can never authorize a new runtime epoch. Only a current, full HTTP read can.
    function accept(ticket, kind, view, apply, baseline) { return applyOrdered(ticket, kind, view, apply, baseline); }
    function read({ load, apply, onRebase = () => {}, onRebaseDone = () => {}, fresh = false }) {
      const ticket = captureRead();
      if (!ticket.gameId) return Promise.resolve({ ok: false, stale: true });
      if (active && currentRead(active.ticket) && !fresh) return active.promise;
      if (active) { active.controller.abort(); active = null; }
      const controller = new root.AbortController();
      const operation = { ticket, controller, promise: null };
      const base = { player: channel('player').counter, god: channel('god').counter };
      if (fresh || needsSync) onStatus({ kind: 'checking' });
      // Assign the single-flight operation before any load, including synchronous adapters.
      active = operation;
      operation.promise = Promise.resolve().then(async () => {
        let applicationFailed = false, rebaseRequested = false, beforeRebase;
        try {
          if (!currentRead(ticket) || active !== operation || controller.signal.aborted) return { ok: false, stale: true };
          const isCurrent = () => currentRead(ticket) && active === operation && !controller.signal.aborted;
          let views = await load(controller.signal, isCurrent, { full: false });
          if (!currentRead(ticket) || active !== operation || controller.signal.aborted) return { ok: false, stale: true };
          let rebased = [];
          if (['player', 'god'].some(kind => views?.[kind] && epochChanged(ticket, kind, views[kind]))) {
            rebaseRequested = true;
            needsSync = true; onStatus({ kind: 'checking' });
            views = await load(controller.signal, isCurrent, { full: true });
            if (!isCurrent()) return { ok: false, stale: true };
            const kinds = ['player', 'god'].filter(kind => views?.[kind]);
            if (!views?.player || kinds.some(kind => views[kind].gameId !== ticket.gameId
              || !validObservation(views[kind].observation) || views[kind].observation.fullHistory !== true
              || !Array.isArray(views[kind].events) || views[kind].publicDisplaysMode === 'merge' || views[kind].privateDisplaysMode === 'merge')
              || kinds.some(kind => channel(kind).ownerProfileId !== undefined && channel(kind).ownerProfileId !== views[kind].ownerProfileId)
              || views.god && (views.god.observation.epoch !== views.player.observation.epoch || views.god.ownerProfileId !== views.player.ownerProfileId)) throw problem('VIEW_REBASE_INVALID');
            rebased = kinds.filter(kind => epochChanged(ticket, kind, views[kind]));
            // A push received during this read may be newer than its full HTTP reply.
            if (kinds.some(kind => channel(kind).counter !== base[kind])) throw problem('VIEW_RESPONSE_STALE');
            if (rebased.length) {
              beforeRebase = new Map(kinds.map(kind => [kind, { ...channel(kind), observation: channel(kind).observation && { ...channel(kind).observation } }]));
              try { onRebase(views, rebased); } catch (error) { applicationFailed = true; throw error; }
            }
          }
          let applied = false;
          for (const kind of ['player', 'god']) if (views?.[kind]) applied = applyOrdered(ticket, kind, views[kind], view => {
            try { apply(kind, view); } catch (error) { applicationFailed = true; throw error; }
          }, base[kind], rebased.includes(kind)) || applied;
          const playerFresh = channel('player').counter > base.player;
          if (!playerFresh) throw problem('VIEW_RESPONSE_STALE');
          // A queued push alone cannot confirm an uncertain POST. Require an actual read
          // of this match; an older ordered read is safe when a newer push already won.
          const observed = views?.player?.observation, known = channel('player').observation;
          if (actionUncertain && !(views?.player?.gameId === ticket.gameId
            && (observed && known && observed.epoch === known.epoch
              && Number.isSafeInteger(observed.revision) && observed.revision > 0 && observed.revision <= known.revision
              || !observed && !known && applied))) throw problem('VIEW_RESPONSE_STALE');
          if (rebased.length) {
            try { onRebaseDone(views, rebased); } catch (error) { applicationFailed = true; throw error; }
          }
          needsSync = false; actionUncertain = false; onStatus({ kind: 'ready' });
          return { ok: true, applied, playerFresh, rebased };
        } catch (error) {
          if (!currentRead(ticket) || active !== operation || controller.signal.aborted) return { ok: false, stale: true };
          if (beforeRebase && applicationFailed) for (const [kind, old] of beforeRebase) channels.set(kind, old);
          if (!applicationFailed && !rebaseRequested && !actionUncertain && channel('player').counter > base.player) return { ok: true, playerFresh: true, viaPush: true };
          needsSync = true; onStatus({ kind: 'failed', error });
          return { ok: false, error, playerFresh: false };
        } finally { if (active === operation) active = null; }
      });
      return operation.promise;
    }
    async function action(ticket, send) {
      if (!current(ticket)) throw problem('ACTION_CONTEXT_CHANGED');
      if (needsSync) throw problem('ACTION_SYNC_REQUIRED');
      if (write && current(write)) throw problem('ACTION_BUSY');
      if (ticket.viewEpoch && ticket.viewEpoch !== channel('player').observation?.epoch) throw problem('ACTION_VIEW_CHANGED');
      write = ticket;
      try { return await send(); }
      catch (error) {
        if (current(ticket) && (!error.status || error.status === 409 || error.status >= 500)) requireSync(ticket);
        throw error;
      } finally { if (write === ticket) write = null; }
    }
    return Object.freeze({ capture, current, captureRead, currentRead, invalidate, cancelReads, accept, epochChanged, requireEpochSync, read, action, requireSync, needsSync: () => needsSync });
  }
  const api = { create };
  root.WWViewSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
