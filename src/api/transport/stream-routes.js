/**
 * @file stream-routes.js - Server-Sent Events (SSE) 实时流式推送路由
 * @description 处理 GET /api/games/:id/stream 订阅、廉价变更指纹比对、增量推送与心跳保活。
 */
'use strict';

const PrivateDisplays = require('../../profiles/display/private-displays');
const LiveDisplays = require('../../profiles/display/live-displays');
const { STREAM_PING_TICKS } = require('../constants');

/**
 * 计算低成本廉价指纹（用于每 500ms 判断对局是否产生任何可见变更，防止空转浪费 CPU）
 *
 * @param {object} entry 内存对局 Entry
 * @param {number|'god'} viewer 观察者视角
 * @returns {string} 管道符分隔的标量指纹串
 */
function computeCheapSignature(entry, viewer) {
  const { game: g } = entry;
  const live = g.live;
  const liveVisible = live && (viewer === 'god' || live.public || live.seat === Number(viewer));
  return [
    g.seq,
    g.day,
    g.phase,
    g.finished ? 1 : 0,
    g.winner || '',
    g.paused ? `${g.paused.kind}:${g.paused.code || ''}` : '',
    g.pending ? `${g.pending.seat}:${g.pending.request.task}:${g.pending.id || ''}` : '',
    g.wolfTalk && g.wolfTalk.active ? `wt${g.wolfTalk.round}/${g.wolfTalk.rounds}` : '',
    g.memory ? `m${g.memory.day}/${g.memory.done}` : '',
    g.explodeRequest ? 'E' : '',
    g.duelRequest ? 'D' : '',
    liveVisible ? `L${live.seat}:${(live.text || '').length}:${live.updatedAt || ''}` : '',
    entry.error ? 'err' : '',
    entry.review
      ? `R${entry.reviewRevision || 0}:${entry.review.status}:${(entry.review.text || '').length}:${entry.reviewPersistence || ''}`
      : '',
    `display${entry._publicDisplayRevision || 0}`,
    `reviewDisplay${entry._reviewDisplayRevision || 0}`,
    `privateDisplay${entry._privateDisplayRevisions?.[PrivateDisplays.scopeOf(viewer)] || 0}`,
    viewer === 'god' ? `c${g.llmStats?.calls || 0}:r${g.llmStats?.requestLedger?.revision || 0}` : '',
  ].join('|');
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
  const sched = payload.scheduler;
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
    payload.review
      ? `R${entry.reviewRevision || 0}:${payload.review.status}:${(payload.review.text || '').length}:${payload.review.persistence || ''}`
      : '',
    `display${entry._publicDisplayRevision || 0}`,
    `reviewDisplay${entry._reviewDisplayRevision || 0}`,
    `privateDisplay${entry._privateDisplayRevisions?.[PrivateDisplays.scopeOf(viewer)] || 0}`,
    live ? `${live.seat || ''}:${live.chars != null ? live.chars : (live.text || '').length}` : '',
    viewer === 'god'
      ? `${sched?.current?.task || ''}|${sched ? (sched.queued != null ? sched.queued : (sched.queue || []).length) : ''}|${payload.llmStats?.calls || 0}|${payload.llmStats?.requestLedger?.revision || 0}`
      : '',
    payload.players.map((p) => `${p.alive ? 1 : 0}${p.isSheriff ? 's' : ''}${p.revealed ? 'r' : ''}${p.role || ''}`).join(''),
  ].join('|');
}

/**
 * 释放关闭单条活跃 SSE 流连接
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
    try {
      st.res.write(`event: end\ndata: ${JSON.stringify({ reason: 'evicted' })}\n\n`);
    } catch (_) {}
    dropStream(api, st);
    return false;
  }

  const finishUp = () => {
    try {
      st.res.write(`event: end\ndata: ${JSON.stringify({ reason: 'finished' })}\n\n`);
    } catch (_) {}
    dropStream(api, st);
  };

  const cheap = computeCheapSignature(entry, st.viewer);
  if (cheap === st.cheap && st.cheap != null) {
    if (st.sawFinished) finishUp();
    return false;
  }
  st.cheap = cheap;

  let payload;
  try {
    payload = api.buildView(entry, st.viewer, st.after);
  } catch (e) {
    api.logger.warn('api', `SSE 构造视图失败 ${st.gameId}: ${e.message}`);
    try {
      st.res.write(`event: error\ndata: ${JSON.stringify({ error: String(e.message || e) })}\n\n`);
    } catch (_) {}
    dropStream(api, st);
    return false;
  }

  const sig = computeStreamSignature(entry, st.viewer, payload);
  const hasNew = payload.events.length > 0;
  let pushed = false;
  if (hasNew || sig !== st.sig) {
    st.sig = sig;
    for (const e of payload.events) {
      if (e.seq > st.after) st.after = e.seq;
    }
    try {
      const patch = st.displayDelta ? LiveDisplays.streamPatch(st.displaySnapshot, payload) : null;
      st.res.write(`id: ${st.after}\nevent: view\ndata: ${JSON.stringify(patch ? patch.payload : payload)}\n\n`);
      if (patch) st.displaySnapshot = patch.next;
      pushed = true;
    } catch (_) {
      dropStream(api, st);
      return false;
    }
    if (entry.game.finished) st.sawFinished = true;
  }
  return pushed;
}

/**
 * 处理 GET /api/games/:id/stream 注册 SSE 推送连接
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数（含 token, after, displayDelta）
 */
function handleStream(api, req, res, entry, query) {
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
  const lastId = Number(req.headers['last-event-id'] || 0);
  const st = {
    res,
    viewer,
    entry,
    gameId,
    after: Math.max(Number(query.get('after') || 0), Number.isFinite(lastId) ? lastId : 0),
    sig: null,
    cheap: null,
    ticks: 0,
    closed: false,
    sawFinished: false,
    displayDelta: query.get('displayDelta') === '1',
  };
  if (!api.streams.has(gameId)) api.streams.set(gameId, new Set());
  api.streams.get(gameId).add(st);
  api.logger.debug('api', `SSE 订阅 ${gameId} viewer=${viewer}（当前 ${api.streams.get(gameId).size} 条）`);
  const drop = () => dropStream(api, st);
  req.on('close', drop);
  req.on('error', drop);
  pushStream(api, st);
  return undefined;
}

/**
 * 推进全部活跃流订阅的心跳计数与数据帧检测
 *
 * @param {import('../../api').Api} api API 服务器实例
 */
function tickAllStreams(api) {
  if (!api.streams.size) return;
  for (const set of [...api.streams.values()]) {
    for (const st of [...set]) {
      pushStream(api, st);
      st.ticks++;
      if (st.ticks % STREAM_PING_TICKS === 0 && !st.closed) {
        try {
          st.res.write(`event: ping\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`);
        } catch (_) {
          dropStream(api, st);
        }
      }
    }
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
      try {
        st.res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
      } catch (_) {}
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
