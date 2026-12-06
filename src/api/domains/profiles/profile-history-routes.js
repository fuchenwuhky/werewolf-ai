/**
 * @file profile-history-routes.js - 已结束对局的公开与私密只读事件历史分页查询
 * @description 处理 GET /api/profiles/:id/games/:gid/history 与 /history/private 端点。
 */
'use strict';

const path = require('path');
const PublicHistory = require('../../../profiles/display/public-history');
const PrivateHistory = require('../../../profiles/display/private-history');
const PrivateDisplays = require('../../../profiles/display/private-displays');
const HistoryDisplays = require('../../../profiles/display/history-displays');
const { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX } = require('../../constants');
const { parsePagingInt } = require('./profile-stats-routes');

/**
 * 公开历史附带的聚合用量：只保留四个计数，不暴露内部统计或任何密钥。
 * @param {object|undefined} game 已结束对局
 * @returns {{calls:number,promptTokens:number,cachedTokens:number,completionTokens:number}|undefined}
 */
function usageStatsOf(game) {
  const stats = game && game.llmStats;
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
 * 构造历史查询的拒绝错误：`code` 只给 HTTP 层定状态码，`message` 是面向用户的中文原因。
 *
 * 约定：这里刻意**不设** `errorCode`——本文件的历史查询失败语义只靠 `code` 传递，
 * 与展示层 `HistoryDisplays.fail` 的「code + errorCode」双字段形态不同，调用方不得混用：
 * 一旦补上 errorCode，响应体就会多出一个字段，等于改契约。
 *
 * @param {number} code HTTP 状态码
 * @param {string} message 面向用户的失败原因
 * @returns {never} 始终抛出，不返回
 */
function rejectHistory(code, message) {
  throw Object.assign(new Error(message), { code });
}

/**
 * 校验档案与对局 ID 是否可查询（先于任何 IO 与存档读取）。
 *
 * 行为与约定：
 *   · 已归档档案一律 404 —— 归档后该档案的历史不再对外存在，与「档案不存在」同形；
 *   · gameId 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`：既限定存档文件名白名单，
 *     也挡住 `..`、绝对路径与路径分隔符注入。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @returns {void} 不合法即抛错
 */
function assertHistoryTargetReadable(api, pid, gameId) {
  if (api.profiles.get(pid).archivedAt) rejectHistory(404, '该档案已归档');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(gameId))) rejectHistory(400, 'gameId 非法');
}

/**
 * 读取该对局的两份来源：磁盘存档（严格读）与内存中的进行中对局。
 *
 * 行为与约定：纯读取——不构造 Game、不改写存档文件；磁盘读失败**不在这里报错**，
 * 只把 `read` 结果原样带给归属判定，由它区分「文件不存在」与「文件损坏」两种失败语义。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} gameId 对局 ID
 * @returns {{file: string, read: object, doc: object|null, live: object|null}} 来源快照
 */
function readHistorySources(api, gameId) {
  const file = path.join(api.saveDir, gameId + '.json');
  const read = api._readSaveDocStrict(file);
  return { file, read, doc: read.ok ? read.doc : null, live: api.games.get(gameId) || null };
}

/**
 * 把「磁盘存档损坏」翻译成 500：只在读失败且**不是**文件不存在时成立。
 *
 * 为什么单独成函数：归属判定里「损坏」必须先于「不存在」上报，否则一份坏存档会被
 * 谎报成 404，用户看到的是「没有这局」而不是「这局读不出来」。
 *
 * @param {object} read `_readSaveDocStrict` 的返回结果
 * @returns {void} 损坏即抛错
 */
function rejectCorruptHistory(read) {
  if (!read.ok && !read.missing) rejectHistory(500, '存档损坏，无法读取该对局历史：' + read.error);
}

/**
 * 校验对局归属：磁盘文档与内存对局都只认 `ownerProfileId === pid` 的那一份。
 *
 * 失败语义（顺序即判定顺序，调用方据此定状态码）：
 *   · 内存里有一局同名对局但不属于该档案 → 404，不给归属探针；
 *   · 两份来源都不属于该档案 → 存档损坏报 500，否则一律 404
 *     （「不存在」与「不是你的」对外同形，避免用状态码探测他人在此是否有对局）。
 *
 * @param {string} pid 档案 UUID
 * @param {{read: object, doc: object|null, live: object|null}} src 来源快照
 * @returns {void} 不合法即抛错
 */
function assertHistoryOwnership(pid, src) {
  const { read, doc, live } = src;
  if (live?.game && live.ownerProfileId !== pid) rejectHistory(404, '对局不存在或不属于该档案');
  if ((!doc || doc.ownerProfileId !== pid) && (!live?.game || live.ownerProfileId !== pid)) {
    rejectCorruptHistory(read);
    rejectHistory(404, '对局不存在或不属于该档案');
  }
}

/**
 * 校验对局是否已结束；`allowLive` 只对「属于该档案且已开始」的进行中对局放行。
 *
 * 行为与约定：已结束判定优先看内存对局（进行中的局在内存里可能比磁盘新），没有内存对局才看磁盘文档；
 * 两者都不算已结束、又不满足放行条件时一律 409 —— 历史只对已结束对局开放，进行中的局走实时视图。
 * 注意 `allowLive` **不能**放宽归属：别人的进行中对局仍会被上一步挡在 404。
 *
 * @param {string} pid 档案 UUID
 * @param {{doc: object|null, live: object|null}} src 来源快照
 * @param {boolean} allowLive 是否允许进行中的对局
 * @returns {void} 不允许即抛错
 */
function assertHistoryFinished(pid, src, allowLive) {
  const { doc, live } = src;
  if (live?.game ? live.game.finished : doc?.game?.finished) return;
  if (allowLive && live?.ownerProfileId === pid && live.game.started) return;
  rejectHistory(409, '该对局尚未结束，历史仅对已结束对局开放');
}

/**
 * 列出三处候选事件流，按优先级排列：内存对局 → 磁盘文档 → 磁盘锚点。
 *
 * 行为与约定：只取数组形态的字段，缺失与非法形态一律留 `undefined` 交给挑选步骤，
 * 本函数不做合法性判断，避免在这里静默丢掉可疑事件。
 *
 * @param {{doc: object|null, live: object|null}} src 来源快照
 * @returns {Array<Array|undefined>} 候选事件流（长度恒为 3）
 */
function historyEventLists(src) {
  const { doc, live } = src;
  return [live?.game?.events, doc?.game?.events, doc?.anchor?.events];
}

/**
 * 从候选事件流里挑出可用的那一份；三处都没有数组即 500。
 *
 * 挑选约定：优先取**非空数组**（空数组表示「这一份没有事件」，继续往后找），
 * 都不非空时退回第一个数组（允许合法的空事件流，此时历史为空而不是报错）；
 * 三处都没有数组说明存档结构损坏，500 并在消息里带上存档文件名便于定位。
 *
 * @param {{file: string, doc: object|null, live: object|null}} src 来源快照
 * @returns {Array} 事件流
 */
function resolveHistoryEvents(src) {
  const lists = historyEventLists(src);
  // 第一轮只认非空数组（空数组表示这一份没有事件，继续往后找）
  const events = lists.find((x) => Array.isArray(x) && x.length) || lists.find(Array.isArray);
  if (!events) rejectHistory(500, '存档缺少事件流（' + path.basename(src.file) + '），无法生成该对局历史');
  return events;
}

/**
 * 校验并获取特定档案名下对局的公开历史源数据。
 *
 * 行为与约定：
 *   · **只读**：不构造 Game、不改写存档，读历史不得触发任何内存侧重建（否则会连带重建 AI 记忆）；
 *   · 归属只认 `ownerProfileId`，不属于该档案的对局与不存在的对局对外同形（都 404）；
 *   · `allowLive` 为真时允许「属于该档案且已开始」的进行中对局，供实时展示读取；
 *   · 事件流按 内存对局 → 磁盘文档 → 磁盘锚点 的优先级挑选，返回值保留原始来源字段。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gameId 对局 ID
 * @param {boolean} [allowLive=false] 是否允许进行中对局
 * @returns {object} 历史数据源结构
 */
function ownedPublicHistory(api, pid, gameId, allowLive = false) {
  assertHistoryTargetReadable(api, pid, gameId);
  const src = readHistorySources(api, gameId);
  assertHistoryOwnership(pid, src);
  assertHistoryFinished(pid, src, allowLive);
  const events = resolveHistoryEvents(src);
  const { doc, live } = src;
  return {
    game: live?.game || doc.game,
    events,
    savedReview: live ? live.review : doc.review,
    mock: live ? live.mock : doc.mock,
    persistence: live ? live.reviewPersistence : 'saved',
  };
}

/**
 * 校验凭证并获取私密历史数据源结构。
 *
 * 授权判定（本文件唯一的私密可见性入口，语义不得放宽）：
 *   1. 令牌必须是本档案、本对局签发的有效租约，否则 403；
 *   2. 对局必须已结束、磁盘/内存记录的 `game.id` 必须与请求的 gid 一致；
 *   3. 租约绑定的**来源指纹**必须与当前来源一致 —— 存档被改、被替换、被重导入后
 *      旧令牌一律失效，防止用旧授权读到改动后的私密内容。
 *   三项任一不成立都抛同一种 403，不区分具体原因（不给令牌猜测面）。
 * 返回的 `scope` 只来自租约本身，不接受请求参数指定，因此调用方无法自选观众视角。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {string} token 私密授权令牌
 * @returns {object} 私密数据源结构（含 scope）
 */
function privateHistorySource(api, pid, gid, token) {
  const lease = api.historyCapabilities.read(token, pid, gid);
  const source = ownedPublicHistory(api, pid, gid);
  if (source.game.finished !== true || source.game.id !== gid || PrivateHistory.sourceIdentity(source) !== lease.sourceIdentity) {
    throw HistoryDisplays.fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
  }
  return { ...source, scope: lease.scope };
}

/**
 * 处理 GET /api/profiles/:id/games/:gid/history 公开对局历史查询。
 *
 * 契约与约定：
 *   · 分页是**游标式**：`after` 是排他下界，`limit` 收敛到 1..HISTORY_PAGE_MAX（超限被钳制而不是报错）；
 *   · `after`／`limit` 非法一律 400，`displayLocale` 只接受 en-US 与 zh-CN；
 *   · 只下发公开事件（visibleTo 为 all），私密事件的正文与 data 绝不出现；
 *   · `total`/`hasMore` 相对**游标之后**的剩余量计算，`nextAfter` 是本页最后一条的 seq，
 *     空页时回退为请求的 after，保证客户端游标单调不倒退；
 *   · 失败语义：归档/非本档案/不存在 404、非法 gameId 或游标 400、未结束 409、存档损坏 500。
 *
 * 参数处理：公开签名仍是 5 个位置参数（api, res, pid, gameId, query），为满足参数上限
 * 只把后两位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...*} rest 位置参数续段：依次为 gameId、query（URLSearchParams）
 * @returns {Promise<any>|any} 响应结果
 */
function handleProfileGameHistory(api, res, pid, ...rest) {
  const [gameId, query] = rest;
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(gameId))) {
      return api.json(res, 400, { error: 'gameId 非法' });
    }
    const after = parsePagingInt(query, 'after', 0);
    if (after.error) return api.json(res, 400, { error: after.error });
    const limit = parsePagingInt(query, 'limit', HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX);
    if (limit.error) return api.json(res, 400, { error: limit.error });
    const displayLocale = query.get('displayLocale');
    // 展示语言只认中文与英文两套；其它值一律 400，不做静默回退
    if (displayLocale && !['en-US', 'zh-CN'].includes(displayLocale)) {
      return api.json(res, 400, { error: 'Invalid displayLocale' });
    }

    const history = api._ownedPublicHistory(pid, gameId);
    // 只保留公开事件：visibleTo 为座位或 god 的私密事件不得进入公开历史
    const pub = history.events.filter((e) => PublicHistory.isPublicHistoryEvent(e) && Number.isFinite(Number(e.seq)));
    // 显式按 seq 升序（就地排序上面新生成的数组，不触碰源事件流）：
    // 分页游标依赖 seq 单调，物理顺序不可信，非连续 seq 按原顺序分页会漏项
    pub.sort((a, b) => Number(a.seq) - Number(b.seq));
    // 游标之后的事件才算下一页：after 由客户端回传上一次响应的 nextAfter
    const tail = pub.filter((e) => Number(e.seq) > after.value);
    const records = displayLocale ? api.historyDisplays.get(pid, gameId) : null;
    // 投影本页：只有带 displayLocale 时才把已存的展示副本套回行上，否则只给原始投影行
    const page = tail.slice(0, limit.value).map((e) => {
      const row = PublicHistory.projectPublicHistoryRow(e, history.game, !!displayLocale);
      return records ? HistoryDisplays.applyDisplay(row, records) : row;
    });
    const nextAfter = page.length ? page[page.length - 1].seq : after.value;
    return api.json(res, 200, {
      gameId,
      finished: true,
      rows: page,
      total: tail.length,
      hasMore: page.length < tail.length,
      after: after.value,
      limit: limit.value,
      nextAfter,
      usageStats: usageStatsOf(history.game),
    });
  } catch (e) {
    // 兜底失败：状态码取错误自带的 code（没有则 500），响应体只带 error、不带 errorCode
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

/**
 * 校验私密历史授权申请体，并返回请求声明的观众作用域。
 *
 * 行为与约定（fail-closed）：body 必须是普通对象；`viewerScope` 只接受 'player' 与 'god'；
 * 选 god 时必须显式 `confirmGod === true` —— 上帝视角能看到全部私密内容，不能靠默认值放行。
 * 任一不成立都抛同一种 400，不区分具体原因。
 *
 * @param {object} body 请求体
 * @returns {string} 请求声明的观众作用域（'player' 或 'god'）
 */
function parsePrivateAccessRequest(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !['player', 'god'].includes(body.viewerScope) ||
    (body.viewerScope === 'god' && body.confirmGod !== true)
  ) {
    throw HistoryDisplays.fail(400, 'HISTORY_PRIVATE_ACCESS_INVALID');
  }
  return body.viewerScope;
}

/**
 * 从对局中解析唯一真人座位对应的私密作用域。
 *
 * 授权判定（不得放宽）：本局必须**恰好一名**真人，其座位必须是 1..128 的整数，
 * 且该座位在对局玩家清单里**恰好出现一次**。三条任一不成立都抛 404
 * HISTORY_PRIVATE_PLAYER_UNAVAILABLE —— 宁可拒绝也不替用户猜一个座位，
 * 否则等于把某个陌生人的私密视角签发出去。
 *
 * @param {object} source 公开历史源数据（含 game.players）
 * @returns {string} 该真人座位对应的私密作用域（player:N）
 */
function resolvePlayerScope(source) {
  // 只认显式标记 isHuman === true 的玩家；不靠座位号或名字推断真人
  const humans = (source.game.players || []).filter((p) => p?.isHuman === true);
  if (humans.length !== 1) throw HistoryDisplays.fail(404, 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE');
  const seat = humans[0].seat;
  // 座位必须是 1..128 的整数：越界或缺失都说明存档不可信，不猜默认座位
  if (!Number.isInteger(seat) || seat < 1 || seat > 128) throw HistoryDisplays.fail(404, 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE');
  // 同一座位出现多次即歧义：无法判定该把私密视角签给谁
  if (source.game.players.filter((p) => p?.seat === seat).length !== 1) throw HistoryDisplays.fail(404, 'HISTORY_PRIVATE_PLAYER_UNAVAILABLE');
  return PrivateDisplays.scopeOf(seat);
}

/**
 * 处理 POST /api/profiles/:id/games/:gid/history/private/access 申请私密历史授权。
 *
 * 契约与约定：
 *   · 申请体非法（含选 god 未确认）一律 400；
 *   · 对局必须已结束且 `game.id` 与请求 gid 一致，否则 409／500；
 *   · 选 player 时按「唯一真人座位」解析作用域，解析不出即 404，绝不回退成 god；
 *   · 成功时由 `historyCapabilities` 签发**绑定本档案 + 本对局 + 来源指纹**的租约，
 *     响应体形状由签发方决定（token／viewerScope／expiresAt），本函数不增删字段。
 *
 * 参数处理：公开签名仍是 5 个位置参数（api, res, pid, gid, body），为满足参数上限
 * 只把后两位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...*} rest 位置参数续段：依次为 gid、body（请求体）
 * @returns {Promise<any>|any} 响应结果
 */
function handleProfilePrivateHistoryAccess(api, res, pid, ...rest) {
  const [gid, body] = rest;
  try {
    const viewerScope = parsePrivateAccessRequest(body);
    const source = api._ownedPublicHistory(pid, gid);
    if (source.game.finished !== true) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    if (source.game.id !== gid) throw HistoryDisplays.fail(500, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    // 只有显式选 player 才去解析真人座位；选 god 不需要对局里有真人
    const scope = viewerScope === 'player' ? resolvePlayerScope(source) : 'god';
    return api.json(
      res,
      200,
      api.historyCapabilities.issue({
        profileId: pid,
        gameId: gid,
        scope,
        sourceIdentity: PrivateHistory.sourceIdentity(source),
      })
    );
  } catch (e) {
    // 失败响应体恒为 error + errorCode（errorCode 为 undefined 时序列化会省略该键），状态码取错误自带 code
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

/**
 * 统计私密事件流里每个 seq 的出现次数，供「seq 是否唯一」判定使用。
 *
 * 行为与约定：seq 缺失的事件同样按 `undefined` 归组 —— 归组只做统计、不做合法性判断，
 * 判定留给调用方，避免这里静默丢掉可疑事件而放过歧义来源。
 *
 * @param {Array} events 源事件清单
 * @returns {Map<number|undefined, number>} seq → 出现次数
 */
function countHistorySeqs(events) {
  const counts = new Map();
  for (const e of events) counts.set(e?.seq, (counts.get(e?.seq) || 0) + 1);
  return counts;
}

/**
 * 取出对该观察者可见的私密事件，按 seq 升序排列；同一 seq 出现多次即 409 歧义。
 *
 * 可见性判定完全交给 `PrivateHistory.isPrivateHistoryEvent`（本函数不自行推断可见性），
 * 因此「事件是否存在」不会绕过授权从本函数泄露。歧义判定按**全部事件**的出现次数做，
 * 不看这条重复事件对本观众是否可见 —— 否则重复的不可见事件会变成私密记录存在性的探针。
 *
 * @param {object} source 私密历史源数据（含 events 与 scope）
 * @returns {Array} 本作用域可见且按 seq 升序排列的事件
 */
function visiblePrivateEvents(source) {
  const counts = countHistorySeqs(source.events);
  // 只保留本作用域可见的私密事件：不可见事件既不下发也不参与排序
  const visible = source.events.filter((e) => PrivateHistory.isPrivateHistoryEvent(e, source.scope)).sort((a, b) => a.seq - b.seq);
  // 同一 seq 出现多次即视为歧义（同一条证词挂在两条时间线上），一律拒绝而不是任选一条
  if (visible.some((e) => counts.get(e.seq) !== 1)) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
  return visible;
}

/**
 * 把私密事件投影成本作用域可见的展示行。
 *
 * 行为与约定：逐行投影；只有 `presentation.editable` 为真的行才套用已存展示副本
 * （`applyDisplay` 会就地改写行对象并回填 englishText 与 displayStatus），
 * 不可编辑的行保持投影原文，避免把别的观众或不可编辑内容的译文混进来。
 *
 * @param {object} source 私密历史源数据（提供 game 与 scope）
 * @param {Array} tail 本页要投影的事件（已按 seq 升序并截取）
 * @param {object} records 本作用域的已存展示记录表
 * @returns {Array} 投影后的展示行
 */
function projectPrivateHistoryRows(source, tail, records) {
  // 逐行投影：行不可编辑时原样返回，不做任何展示层回填
  return tail.map((e) => {
    const row = PrivateHistory.projectPrivateHistoryRow(e, source.game, source.scope);
    return row.presentation.editable ? HistoryDisplays.applyDisplay(row, records, source.scope) : row;
  });
}

/**
 * 处理 GET /api/profiles/:id/games/:gid/history/private 获取私密历史列表。
 *
 * 契约与约定：
 *   · 授权判定完全由 `_privateHistorySource` 负责（令牌 + 已结束 + 来源指纹），
 *     本函数不额外放宽也不额外收紧；无令牌、坏令牌、跨档案、跨对局一律 403；
 *   · `after`／`limit`／`displayLocale` 三者任一非法都按同一种 400 处理，不透露具体是哪一个；
 *   · 分页是游标式：`total`/`hasMore` 相对游标之后的剩余量计算，`nextAfter` 取本页最后一条的 seq，
 *     空页时回退为请求的 after；同一 seq 出现多次 409；
 *   · 响应体固定给出 `viewerScope`，让前端知道拿到的是哪个观众视角的副本。
 *
 * 参数处理：公开签名仍是 5 个位置参数（api, res, pid, gid, query），为满足参数上限
 * 只把后两位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...*} rest 位置参数续段：依次为 gid、query（含 token/after/limit/displayLocale）
 * @returns {Promise<any>|any} 响应结果
 */
function handleProfilePrivateHistory(api, res, pid, ...rest) {
  const [gid, query] = rest;
  try {
    const source = api._privateHistorySource(pid, gid, query.get('token'));
    const after = parsePagingInt(query, 'after', 0);
    const limit = parsePagingInt(query, 'limit', HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX);
    // 分页与展示语言必须同时合法：任一不合法都按同一种 400 处理，不透露具体是哪一个
    if (after.error || limit.error || (query.get('displayLocale') && !['en-US', 'zh-CN'].includes(query.get('displayLocale')))) {
      throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    }
    const visible = visiblePrivateEvents(source);
    // 游标之后的事件才算下一页：after 由客户端回传上一次响应的 nextAfter
    const tail = visible.filter((e) => e.seq > after.value);
    const records = api.privateDisplays.get(pid, gid)[source.scope] || {};
    const rows = projectPrivateHistoryRows(source, tail.slice(0, limit.value), records);
    return api.json(res, 200, {
      gameId: gid,
      finished: true,
      viewerScope: source.scope,
      rows,
      total: tail.length,
      hasMore: rows.length < tail.length,
      after: after.value,
      limit: limit.value,
      nextAfter: rows.length ? rows[rows.length - 1].seq : after.value,
    });
  } catch (e) {
    // 失败响应体恒为 error + errorCode（errorCode 为 undefined 时序列化会省略该键），状态码取错误自带 code
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

module.exports = {
  handleProfileGameHistory,
  handleProfilePrivateHistoryAccess,
  handleProfilePrivateHistory,
  ownedPublicHistory,
  privateHistorySource,
};
