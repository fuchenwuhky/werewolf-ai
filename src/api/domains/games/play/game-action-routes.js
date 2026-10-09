/**
 * @file game-action-routes.js - 人类玩家操作响应、随时自爆、决斗与狼队夜间密谈
 * @description 处理 POST /api/games/:id/action, /explode, /duel, /wolftalk 与 /terminate 端点。
 */
'use strict';

const { ROLES } = require('../../../../engine/rules/roles');

/**
 * 处理 POST /api/games/:id/action 人类玩家决策提交（带 pendingId 乐观防重）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, pendingId, payload）
 */
function handleAction(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return api.json(res, 403, { error: 'token 无效' });
  if (!game.pending) return api.json(res, 409, { error: '当前没有等待中的操作' });
  if (game.finished || game.forceEnded) return api.json(res, 409, { error: '对局已结束', errorCode: 'SESSION_FINISHED' });
  if (game.paused) return api.json(res, 409, { error: '对局已暂停', errorCode: 'SESSION_NOT_ACTIVE' });

  const currentId = game.pending.id;
  if (currentId) {
    const submitted = body.pendingId != null ? body.pendingId : body.payload ? body.payload.pendingId : undefined;
    if (submitted == null || submitted === '') {
      return api.json(res, 409, {
        error: '缺少 pendingId：该操作已过期或已被处理，请刷新页面后重试',
        code: 'PENDING_ID_REQUIRED',
      });
    }
    if (String(submitted) !== String(currentId)) {
      return api.json(res, 409, {
        error: '该操作已过期或已被处理（pendingId 已失效），请刷新页面后重试',
        code: 'PENDING_ID_STALE',
      });
    }
  }
  const result = game.resolveHuman(body.payload || {});
  return api.json(res, result.ok ? 200 : 400, result);
}

/**
 * 处理 POST /api/games/:id/wolftalk 狼队夜间私密讨论互动
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, kind, text）
 */
function handleWolfTalk(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return api.json(res, 403, { error: 'token 无效' });
  if (game.finished || game.forceEnded) return api.json(res, 409, { error: '对局已结束', errorCode: 'SESSION_FINISHED' });
  if (game.paused) return api.json(res, 409, { error: '对局已暂停', errorCode: 'SESSION_NOT_ACTIVE' });
  const wt = game.wolfTalk;
  if (!wt || !wt.active) return api.json(res, 409, { error: '当前不在狼队讨论阶段' });
  const me = game.players.find((p) => p.isHuman);
  if (!me || !game.nightWolves().some((p) => p.seat === me.seat)) {
    return api.json(res, 403, { error: '只有存活的人类狼人可以参与狼队讨论' });
  }
  if (body.kind === 'say') {
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 600) : '';
    if (!text) return api.json(res, 400, { error: '发言不能为空' });
    wt.queue.push({ seat: me.seat, text });
    game.logger.debug('engine', `人类狼 ${me.seat} 插话（队列 ${wt.queue.length} 条）`, { gameId: game.id });
  } else if (body.kind === 'extra') {
    if (wt.rounds >= 10) return api.json(res, 400, { error: '讨论轮数已达上限（10 轮）' });
    wt.rounds += 1;
    game.emit('system', {
      visibleTo: game.wolves().map((p) => p.seat),
      data: { code: 'wolf_extra_round' },
      text: '狼队讨论：人类队友追加了一轮发言机会。',
    });
  } else if (body.kind === 'end') {
    wt.endNow = true;
  } else {
    return api.json(res, 400, { error: 'kind 必须是 say/extra/end' });
  }
  return api.json(res, 200, { ok: true, wolfTalk: { round: wt.round, rounds: wt.rounds, queued: wt.queue.length } });
}

/**
 * 处理 POST /api/games/:id/explode 人类狼人随时自爆打断
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, target）
 */
function handleExplodeAction(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return api.json(res, 403, { error: '仅玩家本人可自爆' });
  if (game.finished) return api.json(res, 409, { error: '对局已结束' });
  const me = game.players.find((p) => p.isHuman);
  if (!me || !me.alive) return api.json(res, 409, { error: '你已出局，无法自爆' });
  if (!game.rules.allowSelfExplode) return api.json(res, 409, { error: '本局规则不允许自爆' });
  if (!ROLES[me.role] || !ROLES[me.role].selfExplode) return api.json(res, 409, { error: '你的身份不能自爆' });
  if (game.explodeRequest) return api.json(res, 409, { error: '自爆请求已提交，等待生效' });

  if (game.pending && game.pending.seat === me.seat) {
    const t = game.pending.request.task;
    return api.json(res, 409, {
      error: t === 'speech' ? '轮到你发言了：请在发言框勾选"自爆"直接发动' : '轮到你了：请先完成当前操作，之后再发动自爆',
    });
  }
  if (!['speech', 'vote', 'pk'].includes(game.phase)) {
    return api.json(res, 409, { error: '自爆只能在白天（发言/投票/PK 阶段）发动' });
  }
  let target = 0;
  if (me.role === 'whitewolfking') {
    target = Number(body.target);
    const tp = Number.isInteger(target) ? game.player(target) : null;
    if (!tp || !tp.alive || target === me.seat) {
      return api.json(res, 400, { error: '白狼王自爆需要指定一名存活的其他玩家' });
    }
  }
  game.explodeRequest = { seat: me.seat, target };
  api.logger.info('api', `${me.seat}号 提交随时自爆（阶段 ${game.phase}${target ? '，带走 ' + target + '号' : ''}）`, {
    gameId: game.id,
  });
  return api.json(res, 200, { ok: true, queued: true });
}

/**
 * 处理 POST /api/games/:id/duel 人类骑士随时决斗打断
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, target）
 */
function handleDuelAction(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return api.json(res, 403, { error: '仅玩家本人可发起决斗' });
  if (game.finished) return api.json(res, 409, { error: '对局已结束' });
  const me = game.players.find((p) => p.isHuman);
  if (!me || !me.alive) return api.json(res, 409, { error: '你已出局，无法决斗' });
  if (me.role !== 'knight') return api.json(res, 409, { error: '只有骑士能发起决斗' });
  if (game.duelRequest) return api.json(res, 409, { error: '决斗请求已提交，等待生效' });

  if (game.pending && game.pending.seat === me.seat) {
    return api.json(res, 409, { error: '轮到你了：请先完成当前操作，之后再发起决斗' });
  }
  if (!['speech', 'vote', 'pk'].includes(game.phase)) {
    return api.json(res, 409, { error: '决斗只能在白天（发言/投票/PK 阶段）发动，警长竞选阶段不可' });
  }
  const target = Number(body.target);
  const tp = Number.isInteger(target) ? game.player(target) : null;
  if (!tp || !tp.alive || target === me.seat) {
    return api.json(res, 400, { error: '决斗需要指定一名存活的其他玩家' });
  }
  game.duelRequest = { seat: me.seat, target };
  api.logger.info('api', `${me.seat}号(骑士) 提交随时决斗（阶段 ${game.phase}，目标 ${target}号）`, { gameId: game.id });
  return api.json(res, 200, { ok: true, queued: true });
}

/**
 * 处理 POST /api/games/:id/terminate 手动终止结算对局
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 */
async function handleTerminateGame(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player && body.token !== entry.tokens.god) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  if (game.finished) return api.json(res, 409, { error: '对局已结束' });
  if (!game.started) {
    game.finished = true;
    game.winner = null;
    game.winReason = '对局未开始即被终止';
    game.terminated = true;
    game.terminationReason = 'before_start';
    await api.saveGame(entry, { force: true });
    api.logger.info('api', `未开局对局 ${game.id} 已被终止清理`);
    return api.json(res, 200, { ok: true, settled: true });
  }
  if (!entry.running && !game.paused) return api.json(res, 409, { error: '对局不在进行中' });

  if (game.paused) {
    game.terminate('暂停中的对局被玩家终止');
    game.finish();
    await api.saveGame(entry, { force: true });
    api.logger.info('api', `暂停中的对局 ${game.id} 已被终止并结算`);
    return api.json(res, 200, { ok: true, settled: true });
  }
  game.terminate('玩家手动终止对局');
  game.finish();
  await api.saveGame(entry, { force: true });
  api.logger.info('api', `运行中的对局 ${game.id} 已被终止并结算`);
  return api.json(res, 200, { ok: true, settled: true });
}

/**
 * 处理 POST /api/games/:id/start 开启对局推进
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局内存 Entry
 * @param {object} body 请求体（含 token）
 */
function handleStartGame(api, res, entry, body) {
  if (
    typeof body.token !== 'string' ||
    !body.token ||
    (body.token !== entry.tokens.player && body.token !== entry.tokens.god)
  ) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  if (entry.running) return api.json(res, 409, { error: '对局已开始' });
  if (entry.game.finished) return api.json(res, 409, { error: '对局已结束，不能重新开始' });
  if (entry.game.paused) return api.json(res, 409, { error: '对局处于暂停态，请走断点恢复（resume）' });
  if (entry.error) return api.json(res, 409, { error: '对局上次异常终止，请从存档恢复' });
  if (entry.game.started) return api.json(res, 409, { error: '对局已开始' });
  if (entry.saveFailed) return api.json(res, 503, { error: 'The initial save has not succeeded', code: 'CREATE_SAVE_FAILED' });

  entry.running = true;
  api._drive(entry);
  return api.json(res, 200, { ok: true, started: true });
}

module.exports = {
  handleAction,
  handleWolfTalk,
  handleExplodeAction,
  handleDuelAction,
  handleTerminateGame,
  handleStartGame,
  handleExplode: handleExplodeAction,
  handleDuel: handleDuelAction,
  handleTerminate: handleTerminateGame,
};
