/**
 * @file 决策历史：把"已封存并通过校验"的决策作为历史，模型候选只作为带版本的缓存。
 *
 * R1-05：本文件原在仓库根、经 `ai/context/journal` 取摘要与合同工具，形成"引擎反向依赖 AI"。
 * 现在中性合同已下沉到 `platform/journal-contract`，本文件移入 `engine/game/`，
 * 依赖方向变为 `platform ← engine`（合法）。摘要算法、失败码、兼容合同与键构造**逐条等价**，
 * 由 `artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs` 的金标准比对证明。
 */
'use strict';
const { digest, contractOf, failure } = require('../../platform/journal-contract/contract');
const { GamePaused } = require('../../platform/errors/errors');
const { assertEventVisibility } = require('../rules/visibility');
const TRACE_TYPES = new Set(['ai_thinking', 'ai_reasoning', 'llm_error', 'ai_status']);
/**
 * 把存储层故障转成"对局暂停"并抛出：读不到/写不了**不能**当成"没有历史"，
 * 否则会重复发起已付费的模型请求。
 *
 * @param {object} game 对局
 * @param {Error} error 原始错误（保留其 kind/code/message）
 * @returns {never} 总是抛出
 */
function pause(game, error) {
  game.pause({ kind: error.kind || 'storage', code: error.code, message: error.message });
  throw new GamePaused(game.paused);
}
/** 语义请求哈希：剔除下划线开头的内部字段（`_allowDead` 例外） */
function semanticRequestHash(request) {
  const semantic = {};
  for (const [key, value] of Object.entries(request)) {
    if (!key.startsWith('_') || key === '_allowDead') semantic[key] = value;
  }
  return digest(semantic);
}

/** 是否具备记录决策历史的前提（有智能体且 journal 已启用） */
function canRecordHistory(game, seat) {
  if (typeof game.agentFor !== 'function') return false;
  if (!game.agentFactory && !game._agents?.has(seat)) return false;
  const store = game.agentFor(seat).journal;
  return !!(store?.enabled && typeof store.accepted === 'function');
}

/**
 * 开启一次决策历史记录：登记决策点并返回 `replay()` / `accept()` 两个入口。
 *
 * 返回 null 表示本次不记录（没有智能体、journal 未启用等）——调用方据此直接走正常流程。
 * 决策点序号按「对局/天/阶段/座位/任务」维度自增，保证同一决策点的多次尝试互不覆盖。
 *
 * @param {object} game 对局
 * @param {number} seat 座位号
 * @param {object} request 决策请求
 * @returns {{point: object, replay: Function, accept: Function}|null} 记录句柄或 null
 */
/** 校验回放诊断事件的基础字段形态 */
function isValidTraceShape(e, seat) {
  if (e.actor !== seat || !TRACE_TYPES.has(e.type) || !Number.isSafeInteger(e.ts) || e.ts < 0) return false;
  return typeof e.text === 'string' && e.data && typeof e.data === 'object' && !Array.isArray(e.data);
}

/** 判断可见性列表是否仅包含当前座位 */
function isSingleSeatViewer(visibleTo, seat) {
  return Array.isArray(visibleTo) && visibleTo.length === 1 && visibleTo[0] === seat;
}

/** 校验单条回放诊断事件的类型、时间戳与可见性约束 */
function validateTraceEntry(e, seat, playerCount) {
  if (!isValidTraceShape(e, seat)) throw new Error('Invalid trace');
  assertEventVisibility(e.type, e.visibleTo, playerCount);
  if (e.type === 'ai_thinking' && !isSingleSeatViewer(e.visibleTo, seat)) throw new Error('Invalid trace viewer');
  if (e.type === 'ai_status' && e.visibleTo !== 'all' && !isSingleSeatViewer(e.visibleTo, seat)) throw new Error('Invalid status viewer');
}

/** 校验整组回放诊断轨迹 */
function validateReplayTrace(trace, seat, playerCount) {
  if (!Array.isArray(trace)) throw new Error('Invalid trace');
  for (const e of trace) validateTraceEntry(e, seat, playerCount);
}

/** 回放已封存的诊断事件并恢复智能体状态 */
function applyReplayDiagnostics(game, agent, seat, hit) {
  for (const event of hit.meta.trace) {
    const replayed = game.emit(event.type, { actor: seat, visibleTo: event.visibleTo, data: event.data, text: event.text });
    replayed.ts = event.ts; // Recorded diagnostics keep their original clock, not the recovery clock.
  }
  if (!hit.meta.agentState) return;
  // Global event IDs can interleave differently during parallel private decisions.
  // Mark only the currently visible replay horizon read, never a future saved seq.
  const lastSeq = game.visibleEvents(seat, 0)
    // 取当前可见事件的最大 seq 作为恢复后的已读上界
    .reduce((max, e) => Math.max(max, e.seq), 0);
  game.restoreAgentState(seat, { ...hit.meta.agentState, lastSeq });
  agent.turns = hit.meta.agentState.turns || agent.turns;
  agent.lastReasoning = hit.meta.agentState.lastReasoning || '';
  agent._lightDays = hit.meta.agentState.lightDays || [];
}

/**
 * 为一次"AI 决策"开启历史事务（返回 null 表示本次不记录）。
 *
 * @param {object} game 对局
 * @param {number} seat 座位号
 * @param {object} request 决策请求
 * @returns {{point: object, replay: Function, accept: Function}|null} 记录句柄或 null
 */
function begin(game, seat, request) {
  if (!canRecordHistory(game, seat)) return null;
  const agent = game.agentFor(seat), store = agent.journal;
  const cursors = game._decisionCursors ||= new Map(), cursor = `${game.day}/${game.phase}/${seat}/${request.task}`;
  const ordinal = (cursors.get(cursor) || 0) + 1;
  cursors.set(cursor, ordinal);
  const point = { gameId: game.id, day: game.day, phase: game.phase, seat, task: request.task, ordinal, contentLocale: game.contentLocale || 'zh-CN' };
  const requestHash = semanticRequestHash(request), compatibility = contractOf(game, '', null, requestHash), startSeq = game.seq;
  agent._historyUsages = [];
  return {
    point,
    /**
     * 尝试复用已封存的历史：命中则把当时的诊断事件与智能体状态一并回放。
     *
     * @returns {{value: *}|null} 复用的结果；null 表示没有可用历史
     */
    replay() {
      let hit;
      try { hit = store.accepted(game.id, point, requestHash, compatibility); } catch (error) { pause(game, error); }
      if (!hit) return null;
      try { validateReplayTrace(hit.meta.trace, seat, game.players.length); }
      catch (_) { pause(game, failure('JOURNAL_HISTORY_CONFLICT')); }
      applyReplayDiagnostics(game, agent, seat, hit);
      game.llmStats.journalHits = (game.llmStats.journalHits || 0) + 1;
      const usage = hit.usage || {};
      game.llmStats.journalSavedTokens = (game.llmStats.journalSavedTokens || 0) + (usage.promptTokens || 0) + (usage.completionTokens || 0);
      agent._historyUsages = null;
      return { value: structuredClone(hit.payload) };
    },
    /**
     * 把本次决策封存为历史（供后续重放）。
     *
     * 封存前先核对决策点未漂移（天/阶段/语言），并把期间产生的诊断事件与智能体状态一起写入；
     * 用量按本轮累加后清零，避免重复计数。
     *
     * @param {*} value 决策结果
     * @returns {*} 原样返回 value
     */
    accept(value) {
      if (game.day !== point.day || game.phase !== point.phase || game.contentLocale !== point.contentLocale) pause(game, failure('JOURNAL_HISTORY_CONFLICT'));
      // 只收集本座位在决策开始后产生的诊断类事件（思考/推理/错误/状态）
      const trace = game.events.filter(e => e.seq > startSeq && e.actor === seat && TRACE_TYPES.has(e.type))
      // 投影成可落盘的诊断记录（只保留展示与复现所需字段）
        .map(e => ({ type: e.type, actor: e.actor, visibleTo: e.visibleTo, data: e.data, text: e.text, ts: e.ts }));
      const agentState = { ...game.serializeAgents()[seat], turns: agent.turns, lastReasoning: agent.lastReasoning || '', lightDays: agent._lightDays || [] };
      // 累加本轮各次调用的 token 用量（缺失字段按 0 计）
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
