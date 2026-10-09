/** Sealed, validated actions are history; model candidates remain versioned caches. */
'use strict';
const Journal = require('./ai/context/journal');
const { GamePaused } = require('./platform/errors/errors');
const { assertEventVisibility } = require('./engine/rules/visibility');
const TRACE_TYPES = new Set(['ai_thinking', 'ai_reasoning', 'llm_error', 'ai_status']);
function pause(game, error) {
  game.pause({ kind: error.kind || 'storage', code: error.code, message: error.message });
  throw new GamePaused(game.paused);
}
function begin(game, seat, request) {
  if (typeof game.agentFor !== 'function') return null;
  if (!game.agentFactory && !game._agents?.has(seat)) return null;
  const agent = game.agentFor(seat), store = agent.journal;
  if (!store?.enabled || typeof store.accepted !== 'function') return null;
  const cursors = game._decisionCursors ||= new Map(), cursor = `${game.day}/${game.phase}/${seat}/${request.task}`;
  const ordinal = (cursors.get(cursor) || 0) + 1; cursors.set(cursor, ordinal);
  const point = { gameId: game.id, day: game.day, phase: game.phase, seat, task: request.task, ordinal, contentLocale: game.contentLocale || 'zh-CN' };
  const semanticRequest = Object.fromEntries(Object.entries(request).filter(([key]) => !key.startsWith('_') || key === '_allowDead'));
  const requestHash = Journal.digest(semanticRequest), compatibility = Journal.contractOf(game, '', null, requestHash), startSeq = game.seq;
  agent._historyUsages = [];
  return {
    point,
    replay() {
      let hit;
      try { hit = store.accepted(game.id, point, requestHash, compatibility); } catch (error) { pause(game, error); }
      if (!hit) return null;
      try {
        if (!Array.isArray(hit.meta.trace)) throw new Error('Invalid trace');
        for (const e of hit.meta.trace) {
          if (e.actor !== seat || !TRACE_TYPES.has(e.type) || !Number.isSafeInteger(e.ts) || e.ts < 0
            || typeof e.text !== 'string' || !e.data || typeof e.data !== 'object' || Array.isArray(e.data)) throw new Error('Invalid trace');
          assertEventVisibility(e.type, e.visibleTo, game.players.length);
          if (e.type === 'ai_thinking' && (!Array.isArray(e.visibleTo) || e.visibleTo.length !== 1 || e.visibleTo[0] !== seat)) throw new Error('Invalid trace viewer');
          if (e.type === 'ai_status' && !(e.visibleTo === 'all' || (Array.isArray(e.visibleTo) && e.visibleTo.length === 1 && e.visibleTo[0] === seat))) throw new Error('Invalid status viewer');
        }
      } catch (_) { pause(game, Journal.failure('JOURNAL_HISTORY_CONFLICT')); }
      for (const event of hit.meta.trace) {
        const replayed = game.emit(event.type, { actor: seat, visibleTo: event.visibleTo, data: event.data, text: event.text });
        replayed.ts = event.ts; // Recorded diagnostics keep their original clock, not the recovery clock.
      }
      if (hit.meta.agentState) {
        // Global event IDs can interleave differently during parallel private decisions.
        // Mark only the currently visible replay horizon read, never a future saved seq.
        const lastSeq = game.visibleEvents(seat, 0).reduce((max, e) => Math.max(max, e.seq), 0);
        game.restoreAgentState(seat, { ...hit.meta.agentState, lastSeq });
        agent.turns = hit.meta.agentState.turns || agent.turns;
        agent.lastReasoning = hit.meta.agentState.lastReasoning || '';
        agent._lightDays = hit.meta.agentState.lightDays || [];
      }
      game.llmStats.journalHits = (game.llmStats.journalHits || 0) + 1;
      game.llmStats.journalSavedTokens = (game.llmStats.journalSavedTokens || 0) + (hit.usage?.promptTokens || 0) + (hit.usage?.completionTokens || 0);
      agent._historyUsages = null;
      return { value: structuredClone(hit.payload) };
    },
    accept(value) {
      if (game.day !== point.day || game.phase !== point.phase || game.contentLocale !== point.contentLocale) pause(game, Journal.failure('JOURNAL_HISTORY_CONFLICT'));
      const trace = game.events.filter(e => e.seq > startSeq && e.actor === seat && TRACE_TYPES.has(e.type))
        .map(e => ({ type: e.type, actor: e.actor, visibleTo: e.visibleTo, data: e.data, text: e.text, ts: e.ts }));
      const agentState = { ...game.serializeAgents()[seat], turns: agent.turns, lastReasoning: agent.lastReasoning || '', lightDays: agent._lightDays || [] };
      const usage = agent._historyUsages.reduce((out, row) => {
        for (const key of ['promptTokens', 'cachedTokens', 'completionTokens']) out[key] += Number(row?.[key]) || 0;
        return out;
      }, { promptTokens: 0, cachedTokens: 0, completionTokens: 0 });
      try { store.seal(game.id, point, { value, requestHash, compatibility, trace, agentState, usage }); }
      catch (error) { pause(game, error); }
      finally { agent._historyUsages = null; }
      return value;
    },
  };
}
module.exports = { begin };
