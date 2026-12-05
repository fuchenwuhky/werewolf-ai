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

/** 快照玩家 → 重建用的玩家元数据 */
function toPlayerMeta(p) {
  return {
    name: p.name,
    isHuman: !!p.isHuman,
    personality: p.personality || '',
    personaName: p.personaName || '',
    personaTag: p.personaTag || '',
  };
}

/** 恢复决策日志游标；格式非法直接拒绝 */
function restoreDecisionCursors(g, rows) {
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !Number.isSafeInteger(row[1]) || row[1] < 0) {
      throw new Error('Invalid decision journal cursor');
    }
    g._decisionCursors.set(row[0], row[1]);
  }
}

/** 用快照里的玩家字段覆盖已构造的玩家对象 */
function overlayPlayers(g, dataPlayers) {
  for (let i = 0; i < g.players.length; i++) {
    if (dataPlayers[i]) Object.assign(g.players[i], dataPlayers[i]);
  }
}

/** 快照恢复时的默认值（每次返回新对象，避免跨局共享可变值） */
function snapshotDefaults() {
  return {
    events: [], day: 0, phase: 'setup', paused: null, winReason: null,
    pendingDeaths: [], lastNightDeaths: [], night: null, skillState: {}, lastExiled: null,
    witch: { antidoteUsed: false, poisonUsed: false }, crush: {}, charmMap: {}, lastDreamMap: {},
    activeCurse: [], lastCurseMap: {}, lastProtect: 0, lastProtectMap: {},
    lastSpeechOrder: [], _shots: [], swallowCount: 0,
  };
}

/** 恢复快照里的标量/集合字段（沿用 || 语义） */
function restoreSnapshotFields(g, data) {
  const defaults = snapshotDefaults();
  for (const key of Object.keys(defaults)) g[key] = data[key] || defaults[key];
  g.seq = data.seq || (g.events.length ? g.events[g.events.length - 1].seq : 0);
  g.started = !!data.started;
  g.finished = !!data.finished;
  g.winner = data.winner != null ? data.winner : null;
  g.terminated = require('../../../web/shared/stats-bucket').isTerminated(data);
  g.terminationReason = data.terminationReason || (g.terminated ? 'legacy' : null);
  g.badgeSwallowed = !!data.badgeSwallowed;
  g.sheriffElectionPending = !!data.sheriffElectionPending;
  if (data.llmStats) g.llmStats = data.llmStats;
}

/** 恢复智能体跨天状态 */
function restoreAgentStates(g, states) {
  for (const [seat, st] of Object.entries(states)) g._agentStates.set(Number(seat), st);
}

/**
 * 从快照数据重建 Game 实例
 * @param {Function} GameClass - Game 类构造器
 * @param {object} data - 快照数据
 * @param {object} [opts] - 外部选项
 * @returns {object} 重建的 Game 实例
 */
function deserializeGame(GameClass, data, opts = {}) {
  const playersMeta = (data.players || []).map(toPlayerMeta);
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
  restoreDecisionCursors(g, data.decisionCursors || []);
  overlayPlayers(g, data.players || []);
  if (data.rngState != null) g.rng.restore(data.rngState);
  restoreSnapshotFields(g, data);
  restoreAgentStates(g, data.agentStates || {});
  return g;
}

/** 生成“角色×数量”的配置文本，只列本局存在的角色 */
function roleCountText(board) {
  const parts = [];
  for (const [r, n] of Object.entries(board)) {
    if (n > 0) parts.push(`${ROLES[r].name}×${n}`);
  }
  return parts.join(' ');
}

/** 生成“座位=名字(人类)”的座位文本 */
function seatText(p) {
  return `${p.seat}=${p.name}${p.isHuman ? '(人类)' : ''}`;
}

/**
 * 获取对局人类可读配置快照
 * @param {object} g - Game 实例
 * @returns {object}
 */
function getConfigSnapshot(g) {
  return {
    board: roleCountText(g.board),
    seatCount: g.players.length,
    seats: g.players.map(seatText),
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
