/**
 * game.js — 对局状态、事件日志、可见性隔离与输入等待
 *
 * 隔离原则：任何一侧（人类前端 / AI 上下文 / 日志回放）都只能通过 visibleEvents() 取事件。
 *
 * 可复现约定：随机性一律取自种子化的 this.rng（发牌走 this.rnd，白天发言顺序同样走 this.rnd），
 * 事件只经 emit() 追加且 seq 单调递增，因此"同 seed + 同输入"必然得到同一局事件序列。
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
 *
 * 随机数语义：从末位向前，每一步恰好调用一次 rnd()，共 arr.length - 1 次；
 * 调用次数与顺序不可增减，否则同一 seed 下的牌局会改变。
 * @param {Array} arr - 原始数组
 * @param {Function} [rnd] - 随机数生成器
 * @returns {Array} 洗牌后的新数组（原数组不被修改）
 */
function shuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 每次等待人类输入生成唯一的 pending id（用于识别"重复提交"与"过期提交"） */
function newPendingId() {
  return crypto.randomUUID();
}

/**
 * 游戏对局聚合根
 *
 * 约定：所有状态变更都留在实例字段上（便于 toJSON 快照）；对外只暴露方法，
 * 事件只能由 emit() 产生，任何读事件的口子都必须走 visibleEvents()。
 */
class Game {
  /**
   * @param {object} opts - 游戏配置参数
   */
  constructor(opts) {
    initGameInstance(this, opts);
  }

  /** 等待/取消用的中止信号：终止对局时以 ForceEnded 作为中止原因触发 */
  get abortSignal() { return this._abort.signal; }

  /**
   * 按座位号取玩家（座位号 1 基，与 player.seat 一致）
   * @param {number} seat - 座位号
   * @returns {object|undefined} 玩家对象；越界返回 undefined，由调用方自行判空
   */
  player(seat) { return this.players[seat - 1]; }

  /**
   * 全部存活玩家，顺序沿用 players 的入座顺序
   * @returns {Array<object>} 存活玩家数组（新数组，不改动 players）
   */
  alivePlayers() {
    // 逐座位过滤：只保留 alive 为真的玩家
    return this.players.filter((p) => p.alive);
  }

  /**
   * 全部存活玩家的座位号
   * @returns {Array<number>} 座位号数组，顺序与 alivePlayers() 一致
   */
  aliveSeats() {
    // 逐个取座位号：筛选口径完全沿用 alivePlayers()
    return this.alivePlayers().map((p) => p.seat);
  }

  /**
   * 全部狼阵营玩家（含已出局）
   * @returns {Array<object>} 狼阵营玩家数组
   */
  wolves() {
    // 按角色表分类过滤：角色 id 不在 ROLES 里时按"非狼"处理
    return this.players.filter((p) => ROLES[p.role] && ROLES[p.role].category === 'wolf');
  }

  /**
   * 狼阵营中仍存活的玩家
   * @returns {Array<object>} 存活狼玩家数组
   */
  aliveWolves() {
    // 在 wolves() 结果上再筛存活，与 alivePlayers() 用同一判据
    return this.wolves().filter((p) => p.alive);
  }

  /**
   * 指定角色的存活玩家，用于按角色定位技能持有者
   * @param {string} roleId - 角色 id
   * @returns {Array<object>} 存活玩家数组（可能为空）
   */
  aliveOfRole(roleId) {
    // 同时要求存活与角色匹配，顺序不影响结果
    return this.players.filter((p) => p.alive && p.role === roleId);
  }

  /**
   * 当前警长
   * @returns {object|null} 警长玩家；无警长时返回 null（不返回 undefined）
   */
  sheriff() {
    // 取第一个 isSheriff 为真的玩家，找不到显式回 null
    return this.players.find((p) => p.isSheriff) || null;
  }

  /**
   * 某玩家的狼队友座位列表
   * @param {object} player - 目标玩家
   * @returns {Array<number>} 队友座位号（判定规则由 game-queries 统一维护）
   */
  matesOf(player) { return getMatesOf(this.wolves(), player); }

  /**
   * 今夜可行动的狼（受规则影响，可能排除特定狼种）
   * @returns {Array<object>} 可行动狼玩家数组
   */
  nightWolves() { return getNightWolves(this.aliveWolves(), this.rules); }

  /**
   * 玩家在当前状态下的阵营类别（神 / 民 / 狼）
   * @param {object} p - 玩家
   * @returns {string} 阵营类别
   */
  categoryOf(p) {
    // 座位解析器：把座位号映射回玩家对象，交给共享查询逻辑
    return getCategoryOf(p, this.crush, s => this.player(s));
  }

  /**
   * 玩家所属阵营（好人 / 狼人）
   * @param {object} p - 玩家
   * @returns {string} 阵营
   */
  factionOf(p) {
    // 座位解析器：与 categoryOf 保持同一映射方式
    return getFactionOf(p, this.crush, s => this.player(s));
  }

  /**
   * 读女巫技能状态（兼容入口）
   * @returns {{antidoteUsed: boolean, poisonUsed: boolean}} 女巫技能状态
   */
  get witch() {
    // 定位女巫座位：以角色表为准，无女巫板子时为 undefined
    const wSeat = this.players?.find(p => p.role === 'witch')?.seat;
    if (wSeat && this.skillState[wSeat]?.witch) return this.skillState[wSeat].witch;
    return this._legacyWitch;
  }

  /**
   * 写女巫技能状态（兼容入口）：同时写回旧字段与该座位的 skillState，保证两种读法一致
   * @param {object} val - 女巫技能状态；传空值时回落为"解药与毒药都未使用"
   */
  set witch(val) {
    this._legacyWitch = val || { antidoteUsed: false, poisonUsed: false };
    // 定位女巫座位：无女巫时只写旧字段，不额外建 skillState 槽位
    const wSeat = this.players?.find(p => p.role === 'witch')?.seat;
    if (wSeat) {
      this.skillState[wSeat] = this.skillState[wSeat] || {};
      this.skillState[wSeat].witch = { ...this._legacyWitch };
    }
  }

  /**
   * 读取某座位的技能状态，缺失时惰性初始化
   * @param {number} seat - 座位号
   * @param {string} skillId - 技能 id
   * @returns {object} 技能状态对象（与实例内保存的是同一引用，可被 setSkill 修改）
   */
  getSkill(seat, skillId) {
    if (!this.skillState[seat]) this.skillState[seat] = {};
    if (!this.skillState[seat][skillId]) {
      if (skillId === 'witch') this.skillState[seat].witch = { ...this._legacyWitch };
      else this.skillState[seat][skillId] = { used: false, count: 1 };
    }
    return this.skillState[seat][skillId];
  }

  /**
   * 以合并方式写入技能状态；写女巫时同步旧字段
   * @param {number} seat - 座位号
   * @param {string} skillId - 技能 id
   * @param {object} patch - 要合并进状态对象的字段
   * @returns {object} 合并后的技能状态（与 getSkill 返回同一引用）
   */
  setSkill(seat, skillId, patch) {
    const st = this.getSkill(seat, skillId);
    Object.assign(st, patch);
    if (skillId === 'witch') this._legacyWitch = { ...st };
    return st;
  }

  /**
   * 追加一条事件并返回它（对局日志的唯一写入口）
   *
   * 失败处理：先经 assertEventVisibility 校验，未登记的事件类型或非法定向直接抛错（fail-closed），
   * 因此不会出现"默认公开"的泄漏。省略 visibleTo 视为公开；seq 单调递增，push 顺序即回放顺序。
   * @param {string} type - 事件类型（必须在可见性表登记）
   * @param {object} [opts] - 事件选项
   * @param {number|null} [opts.actor] - 触发者座位
   * @param {object} [opts.data] - 事件数据（字段顺序即序列化顺序）
   * @param {string} [opts.text] - 可读文本
   * @param {string|Array<number>} [opts.visibleTo] - 可见范围（'all' / 'god' / 座位号数组）
   * @returns {object} 已入日志的事件对象
   */
  emit(type, { actor = null, data = {}, text = '', visibleTo } = {}) {
    assertEventVisibility(type, visibleTo, this.players.length);
    const vis = visibleTo === undefined ? 'all' : visibleTo;
    const e = { seq: ++this.seq, day: this.day, phase: this.phase, type, actor, data, text, visibleTo: vis, ts: Date.now() };
    this.events.push(e);
    this.logger.debug('engine', `d${this.day}/${this.phase} ${type} vis=${Array.isArray(vis) ? vis.join(',') : vis} | ${text.slice(0, 80)}`, { seq: e.seq });
    return e;
  }

  /**
   * 按视角取事件（隔离原则的唯一出口）
   *
   * 判定顺序：god 视角不做可见性过滤；其余视角只放行"公开事件"或"明确列有本视角的定向事件"。
   * 一律只取 seq 严格大于 afterSeq 的增量，filter 不改动原顺序。
   * @param {string|number} viewer - 视角（'god' 或座位号）
   * @param {number} [afterSeq=0] - 增量水位：只返回 seq 大于它的部分
   * @returns {Array<object>} 该视角可见的事件数组
   */
  visibleEvents(viewer, afterSeq = 0) {
    // 上帝视角：跳过可见性过滤，只做增量截断
    if (viewer === 'god') return this.events.filter((e) => e.seq > afterSeq);
    // 普通视角：公开事件，或定向列表里包含本视角的事件
    return this.events.filter((e) => e.seq > afterSeq && (e.visibleTo === 'all' || (Array.isArray(e.visibleTo) && e.visibleTo.includes(viewer))));
  }

  /**
   * 发牌：按板子生成牌堆并洗牌后指派身份
   *
   * 随机数语义：洗牌函数交给 game-init 后以 this.rnd（种子化 this.rng）为随机源，
   * 共消耗"牌堆长度 - 1"次随机数；本方法自身不额外消耗随机数，因此同 seed 必然同牌。
   * @returns {void}
   */
  deal() {
    dealGameRoles(this, shuffle);
  }

  /**
   * 向某座位发起一次询问：人类座位挂起等提交，AI 座位直接等智能体决策
   *
   * 判定顺序（不可调换）：先判对局是否已结束，再判座位能否响应，最后按人机分流。
   * 人类分支返回挂起的 Promise（由 resolveHuman 兑现）；AI 分支先播报 ai_thinking，
   * 决策前后各查一次结束状态；任何异常交给 _handleAgentError 统一收口。
   * @param {number} seat - 座位号
   * @param {object} request - 询问请求（含 task，可选 _allowDead / _decisionSignal / _ctx）
   * @returns {Promise<*>} 决策值；人类座位会一直挂起直到提交
   */
  async ask(seat, request) {
    this._assertNotEnded();
    const p = this._assertRespondable(seat, request);
    if (p.isHuman) return this._askHuman(seat, request);
    const agent = this.agentFor(seat);
    this.emit('ai_thinking', { actor: seat, visibleTo: [seat], data: { task: request.task } });
    const t0 = Date.now();
    try {
      const value = await agent.decide(request);
      if (this.finished || this.forceEnded) throw new ForceEnded();
      this.logger.debug('ai', `${seat}号 ${request.task} → ${JSON.stringify(value).slice(0, 120)} (${Date.now() - t0}ms)`);
      return value;
    } catch (err) {
      return this._handleAgentError(seat, request, err);
    }
  }

  /**
   * 询问前置校验：对局已正常结束或已被强制终止时抛 ForceEnded
   * @returns {void}
   */
  _assertNotEnded() {
    if (this.finished || this.forceEnded) throw new ForceEnded();
  }

  /**
   * 询问前置校验：座位必须存在，且要么存活、要么请求显式带 _allowDead（遗言、死亡结算等）
   * @param {number} seat - 座位号
   * @param {object} request - 询问请求
   * @returns {object} 该座位玩家
   */
  _assertRespondable(seat, request) {
    const p = this.player(seat);
    if (!p || (!p.alive && !request._allowDead)) throw new Error(`座位${seat}无法响应（不存在或已出局）`);
    return p;
  }

  /**
   * 人类座位分支：登记 pending（唯一 id 与 resolve/reject）并返回挂起的 Promise
   *
   * 约定：Promise 执行器同步运行，因此返回给调用方时 pending 一定已经就位；
   * 只有 resolveHuman 校验通过才会 resolve，终止对局则由 _clearInteractions 负责 reject。
   * @param {number} seat - 座位号
   * @param {object} request - 询问请求
   * @returns {Promise<*>} 挂起至人类提交的 Promise
   */
  _askHuman(seat, request) {
    // Promise 执行器同步运行：登记 pending 后才把挂起的 Promise 交回调用方
    return new Promise((resolve, reject) => {
      this.pending = { id: newPendingId(), seat, request, resolve, reject };
      this.logger.info('engine', `等待人类玩家 ${seat}号 操作：${request.task}`);
    });
  }

  /**
   * 智能体异常的统一收口
   *
   * 失败处理顺序：先补一次结束检查（对局已结束则以 ForceEnded 覆盖原异常），
   * 再累加 llmStats.errors 并记 llm_error 事件（仅上帝可见）；
   * 标记 fatal 的错误转成暂停并抛 GamePaused；带 _decisionSignal 的请求原样抛出；
   * 其余一律降级返回 null（不中断对局，由上层按"无决策"处理）。
   * @param {number} seat - 座位号
   * @param {object} request - 询问请求
   * @param {Error} err - 捕获到的异常
   * @returns {null} 非致命错误统一降级为 null
   */
  _handleAgentError(seat, request, err) {
    if (this.finished || this.forceEnded) throw new ForceEnded();
    this._reportAgentError(seat, request, err);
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

  /**
   * 记录一次智能体异常：累加错误计数、写日志并播报 llm_error（仅上帝可见）
   *
   * 字段与顺序保持固定，是存档、SSE 推送与回放的输入，不得调整。
   * @param {number} seat - 座位号
   * @param {object} request - 询问请求
   * @param {Error} err - 捕获到的异常
   * @returns {void}
   */
  _reportAgentError(seat, request, err) {
    this.llmStats.errors++;
    this.logger.error('ai', `${seat}号 ${request.task} 智能体异常`, { stack: err && err.stack });
    this.emit('llm_error', { actor: seat, visibleTo: 'god', data: { task: request.task, message: String(err && err.message || err) } });
  }

  /**
   * 需要做赛后复盘的智能体列表
   * @returns {Array<object>} 参与复盘的智能体（筛选规则由 game-memory 维护）
   */
  _reflectionAgents() { return getReflectionAgents(this); }

  /**
   * 安排赛后复盘（不等待）
   * @param {number} completedDay - 刚结束的天数
   * @returns {*} 调度结果
   */
  scheduleReflection(completedDay) { return scheduleGameReflection(this, completedDay); }

  /**
   * 等待赛后复盘完成（失败处理由 game-memory 决定，不在此抛业务错）
   * @param {number} completedDay - 刚结束的天数
   * @returns {Promise<*>} 复盘完成结果
   */
  async waitReflection(completedDay) { return waitGameReflection(this, completedDay); }

  /**
   * 标记一批记忆已写完，避免重复调度
   * @param {*} [batch] - 记忆批次；缺省取当前 this.memory
   * @returns {void}
   */
  memoryDone(batch = this.memory) { markGameMemoryDone(this, batch); }

  /**
   * 暂停对局并广播 game_paused（公开事件）
   *
   * 失败处理：对局已结束时直接忽略，既不写 paused 也不发事件。
   * @param {object} [info] - 暂停原因（kind / code / message 等，原样并入 paused）
   * @returns {void}
   */
  pause(info = {}) {
    if (this.finished) return;
    this.paused = { ...info, at: Date.now() };
    this.emit('game_paused', { visibleTo: 'all', data: { ...this.paused } });
    this.logger.warn('engine', `对局暂停：${this.paused.message}（第 ${this.day} 天 · ${this.phase}）`, { paused: this.paused });
  }

  /**
   * 开启一条直播记录并挂到 this.live
   * @param {object} [info] - 直播元信息
   * @returns {object} 新建的直播记录（同时成为 this.live）
   */
  beginLive(info = {}) {
    this.live = beginLiveEntry(this.lives, info, this.finished || this.forceEnded);
    return this.live;
  }

  /**
   * 增量更新当前直播记录
   * @param {string} a - 字段名
   * @param {*} b - 字段值
   * @returns {void}
   */
  updateLive(a, b) { updateLiveEntry(this.lives, this.live, a, b); }

  /**
   * 设置某条直播记录的状态
   * @param {object} entry - 直播记录
   * @param {object} [info] - 状态信息
   * @returns {void}
   */
  setLiveStatus(entry, info = {}) { setLiveEntryStatus(this.lives, entry, info); }

  /**
   * 结束某条直播记录，并把当前直播指针置空
   * @param {object} entry - 直播记录
   * @returns {void}
   */
  endLive(entry) { this.live = endLiveEntry(this.lives, this.live, entry); }

  /**
   * 取某视角可见的直播信息
   * @param {string|number} viewer - 视角（'god' 或座位号）
   * @returns {*} 该视角的直播视图（可见性判定由 game-live 负责）
   */
  liveFor(viewer) { return getLiveForViewer(this.lives, viewer); }

  /**
   * 取某座位的智能体，首次访问时惰性创建并缓存
   *
   * 约定：同一座位始终返回同一实例；创建时会套用已恢复的智能体状态。
   * 失败处理：未配置 agentFactory 时抛错（配置问题不静默降级）。
   * @param {number} seat - 座位号
   * @returns {object} 智能体实例
   */
  agentFor(seat) {
    if (!this._agents.has(seat)) {
      if (!this.agentFactory) throw new Error('未配置 agentFactory');
      const agent = this.agentFactory(this.player(seat), this);
      if (this._agentStates && this._agentStates.has(seat)) this._applyAgentState(agent, this._agentStates.get(seat));
      this._agents.set(seat, agent);
    }
    return this._agents.get(seat);
  }

  /**
   * 人类提交入口：校验载荷，通过才 resolve 挂起的 Promise
   *
   * 失败处理：校验不通过时返回 { ok: false, error }，不抛错、不清 pending，因此可重复提交；
   * 对局已结束时额外带 errorCode 'SESSION_FINISHED'。成功时先清 pending 再 resolve。
   * @param {*} payload - 人类提交的原始载荷
   * @returns {{ok: boolean, error?: string, errorCode?: string}} 受理结果
   */
  resolveHuman(payload) {
    if (this.finished || this.forceEnded) return { ok: false, error: '对局已结束', errorCode: 'SESSION_FINISHED' };
    if (!this.pending) return { ok: false, error: '当前没有等待你的操作' };
    const { request, resolve } = this.pending;
    const { validatePayload } = require('../phases/flow');
    const seat = this.pending.seat;
    const ctx = request._ctx || request;
    const v = validatePayload({ task: request.task, payload, req: ctx, game: this, seat });
    if (!v.ok) return { ok: false, error: v.error };
    this.pending = null;
    resolve(v.value);
    return { ok: true };
  }

  /**
   * 终止对局：置 forceEnded / terminated 与终止原因，清理全部交互并唤醒等待者
   *
   * 失败处理：已结束的对局直接忽略。注意本方法只做"终止"，胜负结算由 finish() 完成。
   * @param {string} [reason] - 展示用终止原因
   * @param {string} [reasonCode] - 机器可读终止码
   * @returns {void}
   */
  terminate(reason = '玩家手动终止对局', reasonCode = 'manual') {
    if (this.finished) return;
    this.forceEnded = true;
    this.terminated = true;
    this.terminationReason = reasonCode;
    this.terminateReason = reason;
    this._clearInteractions();
    this.logger.info('engine', `对局被终止：${reason}`);
  }

  /**
   * 清空全部交互态：关闭狼人频道、丢弃待决申请、清空直播与记忆、拒绝挂起的 pending，
   * 并在尚未中止时 abort 信号。幂等，供终止与正常结束共用。
   * @returns {void}
   */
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

  /**
   * 胜负判定（纯查询，不改状态）
   * @returns {{winner: string, reason: string}|null} 判定结果；未分胜负返回 null
   */
  checkWin() {
    // 座位解析器：与 categoryOf / factionOf 用同一映射方式，判定规则由 game-queries 维护
    return checkGameWin(this.alivePlayers(), this.crush, s => this.player(s));
  }

  /**
   * 结束对局并结算
   *
   * 判定顺序：先清理交互，再取"本刻胜负判定结果，否则沿用上一次结论"；
   * 已有结论时保留原 winner/winReason，既无判定也无既有结论时按终止原因记 'none'。
   * 事件顺序：先 game_over（含终止信息），再对每个未揭示座位依次发 role_reveal（均公开），
   * 最后置 finished。重复调用不再发事件，直接返回既有 winner。
   * @returns {string|null} 最终胜方
   */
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

  /**
   * 序列化整局（含事件日志与规则快照），结构由 game-serialization 定义
   * @returns {object} 可 JSON 化的对局快照
   */
  toJSON() { return serializeGame(this); }

  /**
   * 序列化已创建的智能体状态，供存档恢复
   * @returns {object} 座位号到智能体状态的映射
   */
  serializeAgents() { return serializeAgents(this._agents); }

  /**
   * 把已保存的智能体状态套用到实例上（内部使用）
   * @param {object} agent - 智能体实例
   * @param {object} state - 已保存状态
   * @returns {void}
   */
  _applyAgentState(agent, state) { applyAgentState(agent, state); }

  /**
   * 恢复某座位的智能体状态
   *
   * 约定：无论智能体是否已创建都先记入 _agentStates；已创建时立即套用，
   * 未创建时留待 agentFor 首次创建时套用。state 为空直接忽略。
   * @param {number} seat - 座位号
   * @param {object} state - 已保存状态
   * @returns {void}
   */
  restoreAgentState(seat, state) {
    if (!state) return;
    this._agentStates.set(seat, state);
    const agent = this._agents.get(seat);
    if (agent) this._applyAgentState(agent, state);
  }

  /**
   * 在阶段切换处打锚点快照，供断点恢复使用
   * @param {string} nextPhase - 下一个阶段名
   * @returns {*} 锚点信息
   */
  markAnchor(nextPhase) { return markAnchorSnapshot(this, nextPhase); }

  /**
   * 从快照反序列化出对局实例（静态入口）
   * @param {object} data - 快照数据
   * @param {object} [opts] - 反序列化选项
   * @returns {Game} 还原后的对局实例
   */
  static fromJSON(data, opts = {}) { return deserializeGame(Game, data, opts); }

  /**
   * 导出当前生效的配置快照（板子、座位、规则文本），供日志与界面展示
   * @returns {object} 配置快照
   */
  configSnapshot() { return getConfigSnapshot(this); }
}

module.exports = { Game, shuffle };
