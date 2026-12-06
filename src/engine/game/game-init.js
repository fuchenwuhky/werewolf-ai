/**
 * game-init.js — 对局实例初始化装配与随机角色发牌
 *
 * 负责解析对局配置参数、初始化全场玩家状态、确定性伪随机数发生器注入、
 * 以及首轮洗牌身份发放（deal）。
 */
'use strict';

const { ROLES, buildRoleDeck, validateBoard } = require('../rules/roles');
const { mergeRules, LEGACY_RULES } = require('../rules/rules');
const { captureRuleset } = require('../rules/ruleset');
const { makeRng, seedFrom } = require('./rng');
const { sanitizeInline } = require('../render/text');
const { normalizeLocale } = require('../../../web/shared/locale-state');

/** 初始化身份、规则、随机源与玩家对象 */
function applyInitialConfig(g, opts, boardRoles) {
  g.id = opts.id;
  const contentLocale = opts.contentLocale === undefined ? 'zh-CN' : normalizeLocale(opts.contentLocale);
  if (!contentLocale) throw new TypeError('Invalid content locale');
  Object.defineProperty(g, 'contentLocale', { value: contentLocale, enumerable: true });
  g.board = Object.freeze({ ...boardRoles });
  g.rules = opts.legacyRules ? mergeRules(opts.rules, LEGACY_RULES) : mergeRules(opts.rules);
  Object.freeze(g.rules.lastWords);
  Object.freeze(g.rules.nightOrder);
  Object.freeze(g.rules);
  Object.assign(g, captureRuleset(g.board, g.rules, { boardId: opts.boardId, saved: opts.savedRuleset, legacy: !!opts.legacyRules }));
  g.parallelLlm = !!opts.parallelLlm;
  g.seed = opts.seed != null ? opts.seed : (seedFrom(opts.id || 'ww') ^ (Date.now() & 0xffffffff)) >>> 0;
  g.rng = makeRng(g.seed);
  // 对外暴露的随机入口：转发到可快照的 rng（**不要**改成直接调用，否则锚点恢复会失效）
  g.rnd = () => g.rng();
  g.promptNonce = null;
  // 逐座位建立玩家对象（座位号从 1 起算）
  g.players = opts.players.map((p, i) => ({
    seat: i + 1,
    name: sanitizeInline(p.name || `${i + 1}号玩家`, 20),
    isHuman: !!p.isHuman,
    personality: sanitizeInline(p.personality || '', 200),
    personaName: sanitizeInline(p.personaName || '', 24),
    personaTag: sanitizeInline(p.personaTag || '', 12),
    role: null, alive: true, revealed: false,
    lostVote: false, isSheriff: false, everRanSheriff: false,
  }));
  g.agentFactory = opts.agentFactory || null;
  // 未注入 logger 时给一个空实现，保证调用方无需判空（debug/info/warn/error 四件套）
  g.logger = opts.logger || { debug() {}, info() {}, warn() {}, error() {} };
}

/** 初始化对局运行状态与统计容器 */
function applyInitialState(g) {
  g.events = [];
  g.seq = 0;
  g.day = 0;
  g.phase = 'setup';
  g.pending = null;
  g.explodeRequest = null;
  g.duelRequest = null;
  g.winner = null;
  g.winReason = null;
  g.started = false;
  g.finished = false;
  g.terminated = false;
  g.terminationReason = null;
  g.paused = null;
  g.pendingDeaths = [];
  g.live = null;
  g.lives = new Map();
  g.memory = null;
  g.night = null;
  g.badgeSwallowed = false;
  g.swallowCount = 0;
  g.sheriffElectionPending = false;
  g.lastSpeechOrder = [];
  g.lastProtect = 0;
  g.lastDreamMap = {};
  g.charmMap = {};
  g.crush = {};
  g.activeCurse = [];
  g.lastCurseMap = {};
  g.lastExiled = null;
  g.skillState = {};
  g._legacyWitch = { antidoteUsed: false, poisonUsed: false };
  g._agents = new Map();
  g._decisionCursors = new Map();
  g._agentStates = new Map();
  g._abort = new AbortController();
  g._anchor = null;
  g.llmStats = {
    calls: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, errors: 0, compressions: 0,
    ttftMsTotal: 0, ttftCount: 0, ttftMsMax: 0, streamedCalls: 0,
    latencyMsTotal: 0, latencyMsMax: 0, latencies: [],
  };
  g.stepPauseMs = 2000;
}

/**
 * 初始化 Game 实例属性与默认状态
 * @param {object} g - Game 实例
 * @param {object} opts - 构造参数
 */
function initGameInstance(g, opts) {
  const boardRoles = opts.board;
  const check = validateBoard(boardRoles);
  if (!check.ok) throw new Error('板子不合法：' + check.errors.join('；'));
  if (opts.players.length !== check.total) throw new Error(`玩家数(${opts.players.length})与板子人数(${check.total})不一致`);
  applyInitialConfig(g, opts, boardRoles);
  applyInitialState(g);
  g.stepPauseMs = opts.stepPauseMs != null ? opts.stepPauseMs : 2000;
}

/**
 * 随机发牌并将角色赋予玩家
 * @param {object} g - Game 实例
 * @param {Function} shuffleFn - 洗牌函数
 */
function dealGameRoles(g, shuffleFn) {
  const deck = shuffleFn(buildRoleDeck(g.board), g.rnd);
  g.phase = 'setup';
  g.emit('phase', {
    data: { code: 'setup', params: { count: g.players.length }, title: `游戏开始（${g.players.length}人局）` },
    text: '游戏开始，身份牌随机发放。',
  });
  // 逐座位补齐运行时字段（身份、存活、警长等）
  g.players.forEach((p, i) => {
    p.role = deck[i];
    p.originalRole = deck[i];
    const roleDef = ROLES[p.role] || {};
    p.category = roleDef.category || 'villager';
    p.faction = roleDef.category === 'wolf' ? 'wolf' : (roleDef.category === 'third' ? 'third' : 'good');
    p.winObjective = p.faction === 'wolf' ? 'slaughter_side' : 'kill_all_wolves';
    g.emit('deal', { actor: p.seat, visibleTo: [p.seat], data: { role: p.role }, text: `${p.seat}号获得身份` });
  });
  for (const w of g.wolves()) {
  // 狼队同伴的座位号列表（用于私密信息下发）
    const mates = g.matesOf(w).map((p) => p.seat);
    g.emit('teammates', { actor: w.seat, visibleTo: [w.seat], data: { seats: mates }, text: `${w.seat}号获知狼队` });
  }
  g.started = true;
  // 发牌完成日志：列出每个座位的角色名，便于排查对局构成
  g.logger.info('engine', `发牌完成：${g.players.map((p) => `${p.seat}=${ROLES[p.role].name}`).join(' ')}`);
}

module.exports = {
  initGameInstance,
  dealGameRoles,
};
