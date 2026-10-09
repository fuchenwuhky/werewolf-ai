/**
 * game.js — 对局状态、事件日志、可见性隔离与输入等待
 *
 * 隔离原则：任何一侧（人类前端 / AI 上下文 / 日志回放）都只能通过 visibleEvents() 取事件。
 */
'use strict';

const crypto = require('node:crypto');
const { ROLES } = require('../rules/roles');
const { assertEventVisibility } = require('../rules/visibility');
const { GamePaused, ForceEnded } = require('../../platform/errors/errors');
const { initGameInstance, dealGameRoles } = require('./game-init');
const {
  getMatesOf,
  getNightWolves,
  getCategoryOf,
  getFactionOf,
  checkGameWin,
} = require('./game-queries');
const {
  beginLiveEntry,
  updateLiveEntry,
  setLiveEntryStatus,
  endLiveEntry,
  getLiveForViewer,
} = require('./game-live');
const {
  getReflectionAgents,
  scheduleGameReflection,
  waitGameReflection,
  markGameMemoryDone,
} = require('./game-memory');
const {
  serializeGame,
  serializeAgents,
  applyAgentState,
  markAnchorSnapshot,
  deserializeGame,
  getConfigSnapshot,
} = require('./game-serialization');

/**
 * 洗牌算法（Fisher-Yates）
 * @param {Array} arr - 原始数组
 * @param {Function} [rnd] - 随机数生成器
 * @returns {Array} 洗牌后的新数组
 */
function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 每次等待人类输入生成唯一的 pending id */
function newPendingId() {
  return crypto.randomUUID();
}

/**
 * 游戏对局聚合根
 */
class Game {
  /**
   * @param {object} opts - 游戏配置参数
   */
  constructor(opts) {
    initGameInstance(this, opts);
  }

  get abortSignal() { return this._abort.signal; }
  player(seat) { return this.players[seat - 1]; }
  alivePlayers() { return this.players.filter((p) => p.alive); }
  aliveSeats() { return this.alivePlayers().map((p) => p.seat); }
  wolves() { return this.players.filter((p) => ROLES[p.role] && ROLES[p.role].category === 'wolf'); }
  aliveWolves() { return this.wolves().filter((p) => p.alive); }
  aliveOfRole(roleId) { return this.players.filter((p) => p.alive && p.role === roleId); }
  sheriff() { return this.players.find((p) => p.isSheriff) || null; }

  matesOf(player) { return getMatesOf(this.wolves(), player); }
  nightWolves() { return getNightWolves(this.aliveWolves(), this.rules); }
  categoryOf(p) { return getCategoryOf(p, this.crush, s => this.player(s)); }
  factionOf(p) { return getFactionOf(p, this.crush, s => this.player(s)); }

  get witch() {
    const wSeat = this.players?.find(p => p.role === 'witch')?.seat;
    if (wSeat && this.skillState[wSeat]?.witch) return this.skillState[wSeat].witch;
    return this._legacyWitch;
  }

  set witch(val) {
    this._legacyWitch = val || { antidoteUsed: false, poisonUsed: false };
    const wSeat = this.players?.find(p => p.role === 'witch')?.seat;
    if (wSeat) {
      this.skillState[wSeat] = this.skillState[wSeat] || {};
      this.skillState[wSeat].witch = { ...this._legacyWitch };
    }
  }

  getSkill(seat, skillId) {
    if (!this.skillState[seat]) this.skillState[seat] = {};
    if (!this.skillState[seat][skillId]) {
      if (skillId === 'witch') this.skillState[seat].witch = { ...this._legacyWitch };
      else this.skillState[seat][skillId] = { used: false, count: 1 };
    }
    return this.skillState[seat][skillId];
  }

  setSkill(seat, skillId, patch) {
    const st = this.getSkill(seat, skillId);
    Object.assign(st, patch);
    if (skillId === 'witch') this._legacyWitch = { ...st };
    return st;
  }

  emit(type, { actor = null, data = {}, text = '', visibleTo } = {}) {
    assertEventVisibility(type, visibleTo, this.players.length);
    const vis = visibleTo === undefined ? 'all' : visibleTo;
    const e = { seq: ++this.seq, day: this.day, phase: this.phase, type, actor, data, text, visibleTo: vis, ts: Date.now() };
    this.events.push(e);
    this.logger.debug('engine', `d${this.day}/${this.phase} ${type} vis=${Array.isArray(vis) ? vis.join(',') : vis} | ${text.slice(0, 80)}`, { seq: e.seq });
    return e;
  }

  visibleEvents(viewer, afterSeq = 0) {
    if (viewer === 'god') return this.events.filter((e) => e.seq > afterSeq);
    return this.events.filter((e) => e.seq > afterSeq && (e.visibleTo === 'all' || (Array.isArray(e.visibleTo) && e.visibleTo.includes(viewer))));
  }

  deal() {
    dealGameRoles(this, shuffle);
  }

  async ask(seat, request) {
    if (this.finished || this.forceEnded) throw new ForceEnded();
    const p = this.player(seat);
    if (!p || (!p.alive && !request._allowDead)) throw new Error(`座位${seat}无法响应（不存在或已出局）`);
    if (p.isHuman) {
      return new Promise((resolve, reject) => {
        this.pending = { id: newPendingId(), seat, request, resolve, reject };
        this.logger.info('engine', `等待人类玩家 ${seat}号 操作：${request.task}`);
      });
    }
    const agent = this.agentFor(seat);
    this.emit('ai_thinking', { actor: seat, visibleTo: [seat], data: { task: request.task } });
    const t0 = Date.now();
    try {
      const value = await agent.decide(request);
      if (this.finished || this.forceEnded) throw new ForceEnded();
      this.logger.debug('ai', `${seat}号 ${request.task} → ${JSON.stringify(value).slice(0, 120)} (${Date.now() - t0}ms)`);
      return value;
    } catch (err) {
      if (this.finished || this.forceEnded) throw new ForceEnded();
      this.llmStats.errors++;
      this.logger.error('ai', `${seat}号 ${request.task} 智能体异常`, { stack: err && err.stack });
      this.emit('llm_error', { actor: seat, visibleTo: 'god', data: { task: request.task, message: String(err && err.message || err) } });
      if (err && err.fatal) {
        this.pause({
          kind: err.kind, code: err.code, message: err.message,
          nextFlushTime: err.nextFlushTime || null, seat, task: request.task,
        });
        throw new GamePaused(this.paused);
      }
      if (this.forceEnded) throw new ForceEnded();
      if (request._decisionSignal) throw err;
      return null;
    }
  }

  _reflectionAgents() { return getReflectionAgents(this); }
  scheduleReflection(completedDay) { return scheduleGameReflection(this, completedDay); }
  async waitReflection(completedDay) { return waitGameReflection(this, completedDay); }
  memoryDone(batch = this.memory) { markGameMemoryDone(this, batch); }

  pause(info = {}) {
    if (this.finished) return;
    this.paused = { ...info, at: Date.now() };
    this.emit('game_paused', { visibleTo: 'all', data: { ...this.paused } });
    this.logger.warn('engine', `对局暂停：${this.paused.message}（第 ${this.day} 天 · ${this.phase}）`, { paused: this.paused });
  }

  beginLive(info = {}) {
    this.live = beginLiveEntry(this.lives, info, this.finished || this.forceEnded);
    return this.live;
  }

  updateLive(a, b) { updateLiveEntry(this.lives, this.live, a, b); }
  setLiveStatus(entry, info = {}) { setLiveEntryStatus(this.lives, entry, info); }
  endLive(entry) { this.live = endLiveEntry(this.lives, this.live, entry); }
  liveFor(viewer) { return getLiveForViewer(this.lives, viewer); }

  agentFor(seat) {
    if (!this._agents.has(seat)) {
      if (!this.agentFactory) throw new Error('未配置 agentFactory');
      const agent = this.agentFactory(this.player(seat), this);
      if (this._agentStates && this._agentStates.has(seat)) this._applyAgentState(agent, this._agentStates.get(seat));
      this._agents.set(seat, agent);
    }
    return this._agents.get(seat);
  }

  resolveHuman(payload) {
    if (this.finished || this.forceEnded) return { ok: false, error: '对局已结束', errorCode: 'SESSION_FINISHED' };
    if (!this.pending) return { ok: false, error: '当前没有等待你的操作' };
    const { request, resolve } = this.pending;
    const { validatePayload } = require('../phases/flow');
    const seat = this.pending.seat;
    const ctx = request._ctx || request;
    const v = validatePayload(request.task, payload, ctx, this, seat);
    if (!v.ok) return { ok: false, error: v.error };
    this.pending = null;
    resolve(v.value);
    return { ok: true };
  }

  terminate(reason = '玩家手动终止对局', reasonCode = 'manual') {
    if (this.finished) return;
    this.forceEnded = true;
    this.terminated = true;
    this.terminationReason = reasonCode;
    this.terminateReason = reason;
    this._clearInteractions();
    this.logger.info('engine', `对局被终止：${reason}`);
  }

  _clearInteractions() {
    if (this.wolfTalk) {
      this.wolfTalk.active = false; this.wolfTalk.endNow = true; this.wolfTalk.queue = [];
    }
    this.explodeRequest = null; this.duelRequest = null; this.paused = null; this.memory = null;
    this.lives.clear(); this.live = null;
    const p = this.pending;
    this.pending = null;
    if (p && p.reject) p.reject(new ForceEnded());
    if (!this._abort.signal.aborted) this._abort.abort(new ForceEnded());
  }

  checkWin() { return checkGameWin(this.alivePlayers(), this.crush, s => this.player(s)); }

  finish() {
    this._clearInteractions();
    const w = this.checkWin() || this._lastWin;
    if (!this.finished) {
      this.phase = 'over';
      if (w) { this.winner = w.winner; this.winReason = w.reason; }
      else if (this.winner == null) {
        this.winner = 'none';
        this.winReason = this.terminateReason || '对局终止';
      }
      this.emit('game_over', { data: { winner: this.winner, reason: this.winReason, terminated: this.terminated, terminationReason: this.terminationReason } });
      for (const p of this.players) {
        if (!p.revealed) {
          p.revealed = true;
          this.emit('role_reveal', { visibleTo: 'all', actor: p.seat, data: { seat: p.seat, role: p.role } });
        }
      }
      this.finished = true;
      this.logger.info('engine', `对局结束：${this.winner} — ${this.winReason}`);
    }
    return this.winner;
  }

  toJSON() { return serializeGame(this); }
  serializeAgents() { return serializeAgents(this._agents); }
  _applyAgentState(agent, state) { applyAgentState(agent, state); }

  restoreAgentState(seat, state) {
    if (!state) return;
    this._agentStates.set(seat, state);
    const agent = this._agents.get(seat);
    if (agent) this._applyAgentState(agent, state);
  }

  markAnchor(nextPhase) { return markAnchorSnapshot(this, nextPhase); }
  static fromJSON(data, opts = {}) { return deserializeGame(Game, data, opts); }
  configSnapshot() { return getConfigSnapshot(this); }
}

module.exports = { Game, shuffle };
