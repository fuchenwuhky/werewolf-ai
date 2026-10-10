/**
 * @file stream-routes.js - Server-Sent Events (SSE) 实时流式推送路由
 * @description 处理 GET /api/games/:id/stream 订阅、廉价变更指纹比对、增量推送与心跳保活。
 *
 * 语义要点（改动前请先读这里）：
 *   · **两级指纹**：`computeCheapSignature`（每 500ms 跑，只读标量，便宜）先挡掉绝大多数空转；
 *     只有它变了才构造完整视图并算 `computeStreamSignature`（贵）。两级指纹的**元素顺序即语义**，
 *     调整顺序等于改变指纹，会导致"该推的不推"或"每拍都推"；
 *   · **写完再记状态**：`st.sig`／`st.after` 在**成功写出之后**才更新，写失败即断流，
 *     绝不出现"状态已推进但客户端没收到"；
 *   · **结束帧只发一次**：`sawFinished` 保证对局结束后只补发一次 `event: end`；
 *   · **断流必须回收**：任何异常路径都要走 `dropStream`（从 `api.streams` 摘除并 `res.end()`），
 *     否则连接与内存都会泄漏。
 */
'use strict';

const PrivateDisplays = require('../../profiles/display/private-displays');
const LiveDisplays = require('../../profiles/display/live-displays');
const { STREAM_PING_TICKS } = require('../constants');

/**
 * 廉价指纹的"对局标量"部分（顺序即指纹语义，不要调整）。
 *
 * @param {object} g 对局对象
 * @returns {Array} 标量片段
 */
function cheapGameParts(g) {
  return [...cheapTurnParts(g), ...cheapPendingParts(g), ...cheapRequestParts(g)];
}

/**
 * 廉价指纹的"回合标量"部分。
 *
 * @param {object} g 对局对象
 * @returns {Array} 片段
 */
function cheapTurnParts(g) {
  return [g.seq, g.day, g.phase, g.finished ? 1 : 0, g.winner || ''];
}

/**
 * 廉价指纹的"暂停/待决/狼人夜聊"部分。
 *
 * @param {object} g 对局对象
 * @returns {Array} 片段
 */
function cheapPendingParts(g) {
  return [
    g.paused ? g.paused.kind + ':' + (g.paused.code || '') : '',
    g.pending ? g.pending.seat + ':' + g.pending.request.task + ':' + (g.pending.id || '') : '',
    g.wolfTalk && g.wolfTalk.active ? 'wt' + g.wolfTalk.round + '/' + g.wolfTalk.rounds : '',
  ];
}

/**
 * 廉价指纹的"记忆/引爆/决斗请求"部分。
 *
 * @param {object} g 对局对象
 * @returns {Array} 片段
 */
function cheapRequestParts(g) {
  return [
    g.memory ? 'm' + g.memory.day + '/' + g.memory.done : '',
    g.explodeRequest ? 'E' : '',
    g.duelRequest ? 'D' : '',
  ];
}

/**
 * 廉价指纹的"流式发言"部分：只有该观察者**有权看到**这条流时才计入。
 *
 * @param {object} g 对局对象
 * @param {number|'god'} viewer 观察者视角
 * @returns {string} 片段
 */
function cheapLivePart(g, viewer) {
  const live = g.live;
  if (!live) return '';
  const liveVisible = viewer === 'god' || live.public || live.seat === Number(viewer);
  return liveVisible ? `L${live.seat}:${(live.text || '').length}:${live.updatedAt || ''}` : '';
}

/**
 * 廉价指纹的"条目级修订号"部分：展示层与点评的修订号一有变化就要重推。
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {Array} 片段
 */
function cheapEntryParts(entry, viewer) {
  return [
    entry.error ? 'err' : '',
    cheapReviewPart(entry),
    ...cheapDisplayRevisionParts(entry, viewer),
    cheapGodStatsPart(entry, viewer),
  ];
}

/**
 * 廉价指纹的"点评"部分。
 *
 * @param {object} entry 内存对局 Entry
 * @returns {string} 片段
 */
function cheapReviewPart(entry) {
  if (!entry.review) return '';
  return 'R' + (entry.reviewRevision || 0) + ':' + entry.review.status + ':' + (entry.review.text || '').length + ':' + (entry.reviewPersistence || '');
}

/**
 * 廉价指纹的"展示层修订号"部分：公开/点评/私密三类各一个计数。
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {Array} 片段
 */
function cheapDisplayRevisionParts(entry, viewer) {
  return [
    'display' + (entry._publicDisplayRevision || 0),
    'reviewDisplay' + (entry._reviewDisplayRevision || 0),
    'privateDisplay' + (entry._privateDisplayRevisions?.[PrivateDisplays.scopeOf(viewer)] || 0),
  ];
}

/**
 * 廉价指纹的"模型调用统计"部分（仅上帝视角计入）。
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {string} 片段
 */
function cheapGodStatsPart(entry, viewer) {
  if (viewer !== 'god') return '';
  return 'c' + (entry.game.llmStats?.calls || 0) + ':r' + (entry.game.llmStats?.requestLedger?.revision || 0);
}

/**
 * 计算低成本廉价指纹（用于每 500ms 判断对局是否产生任何可见变更，防止空转浪费 CPU）
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {string} 管道符分隔的标量指纹串
 */
function computeCheapSignature(entry, viewer) {
  const { game: g } = entry;
  return [
    ...cheapGameParts(g),
    cheapLivePart(g, viewer),
    ...cheapEntryParts(entry, viewer),
  ].join('|');
}

/**
 * 完整视图指纹的"对局与队列"部分（顺序即指纹语义）。
 *
 * @param {object} game 对局对象
 * @param {object} payload 完整视图
 * @returns {Array} 片段
 */
function streamGameParts(game, payload) {
  return [
    game.seq,
    game.day,
    game.phase,
    game.finished ? 1 : 0,
    game.winner || '',
    payload.paused ? `${payload.paused.kind}:${payload.paused.code || ''}` : '',
    payload.pending ? `${payload.pending.task}:${payload.pending.pendingId || ''}` : '',
    payload.memory ? `${payload.memory.day}/${payload.memory.done}` : '',
    payload.queued.explode ? 1 : 0,
    payload.queued.duel ? 1 : 0,
  ];
}

/**
 * 完整视图指纹的"点评与展示层修订号"部分。
 *
 * @param {object} entry 内存对局 Entry
 * @param {object} payload 完整视图
 * @param {number|'god'} viewer 观察者视角
 * @returns {Array} 片段
 */
function streamDisplayParts(entry, payload, viewer) {
  return [
    payload.review
      ? `R${entry.reviewRevision || 0}:${payload.review.status}:${(payload.review.text || '').length}:${payload.review.persistence || ''}`
      : '',
    `display${entry._publicDisplayRevision || 0}`,
    `reviewDisplay${entry._reviewDisplayRevision || 0}`,
    `privateDisplay${entry._privateDisplayRevisions?.[PrivateDisplays.scopeOf(viewer)] || 0}`,
  ];
}

/**
 * 完整视图指纹的"调度器与统计"部分（仅上帝视角计入）。
 *
 * @param {object} payload 完整视图
 * @param {number|'god'} viewer 观察者视角
 * @returns {string} 片段
 */
function streamSchedulerPart(payload, viewer) {
  if (viewer !== 'god') return '';
  return schedulerHead(payload) + '|' + schedulerQueueDepth(payload.scheduler) + '|' + schedulerStats(payload);
}

/**
 * 调度器当前正在执行的任务名（无调度器时为空串）。
 *
 * @param {object} payload 完整视图
 * @returns {string} 任务名
 */
function schedulerHead(payload) {
  return payload.scheduler?.current?.task || '';
}

/**
 * 调度器队列深度：优先用显式 `queued` 计数，否则回退到队列数组长度；无调度器时为 ''。
 *
 * @param {object|undefined} sched 调度器视图
 * @returns {number|string} 深度
 */
function schedulerQueueDepth(sched) {
  if (!sched) return '';
  return sched.queued != null ? sched.queued : (sched.queue || []).length;
}

/**
 * 调度器相关的模型调用统计（调用次数与请求账本修订号）。
 *
 * @param {object} payload 完整视图
 * @returns {string} 统计片段
 */
function schedulerStats(payload) {
  return (payload.llmStats?.calls || 0) + ':' + (payload.llmStats?.requestLedger?.revision || 0);
}

/**
 * 计算完整视图负载指纹（用于决定是否将新帧真正写出到底层 TCP 流）
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @param {object} payload 完整 buildView 产出的视图对象
 * @returns {string} 负载指纹串
 */
function computeStreamSignature(entry, viewer, payload) {
  const { game } = entry;
  const live = payload.live;
  return [
    ...streamGameParts(game, payload),
    ...streamDisplayParts(entry, payload, viewer),
    live ? `${live.seat || ''}:${live.chars != null ? live.chars : (live.text || '').length}` : '',
    streamSchedulerPart(payload, viewer),
    // 玩家存活/警长/身份公开/角色拼成一个紧凑串：任一变化都要重推
    payload.players.map((p) => `${p.alive ? 1 : 0}${p.isSheriff ? 's' : ''}${p.revealed ? 'r' : ''}${p.role || ''}`).join(''),
  ].join('|');
}

/**
 * 释放关闭单条活跃 SSE 流连接
 *
 * 幂等：已关闭的直接返回；顺带在该局没有任何订阅者时清掉空集合，避免 `api.streams` 里堆积空 Set。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 */
function dropStream(api, st) {
  if (st.closed) return;
  st.closed = true;
  const set = api.streams.get(st.gameId);
  if (set) {
    set.delete(st);
    if (!set.size) api.streams.delete(st.gameId);
  }
  try {
    st.res.end();
  } catch (_) {}
}

/**
 * 向一条流写一个 SSE 事件（写失败只吞掉，由调用方决定是否断流）。
 *
 * @param {object} st SSE 订阅流对象
 * @param {string} event 事件名
 * @param {object} data 事件负载
 * @returns {void}
 */
function writeEvent(st, event, data) {
  try {
    st.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) {}
}

/**
 * 补发"对局结束"帧并断流（`sawFinished` 保证只发一次）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @returns {void}
 */
function endFinishedStream(api, st) {
  writeEvent(st, 'end', { reason: 'finished' });
  dropStream(api, st);
}

/**
 * 对局已被驱逐：通知客户端后断流。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @returns {void}
 */
function endEvictedStream(api, st) {
  writeEvent(st, 'end', { reason: 'evicted' });
  dropStream(api, st);
}

/**
 * 构造视图失败：把原因作为 `error` 事件下发后断流（不让异常冒到轮询循环里）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @param {Error} e 构造异常
 * @returns {void}
 */
function endFailedStream(api, st, e) {
  api.logger.warn('api', `SSE 构造视图失败 ${st.gameId}: ${e.message}`);
  writeEvent(st, 'error', { error: String(e.message || e) });
  dropStream(api, st);
}

/**
 * 写出一个视图帧（必要时用增量补丁代替全量负载）。
 *
 * 顺序要点：先算出补丁与帧内容，写出成功后才推进 `st.after`／`st.displaySnapshot`——
 * 这样"写出失败"时状态保持原样并断流，客户端重连后仍能补上这一段。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @param {object} payload 完整视图
 * @returns {boolean} 是否写出成功
 */
function writeViewFrame(api, st, payload) {
  for (const e of payload.events) {
    if (e.seq > st.after) st.after = e.seq;
  }
  const patch = st.displayDelta ? LiveDisplays.streamPatch(st.displaySnapshot, payload) : null;
  try {
    st.res.write(`id: ${st.after}\nevent: view\ndata: ${JSON.stringify(patch ? patch.payload : payload)}\n\n`);
  } catch (_) {
    dropStream(api, st);
    return false;
  }
  if (patch) st.displaySnapshot = patch.next;
  return true;
}

/**
 * 廉价指纹未变时的处理：没有可见变更就什么都不推；若对局已结束则补发一次结束帧。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @returns {boolean} 恒定 false（未写出数据）
 */
function skipUnchangedCheap(api, st) {
  if (st.sawFinished) endFinishedStream(api, st);
  return false;
}

/**
 * 向单条活跃订阅流推送最新变更帧
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @returns {boolean} 是否真正向网络写出了数据
 */
function pushStream(api, st) {
  if (st.closed) return false;
  const entry = api.games.get(st.gameId);
  if (!entry) {
    endEvictedStream(api, st);
    return false;
  }

  const cheap = computeCheapSignature(entry, st.viewer);
  // 廉价指纹未变：没有可见变更，直接跳过（结束态则补发一次结束帧）
  if (cheap === st.cheap && st.cheap != null) return skipUnchangedCheap(api, st);
  st.cheap = cheap;

  let payload;
  try {
    payload = api.buildView(entry, st.viewer, st.after);
  } catch (e) {
    endFailedStream(api, st, e);
    return false;
  }

  const sig = computeStreamSignature(entry, st.viewer, payload);
  const hasNew = payload.events.length > 0;
  if (!hasNew && sig === st.sig) return false;
  st.sig = sig;
  if (!writeViewFrame(api, st, payload)) return false;
  if (entry.game.finished) st.sawFinished = true;
  return true;
}

/**
 * 创建并登记一条 SSE 订阅流对象。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} params 已解析好的订阅参数
 * @returns {object} SSE 订阅流对象
 */
function registerStream(api, params) {
  const { res, viewer, entry, gameId, after, displayDelta } = params;
  const st = {
    res,
    viewer,
    entry,
    gameId,
    after,
    sig: null,
    cheap: null,
    ticks: 0,
    closed: false,
    sawFinished: false,
    displayDelta,
  };
  if (!api.streams.has(gameId)) api.streams.set(gameId, new Set());
  api.streams.get(gameId).add(st);
  api.logger.debug('api', `SSE 订阅 ${gameId} viewer=${viewer}（当前 ${api.streams.get(gameId).size} 条）`);
  return st;
}

/**
 * 解析续传游标：取查询参数 `after` 与 `Last-Event-ID` 中较大者。
 *
 * 用较大者是为了兼顾两种客户端：只带 query 的、以及按 SSE 规范带 `Last-Event-ID` 的。
 *
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {URLSearchParams} query 查询参数
 * @returns {number} 续传游标
 */
function resolveResumeCursor(req, query) {
  const lastId = Number(req.headers['last-event-id'] || 0);
  return Math.max(Number(query.get('after') || 0), Number.isFinite(lastId) ? lastId : 0);
}

/**
 * 处理 GET /api/games/:id/stream 注册 SSE 推送连接
 *
 * 第 5 个位置参数（query）由**其它文件按位置传入**，用 `arguments[4]` 读取以保持位置契约。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @returns {undefined} 无返回（响应通过 SSE 持续写出）
 */
function handleStream(api, req, res, entry) {
  const query = arguments[4];
  const viewer = api.viewerOf(entry, query.get('token'));
  if (viewer == null) return api.json(res, 403, { error: 'token 无效' });
  const gameId = entry.game.id;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': stream open\n\n');
  const st = registerStream(api, {
    res,
    viewer,
    entry,
    gameId,
    after: resolveResumeCursor(req, query),
    displayDelta: query.get('displayDelta') === '1',
  });
  // 断连或出错都要回收：否则订阅集合与底层连接都会泄漏
  const drop = () => dropStream(api, st);
  req.on('close', drop);
  req.on('error', drop);
  pushStream(api, st);
  return undefined;
}

/**
 * 推进单条流：先推数据帧，再按拍数发心跳；心跳写失败即断流。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} st SSE 订阅流对象
 * @returns {void}
 */
function tickOneStream(api, st) {
  pushStream(api, st);
  st.ticks++;
  if (st.ticks % STREAM_PING_TICKS !== 0 || st.closed) return;
  // 心跳：写失败说明连接已断，立即回收
  try {
    st.res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
  } catch (_) {
    dropStream(api, st);
  }
}

/**
 * 推进全部活跃流订阅的心跳计数与数据帧检测
 *
 * @param {import('../../api').Api} api API 服务器实例
 */
function tickAllStreams(api) {
  if (!api.streams.size) return;
  for (const set of [...api.streams.values()]) {
    for (const st of [...set]) tickOneStream(api, st);
  }
}

/**
 * 批量关闭指定对局或全局所有连接
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string|null} [gameId=null] 指定对局 ID（若为 null 则关闭全部）
 * @param {string} [reason='end'] 关闭原因
 */
function closeAllStreams(api, gameId = null, reason = 'end') {
  const ids = gameId ? [gameId] : [...api.streams.keys()];
  for (const id of ids) {
    const set = api.streams.get(id);
    if (!set) continue;
    for (const st of [...set]) {
      writeEvent(st, 'end', { reason });
      dropStream(api, st);
    }
  }
}

module.exports = {
  computeCheapSignature,
  computeStreamSignature,
  dropStream,
  pushStream,
  handleStream,
  handleStreamSubscription: handleStream,
  tickAllStreams,
  closeAllStreams,
  tickStreams: tickAllStreams,
  closeStreams: closeAllStreams,
};
