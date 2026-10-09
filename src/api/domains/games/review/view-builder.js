/**
 * @file view-builder.js - 对局客户端视图投影、展示层装饰与数据脱敏
 * @description 封装观察者玩家列表脱敏、挂起任务与打断请求装配、公开/私有事件历史展示层投影。
 */
'use strict';

const crypto = require('crypto');
const PublicHistory = require('../../../../profiles/display/public-history');
const PrivateDisplays = require('../../../../profiles/display/private-displays');
const ReviewDisplays = require('../../../../reviews/display-copy');
const { extractLiveText } = require('../../../../ai/gateway/transport/stream');
const { scheduler } = require('../../../../ai/scheduling/scheduler');
const { computeScores } = require('../../../../engine/resolution/score');
const { projectReview } = require('../../../../reviews/display');

/**
 * 获取玩家档案在当前对局中快照的英文昵称（兜底查档案库）
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry 或存档文档
 * @returns {string} 英文昵称
 */
function getOwnerEnglishName(api, entry) {
  if (typeof entry.ownerEnglishNameSnapshot === 'string') return entry.ownerEnglishNameSnapshot;
  try {
    return entry.ownerProfileId ? api.profiles.get(entry.ownerProfileId).englishName || '' : '';
  } catch (_) {
    return '';
  }
}

/**
 * 按观察者视角投影座位玩家列表（脱敏未揭示角色，绑定英文名与死亡/警长标记）
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {number|'god'} viewer 观察者视角（god 或 座位号）
 * @param {object} entry 内存对局实体
 * @param {string} ownerEnglishName 英文昵称
 * @returns {Array<object>} 投影后的玩家列表
 */
function projectPlayersForViewer(game, viewer, entry, ownerEnglishName) {
  const isGod = viewer === 'god';
  return game.players.map((p) => {
    const pub = { seat: p.seat, name: p.name, alive: p.alive, isSheriff: p.isSheriff, lostVote: p.lostVote, isHuman: p.isHuman };
    if (p.isHuman && p.name === entry.ownerNicknameSnapshot && ownerEnglishName) pub.englishName = ownerEnglishName;
    const canSeeRole = isGod || game.finished || p.revealed || (viewer !== 'god' && p.seat === viewer);
    if (canSeeRole && p.role) {
      pub.role = p.role;
      pub.revealed = p.revealed;
    }
    return pub;
  });
}

/**
 * 提取当前观察者的挂起交互任务
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {number|'god'} viewer 观察者视角
 * @param {boolean} interactive 是否处于可交互状态
 * @param {boolean} isGod 是否为上帝视角
 * @returns {object|null} 挂起任务描述
 */
function buildPendingTask(game, viewer, interactive, isGod) {
  if (!interactive || !game.pending || isGod || game.pending.seat !== viewer) return null;
  return {
    pendingId: game.pending.id || null,
    task: game.pending.request.task,
    candidates: game.pending.request.candidates || null,
    allowNone: !!game.pending.request.allowNone,
    canExplode: !!game.pending.request.canExplode,
    canWithdraw: !!game.pending.request.canWithdraw,
    extra: game.pending.request.extra || null,
  };
}

/**
 * 提取已排队但未生效的打断请求（自爆、决斗）
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {number|'god'} viewer 观察者视角
 * @param {boolean} interactive 是否处于可交互状态
 * @param {boolean} isGod 是否为上帝视角
 * @returns {object} 打断状态
 */
function buildQueuedInterrupts(game, viewer, interactive, isGod) {
  const isMe = !isGod && viewer;
  return {
    explode: interactive && game.explodeRequest && (!isMe || game.explodeRequest.seat === viewer) ? game.explodeRequest : null,
    duel: interactive && game.duelRequest && (!isMe || game.duelRequest.seat === viewer) ? game.duelRequest : null,
  };
}

/**
 * 装配公开事件展示层副本
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {{ publicDisplays: object, publicDisplaysError?: string }} 展示层映射
 */
function buildPublicGameDisplays(api, entry, viewer) {
  if (!entry.ownerProfileId || !entry.game.started) return { publicDisplays: {} };
  let records = {};
  let publicDisplaysError;
  try {
    if (api.profiles.get(entry.ownerProfileId).archivedAt) return { publicDisplays: {} };
    records = api.historyDisplays.peek(entry.ownerProfileId, entry.game.id);
  } catch (_) {
    publicDisplaysError = 'HISTORY_DISPLAY_STORAGE_FAILED';
  }
  const events = entry.game.visibleEvents(viewer, 0).filter(PublicHistory.isPublicHistoryEvent);
  const publicDisplays = api.liveDisplayCache.project(`${entry.ownerProfileId}:${entry.game.id}:${viewer}`, events, entry.game, records);
  return { publicDisplays, ...(publicDisplaysError ? { publicDisplaysError } : {}) };
}

/**
 * 装配私有事件展示层副本
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {{ privateDisplayScope: string, privateDisplays: object, privateDisplaysError?: string }} 私有展示层映射
 */
function buildPrivateGameDisplays(api, entry, viewer) {
  const scope = PrivateDisplays.scopeOf(viewer);
  const empty = { privateDisplayScope: scope, privateDisplays: {} };
  if (!scope || !entry.ownerProfileId || !entry.game.started) return empty;
  let records = {};
  let privateDisplaysError;
  try {
    const owner = api.profiles.get(entry.ownerProfileId);
    if (!owner || owner.archivedAt) return empty;
    records = api.privateDisplays.peek(entry.ownerProfileId, entry.game.id)[scope] || {};
  } catch (_) {
    privateDisplaysError = 'HISTORY_DISPLAY_STORAGE_FAILED';
  }
  const counts = new Map();
  for (const e of entry.game.events) counts.set(e?.seq, (counts.get(e?.seq) || 0) + 1);
  const events = entry.game.visibleEvents(viewer, 0).filter((e) => counts.get(e?.seq) === 1 && PrivateDisplays.isPrivateDisplayEvent(e, scope));
  const privateDisplays = api.privateDisplayCache.project(`${entry.ownerProfileId}:${entry.game.id}:${scope}`, events, entry.game, records, scope);
  return { privateDisplayScope: scope, privateDisplays, ...(privateDisplaysError ? { privateDisplaysError } : {}) };
}

/**
 * 为复盘对象注入展示层国际化翻译覆盖
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} review 复盘对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 UUID
 * @returns {object} 装饰后的复盘对象
 */
function decorateReviewDisplay(api, review, pid, gid) {
  if (review?.status !== 'done' || !pid) return review;
  try {
    return ReviewDisplays.apply(review, api.reviewDisplays.get(pid, gid));
  } catch (_) {
    return { ...review, displayCopy: null, displayCopyStatus: 'unavailable', displayCopyError: 'REVIEW_DISPLAY_STORAGE_FAILED' };
  }
}

/**
 * 净化实时思考状态文本
 *
 * @param {object|null} live 原始思考状态
 * @returns {object|null} 净化后的思考状态
 */
function cleanLive(live) {
  if (!live) return null;
  return Object.assign({}, live, { text: extractLiveText(live.text) });
}

/**
 * 构建针对特定观察者视角的对局全量/增量渲染视图
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @param {number} after 增量游标
 * @returns {object} 客户端渲染视图对象
 */
function buildViewHelper(api, entry, viewer, after) {
  const { game } = entry;
  const terminal = game.finished || game.forceEnded;
  const interactive = !terminal && !game.paused;
  if (!entry._viewEpoch) entry._viewEpoch = crypto.randomUUID();
  entry._viewRevision = (entry._viewRevision || 0) + 1;
  const events = game.visibleEvents(viewer, after);
  const isGod = viewer === 'god';
  const ownerEnglishName = api.ownerEnglishName(entry);
  const players = projectPlayersForViewer(game, viewer, entry, ownerEnglishName);
  const me = !isGod && viewer ? game.player(viewer) : null;
  let wolfTalk = null;
  if (interactive && game.wolfTalk && game.wolfTalk.active) {
    const iAmWolf = me && game.nightWolves().some((p) => p.seat === me.seat);
    if (isGod || iAmWolf) {
      wolfTalk = { active: true, round: game.wolfTalk.round, rounds: game.wolfTalk.rounds, canTalk: !isGod && !!iAmWolf };
    }
  }
  return {
    gameId: game.id, day: game.day, phase: game.phase, contentLocale: game.contentLocale,
    observation: { epoch: entry._viewEpoch, revision: entry._viewRevision, fullHistory: after === 0 },
    started: game.started, inMemory: api.games.has(game.id), finished: game.finished, winner: game.winner, winReason: game.winReason,
    terminated: game.terminated, terminationReason: game.terminationReason, rulesetId: game.rulesetId, rulesetVersion: game.rulesetVersion,
    boardId: game.boardId, boardVersion: game.boardVersion, rulesDigest: game.rulesDigest, error: entry.error,
    paused: terminal ? null : game.paused || null, players, events,
    pending: buildPendingTask(game, viewer, interactive, isGod),
    queued: buildQueuedInterrupts(game, viewer, interactive, isGod), rules: game.rules, wolfTalk,
    ...api.publicGameDisplays(entry, viewer), ...api.privateGameDisplays(entry, viewer),
    ownerProfileId: entry.ownerProfileId || null, ownerNickname: entry.ownerNicknameSnapshot || null, ownerEnglishName, mock: !!entry.mock,
    score: game.finished ? (entry.score || (entry.score = computeScores(game))) : undefined,
    review: api._withReviewDisplay(projectReview(entry.review, { game, mock: entry.mock, persistence: entry.reviewPersistence }), entry.ownerProfileId, game.id),
    me: me ? { seat: me.seat, name: me.name, role: me.role, alive: me.alive, isSheriff: me.isSheriff, lostVote: me.lostVote, teammates: game.wolves().some((w) => w.seat === me.seat) ? game.wolves().filter((w) => w.alive && w.seat !== me.seat).map((w) => w.seat) : [] } : null,
    live: interactive ? cleanLive(game.liveFor(viewer)) : null,
    memory: interactive ? game.memory || null : null, llmStats: isGod ? game.llmStats : undefined,
    scheduler: isGod ? scheduler.snapshot() : undefined, board: game.board,
  };
}

module.exports = {
  getOwnerEnglishName,
  projectPlayersForViewer,
  buildPendingTask,
  buildQueuedInterrupts,
  buildPublicGameDisplays,
  buildPrivateGameDisplays,
  decorateReviewDisplay,
  cleanLive,
  buildViewHelper,
};

