/**
 * @file view-builder.js - 对局客户端视图投影、展示层装饰与数据脱敏
 * @description 封装观察者玩家列表脱敏、挂起任务与打断请求装配、公开/私有事件历史展示层投影。
 *
 * ## 投影契约
 * 本模块是**只读投影**：除了给对局 Entry 补观察元信息（`_viewEpoch`／`_viewRevision`）
 * 与把算好的评分缓存在 `entry.score` 之外，不改动引擎状态、事件流与展示记录。
 * 返回对象的**字段与顺序就是前端契约**，增删改序都算破坏行为。
 *
 * ## 视角可见性
 * 角色信息只在"上帝视角、对局已结束、该座位已揭示、或观察者本人"四种情况之一下给出；
 * 私有展示按 scope 隔离，公开展示只取公开历史事件。两者各自独立取记录、互不回退。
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
 * 约定：优先用对局 Entry 上的昵称快照（对局期间档案改名不影响已开局的对局）；
 * 快照不是字符串时（含 undefined／null）才回查档案库，查库抛异常一律兜底成空串，
 * 不让"档案被删或存储不可读"把整个视图构建打挂。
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
    // 档案库不可读时按"没有英文名"处理，视图照常构建
    return '';
  }
}

/**
 * 按观察者视角投影座位玩家列表（脱敏未揭示角色，绑定英文名与死亡/警长标记）
 *
 * 约定：公共字段（座位、名字、存活、警长、失去投票权、是否真人）永远给出；
 * 英文名只给"本人席位且昵称快照与当前玩家名一致"的真人，避免把房主英文名错配到别人身上。
 * 角色字段只在 `isGod || game.finished || p.revealed || 观察者本人` 时附带，
 * 且 `revealed` 标记与角色同时给出 —— 未揭示者连字段都不存在，前端据此区分"不知道"与"无角色"。
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {number|'god'} viewer 观察者视角（god 或 座位号）
 * @param {object} entry 内存对局实体
 * @param {string} ownerEnglishName 英文昵称
 * @returns {Array<object>} 投影后的玩家列表
 */
function projectPlayersForViewer(game, viewer, entry, ownerEnglishName) {
  const isGod = viewer === 'god';
  // 逐座位投影：先放公共字段，再按可见性决定是否附带角色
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
 * 约定：只有"可交互（未结束且未暂停）、确实有挂起请求、不是上帝视角、且挂起座位正是观察者本人"
 * 四条同时成立才给出；任一不成立返回 null（不泄露别人正在被问什么）。
 * 请求体里的字段按需补齐：id 缺失给 null，候选列表缺失给 null，三个布尔开关统一 `!!` 归一。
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
 * 约定：仅在可交互时给出；非上帝视角只看到**自己**座位发起的打断，别人的打断一律 null
 * （避免提前暴露夜间行动）。两个字段恒存在，无请求时为 null，前端无需判空字段本身。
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
 * 约定：对局未开局或 Entry 没有归属档案时直接回空映射（不报错）。
 * 读取展示记录失败（存储不可读）与"没有记录"必须区分：失败时回带
 * `publicDisplaysError = HISTORY_DISPLAY_STORAGE_FAILED` 且展示内容为空，而不是整体 5xx；
 * 档案已归档时按"无展示"处理，也不带错误标记。
 * 事件序列只取公开历史事件，投影结果按"档案:对局:视角"缓存。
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
    // 存储不可读：带错误标记继续构建视图，让前端能区分"读不到"与"确实没有"
    publicDisplaysError = 'HISTORY_DISPLAY_STORAGE_FAILED';
  }
  const events = entry.game.visibleEvents(viewer, 0).filter(PublicHistory.isPublicHistoryEvent);
  const publicDisplays = api.liveDisplayCache.project(`${entry.ownerProfileId}:${entry.game.id}:${viewer}`, events, entry.game, records);
  return { publicDisplays, ...(publicDisplaysError ? { publicDisplaysError } : {}) };
}

/**
 * 读取该档案该对局的私有展示记录（按视角 scope 取一层）
 *
 * 约定：档案不存在或已归档时返回 `{ missing: true }`，调用方据此回空展示（不是错误）；
 * 读取抛异常（如目录不可读）时返回 `{ records: {}, error: 'HISTORY_DISPLAY_STORAGE_FAILED' }`，
 * 让响应体带上 `privateDisplaysError` 而不是整体 5xx —— "读不到"与"没有"必须区分开。
 * 该 scope 下没有任何记录时回空对象而不是 undefined，保证调用方拿到可用对象。
 *
 * @param {object} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @param {string} scope 视角作用域
 * @returns {{missing?: boolean, records?: object, error?: string}} 读取结果
 */
function loadPrivateDisplayRecords(api, entry, scope) {
  try {
    const owner = api.profiles.get(entry.ownerProfileId);
    if (!owner || owner.archivedAt) return { missing: true };
    return { records: api.privateDisplays.peek(entry.ownerProfileId, entry.game.id)[scope] || {} };
  } catch (_) {
    // 存储不可读：回空记录 + 错误标记，由调用方决定如何呈现
    return { records: {}, error: 'HISTORY_DISPLAY_STORAGE_FAILED' };
  }
}

/**
 * 选出该视角可见且序号唯一的私有展示事件
 *
 * 约定：同一 seq 在整局事件流里出现多次时整条丢弃 —— 重复 seq 说明事件被重放或合并过，
 * 无法确定该投影哪一条，宁可少展示也不给出错位的私有信息。本函数只读，不改动事件流。
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @param {string} scope 视角作用域
 * @returns {object[]} 过滤后的事件序列
 */
function selectUniquePrivateEvents(entry, viewer, scope) {
  const counts = new Map();
  for (const e of entry.game.events) counts.set(e?.seq, (counts.get(e?.seq) || 0) + 1);
  // 只保留出现一次、且属于该视角私有展示的事件
  return entry.game.visibleEvents(viewer, 0).filter((e) => counts.get(e?.seq) === 1 && PrivateDisplays.isPrivateDisplayEvent(e, scope));
}

/**
 * 装配私有事件展示层副本
 *
 * 约定：视角无法映射成 scope（如上帝视角）、Entry 没有归属档案、或对局未开局时，
 * 一律回 `{ privateDisplayScope, privateDisplays: {} }`（scope 照样给出，可能为 null）。
 * 档案不存在或已归档同样按空展示处理且**不带**错误标记；只有存储不可读才回带
 * `privateDisplaysError`。投影结果按"档案:对局:scope"缓存，与公开展示各自独立。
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
  const loaded = loadPrivateDisplayRecords(api, entry, scope);
  if (loaded.missing) return empty;
  const events = selectUniquePrivateEvents(entry, viewer, scope);
  const cacheKey = `${entry.ownerProfileId}:${entry.game.id}:${scope}`;
  const privateDisplays = api.privateDisplayCache.project(cacheKey, events, entry.game, loaded.records, scope);
  return { privateDisplayScope: scope, privateDisplays, ...(loaded.error ? { privateDisplaysError: loaded.error } : {}) };
}

/**
 * 为复盘对象注入展示层国际化翻译覆盖
 *
 * 约定：复盘未完成（status 不是 done）或没有档案 id 时原样返回入参，不复制、不加工。
 * 注入失败（存储不可读）时**不抛异常**，而是回一个带
 * `displayCopy: null`、`displayCopyStatus: 'unavailable'`、`displayCopyError` 的浅拷贝，
 * 让复盘主体照常返回 —— 翻译缺失不该让整个复盘不可读。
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
    // 翻译存储不可读：降级成"无展示翻译"，复盘主体照常返回
    return { ...review, displayCopy: null, displayCopyStatus: 'unavailable', displayCopyError: 'REVIEW_DISPLAY_STORAGE_FAILED' };
  }
}

/**
 * 净化实时思考状态文本
 *
 * 约定：入参为空时原样返回（含 null／undefined）；否则**浅拷贝**后只替换 `text` 字段，
 * 其余字段原样保留，绝不改动引擎持有的对象本身。
 *
 * @param {object|null} live 原始思考状态
 * @returns {object|null} 净化后的思考状态
 */
function cleanLive(live) {
  if (!live) return null;
  return Object.assign({}, live, { text: extractLiveText(live.text) });
}

/**
 * 装配狼人夜间频道状态
 *
 * 约定：只有"可交互（未结束且未暂停）且频道处于激活状态"时才可能给出；其余一律 null，
 * 连"是否存在频道"都不泄露。能看的人只有上帝与狼人本人；其中**上帝只读**
 * （canTalk 恒 false），狼人本人可发言。round／rounds 原样透传，用于前端显示轮次进度。
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {object|null} me 观察者本人的玩家对象（上帝视角为 null）
 * @param {boolean} interactive 是否处于可交互状态
 * @param {boolean} isGod 是否为上帝视角
 * @returns {object|null} 夜间频道状态
 */
function buildWolfTalk(game, me, interactive, isGod) {
  if (!interactive || !game.wolfTalk || !game.wolfTalk.active) return null;
  // 判断本人是不是狼：只有坐在狼席上的观察者才算
  const iAmWolf = me && game.nightWolves().some((p) => p.seat === me.seat);
  if (!isGod && !iAmWolf) return null;
  // 能看的人里只有狼人本人能发言，上帝只读
  return { active: true, round: game.wolfTalk.round, rounds: game.wolfTalk.rounds, canTalk: !isGod && !!iAmWolf };
}

/**
 * 装配"我"的席位视图
 *
 * 约定：没有"我"（上帝视角或 viewer 为 0／falsy）时返回 null，字段整体缺席。
 * 狼人视角额外带存活队友座位列表：**不含自己**、只列存活者、顺序沿用引擎的狼序；
 * 非狼人视角 `teammates` 恒为空数组（字段存在，避免前端分支判空）。
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {object|null} me 观察者本人的玩家对象
 * @returns {object|null} 本人席位视图
 */
function buildSelfView(game, me) {
  if (!me) return null;
  // 判断我是不是狼：决定要不要给出存活队友座位
  const isWolf = game.wolves().some((w) => w.seat === me.seat);
  return {
    seat: me.seat, name: me.name, role: me.role, alive: me.alive, isSheriff: me.isSheriff, lostVote: me.lostVote,
    // 狼人只列存活且不是自己的队友座位；非狼人给空数组
    teammates: isWolf ? game.wolves().filter((w) => w.alive && w.seat !== me.seat).map((w) => w.seat) : [],
  };
}

/**
 * 取对局评分（懒计算并缓存到 Entry）
 *
 * 约定：只有对局已结束才给出评分，未结束时返回 undefined（字段仍出现在返回对象里，
 * JSON 序列化后消失，与既有响应形状一致）。评分结果缓存到 `entry.score`，
 * 同一对局后续构建不再重复计算 —— 这是本模块对 Entry 的既定写入之一。
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {object} entry 内存对局 Entry
 * @returns {object|undefined} 评分结果或 undefined
 */
function buildScoreField(game, entry) {
  if (!game.finished) return undefined;
  return entry.score || (entry.score = computeScores(game));
}

/**
 * 装配视图观察元信息（并对 Entry 做既定写入）
 *
 * 约定：`epoch` 在该 Entry 首次构建视图时生成一次并**此后保持不变**（前端据此判断
 * 是否换了观察会话）；`revision` 每次构建自增 1（前端据此判断增量是否可用、是否漏帧）；
 * `fullHistory` 仅在 `after === 0`（全量拉取）时为 true。
 * 本函数会写 `entry._viewEpoch` 与 `entry._viewRevision`，是视图构建的既定副作用，
 * 且必须在读取事件序列之前完成，以免前端看到"增量里没有、全量里也没有"的窗口。
 *
 * @param {object} entry 内存对局 Entry
 * @param {number} after 增量游标
 * @returns {{epoch: string, revision: number, fullHistory: boolean}} 观察元信息
 */
function buildObservationField(entry, after) {
  if (!entry._viewEpoch) entry._viewEpoch = crypto.randomUUID();
  entry._viewRevision = (entry._viewRevision || 0) + 1;
  return { epoch: entry._viewEpoch, revision: entry._viewRevision, fullHistory: after === 0 };
}

/**
 * 装配档案归属字段
 *
 * 约定：`ownerProfileId` 与 `ownerNickname` 缺失时统一给 null（字段恒存在）；
 * `ownerEnglishName` 是已算好的英文昵称（可能为空串，与"缺失"语义不同，故不兜成 null）；
 * `mock` 归一成布尔，标识这是模拟对局而非真实对局。
 *
 * @param {object} entry 内存对局 Entry
 * @param {string} ownerEnglishName 英文昵称
 * @returns {{ownerProfileId: string|null, ownerNickname: string|null, ownerEnglishName: string, mock: boolean}} 归属字段
 */
function buildOwnerFields(entry, ownerEnglishName) {
  return {
    ownerProfileId: entry.ownerProfileId || null,
    ownerNickname: entry.ownerNicknameSnapshot || null,
    ownerEnglishName,
    mock: !!entry.mock,
  };
}

/**
 * 装配只在特定条件下才有值的实时字段
 *
 * 约定：对局已结束／强制结束／暂停时（interactive 为 false）`live` 与 `memory` 一律 null，
 * 不泄露最后的思考残留；`llmStats` 与 `scheduler` 只对上帝视角开放，
 * 其余视角为 undefined（JSON 序列化后字段消失）。
 * `live` 经 `cleanLive` 净化，只读投影，不改动引擎持有的实时状态对象。
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @param {number|'god'} viewer 观察者视角
 * @param {boolean} interactive 是否处于可交互状态
 * @param {boolean} isGod 是否为上帝视角
 * @returns {{live: object|null, memory: object|null, llmStats: object|undefined, scheduler: object|undefined}} 实时字段
 */
function buildLiveFields(game, viewer, interactive, isGod) {
  return {
    live: interactive ? cleanLive(game.liveFor(viewer)) : null,
    memory: interactive ? game.memory || null : null,
    llmStats: isGod ? game.llmStats : undefined,
    scheduler: isGod ? scheduler.snapshot() : undefined,
  };
}

/**
 * 结算后对所有视角公开的聚合用量：只保留四个计数，绝不带内部统计对象。
 * @param {object|undefined} stats 引擎 llmStats
 * @returns {{calls:number,promptTokens:number,cachedTokens:number,completionTokens:number}|undefined}
 */
function publicUsageStats(stats) {
  if (!stats) return undefined;
  /** 归一成非负整数 */
  function count(value) { return Math.max(0, Number(value) || 0); }
  return {
    calls: count(stats.calls),
    promptTokens: count(stats.promptTokens),
    cachedTokens: count(stats.cachedTokens),
    completionTokens: count(stats.completionTokens),
  };
}

/**
 * 构建针对特定观察者视角的对局全量/增量渲染视图
 *
 * 装配约定（字段与顺序即前端契约）：先算 `terminal`／`interactive`，再补观察元信息
 * （写 `_viewEpoch`／`_viewRevision`，必须早于读事件），随后读事件、玩家投影与本人席位；
 * `paused` 只在未终局时给出（终局恒 null）；挂起任务与打断请求按视角脱敏；
 * 公开与私有展示层各自展开合并（同名键由后者覆盖，两者键名不重叠）；
 * 评分懒计算并缓存，实时字段按可交互性与视角裁剪。
 * 本函数不做异常兜底：存储类错误已在各展示层装配里降级成错误标记字段。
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
  const observation = buildObservationField(entry, after);
  const events = game.visibleEvents(viewer, after);
  const isGod = viewer === 'god';
  const ownerEnglishName = api.ownerEnglishName(entry);
  const players = projectPlayersForViewer(game, viewer, entry, ownerEnglishName);
  const me = !isGod && viewer ? game.player(viewer) : null;
  const wolfTalk = buildWolfTalk(game, me, interactive, isGod);
  return {
    gameId: game.id, day: game.day, phase: game.phase, contentLocale: game.contentLocale,
    observation,
    started: game.started, inMemory: api.games.has(game.id), finished: game.finished, winner: game.winner, winReason: game.winReason,
    terminated: game.terminated, terminationReason: game.terminationReason, rulesetId: game.rulesetId, rulesetVersion: game.rulesetVersion,
    boardId: game.boardId, boardVersion: game.boardVersion, rulesDigest: game.rulesDigest, error: entry.error,
    paused: terminal ? null : game.paused || null, players, events,
    pending: buildPendingTask(game, viewer, interactive, isGod),
    queued: buildQueuedInterrupts(game, viewer, interactive, isGod), rules: game.rules, wolfTalk,
    ...api.publicGameDisplays(entry, viewer), ...api.privateGameDisplays(entry, viewer),
    ...buildOwnerFields(entry, ownerEnglishName),
    score: buildScoreField(game, entry),
    usageStats: terminal ? publicUsageStats(game.llmStats) : undefined,
    review: api._withReviewDisplay(projectReview(entry.review, { game, mock: entry.mock, persistence: entry.reviewPersistence }), entry.ownerProfileId, game.id),
    me: buildSelfView(game, me),
    ...buildLiveFields(game, viewer, interactive, isGod),
    board: game.board,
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
