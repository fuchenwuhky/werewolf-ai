/**
 * game-serialization.js — 对局存档快照序列化、断点锚点拍摄与实例恢复
 *
 * 负责游戏对象的数据持久化转换：
 * - toJSON 完整游戏数据序列化；
 * - 智能体跨天 L1 纪要与怀疑度记忆序列化与回填；
 * - 安全深拷贝的锚点 (Anchor) 拍摄；
 * - 从快照重建完整 Game 实例 (fromJSON)；
 * - 导出配置摘要快照 (configSnapshot)。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { describeRules } = require('../rules/rules');

/**
 * 将 Game 实例序列化为可落盘与网络传输的数据对象
 * @param {object} g - Game 实例
 * @returns {object}
 */
function serializeGame(g) {
  return {
    id: g.id,
    board: g.board,
    rules: g.rules,
    contentLocale: g.contentLocale,
    rulesetId: g.rulesetId,
    rulesetVersion: g.rulesetVersion,
    boardId: g.boardId,
    boardVersion: g.boardVersion,
    rulesDigest: g.rulesDigest,
    players: g.players,
    events: g.events,
    day: g.day,
    phase: g.phase,
    winner: g.winner,
    winReason: g.winReason,
    started: g.started,
    finished: g.finished,
    llmStats: g.llmStats,
    terminated: g.terminated,
    terminationReason: g.terminationReason,
    paused: g.paused || null,
    seed: g.seed,
    promptNonce: g.promptNonce || null,
    crush: g.crush,
    lastExiled: g.lastExiled,
    skillState: g.skillState,
    witch: g.witch,
    ...(g._decisionCursors.size ? { decisionCursors: [...g._decisionCursors] } : {}),
  };
}

/**
 * 序列化全部存活 AI 智能体的分层记忆状态
 * @param {Map<number, object>} agents - 智能体字典
 * @returns {object}
 */
function serializeAgents(agents) {
  const out = {};
  for (const [seat, agent] of agents) {
    if (!agent || typeof agent.digests !== 'object') continue;
    out[seat] = {
      digests: [...agent.digests.entries()],
      suspicion: agent.suspicion || {},
      lastSeq: agent.lastSeq || 0,
    };
  }
  return out;
}

/**
 * 将快照中的记忆回填至智能体
 * @param {object} agent - 智能体实例
 * @param {object} state - 记忆状态快照
 */
function applyAgentState(agent, state) {
  if (!state) return;
  if (Array.isArray(state.digests)) agent.digests = new Map(state.digests);
  if (state.suspicion && typeof state.suspicion === 'object') agent.suspicion = state.suspicion;
  agent.lastSeq = state.lastSeq || 0;
}

/**
 * 拍摄全量深拷贝的断点恢复锚点
 * @param {object} g - Game 实例
 * @param {string} nextPhase - 恢复后待执行的下一阶段
 * @returns {object} 深拷贝锚点对象
 */
function markAnchorSnapshot(g, nextPhase) {
  const raw = {
    ...g.toJSON(),
    seq: g.seq,
    pendingDeaths: g.pendingDeaths,
    lastNightDeaths: g.lastNightDeaths,
    night: g.night,
    witch: g.witch,
    skillState: g.skillState,
    lastExiled: g.lastExiled,
    crush: g.crush,
    charmMap: g.charmMap,
    lastDreamMap: g.lastDreamMap,
    activeCurse: g.activeCurse,
    lastCurseMap: g.lastCurseMap,
    lastProtect: g.lastProtect,
    lastProtectMap: g.lastProtectMap,
    lastSpeechOrder: g.lastSpeechOrder,
    _shots: g._shots,
    swallowCount: g.swallowCount,
    badgeSwallowed: g.badgeSwallowed,
    sheriffElectionPending: g.sheriffElectionPending,
    nextPhase,
    rngState: g.rng.state(),
    agentStates: g.serializeAgents(),
  };
  g._anchor = JSON.parse(JSON.stringify(raw));
  return g._anchor;
}

/**
 * 从快照数据重建 Game 实例
 * @param {Function} GameClass - Game 类构造器
 * @param {object} data - 快照数据
 * @param {object} [opts] - 外部选项
 * @returns {object} 重建的 Game 实例
 */
function deserializeGame(GameClass, data, opts = {}) {
  const playersMeta = (data.players || []).map((p) => ({
    name: p.name,
    isHuman: !!p.isHuman,
    personality: p.personality || '',
    personaName: p.personaName || '',
    personaTag: p.personaTag || '',
  }));
  const g = new GameClass({
    id: data.id,
    board: data.board,
    rules: data.rules,
    players: playersMeta,
    contentLocale: data.contentLocale,
    agentFactory: opts.agentFactory || null,
    logger: opts.logger,
    stepPauseMs: opts.stepPauseMs,
    seed: data.seed,
    savedRuleset: data,
    legacyRules: !data.rulesetId || data.rulesetId === 'legacy-1.5.2',
    parallelLlm: !!opts.parallelLlm,
  });
  g.promptNonce = data.promptNonce || null;
  for (const row of data.decisionCursors || []) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !Number.isSafeInteger(row[1]) || row[1] < 0) {
      throw new Error('Invalid decision journal cursor');
    }
    g._decisionCursors.set(row[0], row[1]);
  }
  g.players.forEach((p, i) => { if (data.players[i]) Object.assign(p, data.players[i]); });
  if (data.rngState != null) g.rng.restore(data.rngState);
  g.events = data.events || [];
  g.seq = data.seq || (g.events.length ? g.events[g.events.length - 1].seq : 0);
  g.day = data.day || 0;
  g.phase = data.phase || 'setup';
  g.started = !!data.started;
  g.finished = !!data.finished;
  g.paused = data.paused || null;
  g.winner = data.winner != null ? data.winner : null;
  g.winReason = data.winReason || null;
  g.terminated = require('../../../web/shared/stats-bucket').isTerminated(data);
  g.terminationReason = data.terminationReason || (g.terminated ? 'legacy' : null);
  g.pendingDeaths = data.pendingDeaths || [];
  g.lastNightDeaths = data.lastNightDeaths || [];
  g.night = data.night || null;
  g.skillState = data.skillState || {};
  g.lastExiled = data.lastExiled || null;
  g.witch = data.witch || { antidoteUsed: false, poisonUsed: false };
  g.crush = data.crush || {};
  g.charmMap = data.charmMap || {};
  g.lastDreamMap = data.lastDreamMap || {};
  g.activeCurse = data.activeCurse || [];
  g.lastCurseMap = data.lastCurseMap || {};
  g.lastProtect = data.lastProtect || 0;
  g.lastProtectMap = data.lastProtectMap || {};
  g.lastSpeechOrder = data.lastSpeechOrder || [];
  g._shots = data._shots || [];
  g.swallowCount = data.swallowCount || 0;
  g.badgeSwallowed = !!data.badgeSwallowed;
  g.sheriffElectionPending = !!data.sheriffElectionPending;
  if (data.llmStats) g.llmStats = data.llmStats;
  for (const [seat, st] of Object.entries(data.agentStates || {})) {
    g._agentStates.set(Number(seat), st);
  }
  return g;
}

/**
 * 获取对局人类可读配置快照
 * @param {object} g - Game 实例
 * @returns {object}
 */
function getConfigSnapshot(g) {
  const roles = Object.entries(g.board).filter(([, n]) => n > 0).map(([r, n]) => `${ROLES[r].name}×${n}`).join(' ');
  return {
    board: roles,
    seatCount: g.players.length,
    seats: g.players.map((p) => `${p.seat}=${p.name}${p.isHuman ? '(人类)' : ''}`),
    rulesText: describeRules(g.rules),
  };
}

module.exports = {
  serializeGame,
  serializeAgents,
  applyAgentState,
  markAnchorSnapshot,
  deserializeGame,
  getConfigSnapshot,
};
