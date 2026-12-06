/**
 * @file game-action-routes.js - 人类玩家操作响应、随时自爆、决斗与狼队夜间密谈
 * @description 处理 POST /api/games/:id/action, /explode, /duel, /wolftalk 与 /terminate 端点。
 */
'use strict';

const { ROLES } = require('../../../../engine/rules/roles');

/**
 * 取本局的人类玩家
 *
 * 约定：按 players 上的 isHuman 标记定位（开局时绑定，正常只有一名）；未绑定人类时返回
 * undefined，由调用方决定拒绝文案。只读、无副作用，多次调用返回同一对象。
 *
 * @param {object} game 对局实例
 * @returns {object|undefined} 人类玩家对象；未找到返回 undefined
 */
function findHumanPlayer(game) {
  // 单行箭头回调：取第一个标记为人类的座位
  return game.players.find((p) => p.isHuman);
}

/**
 * 判断某身份是否具备随时自爆能力
 *
 * 约定：以角色表 ROLES 的 selfExplode 开关为准；角色未登记或未开启一律判否，
 * 非法角色标识按"不能自爆"处理而不抛错。只读、无副作用。
 *
 * @param {string} role 角色标识
 * @returns {boolean} 是否可自爆
 */
function canSelfExplode(role) {
  // 角色表未登记或未开启 selfExplode 的身份一律不可自爆
  return !!ROLES[role] && !!ROLES[role].selfExplode;
}

/**
 * 判断某座位是否属于本夜的狼队名单
 *
 * 约定：名单由引擎按"当夜可睁眼的狼人"给出，本函数只做成员判定，
 * 不判断该座位是否存活、也不判断是否人类；只读、无副作用。
 *
 * @param {object} game 对局实例
 * @param {number} seat 座位号
 * @returns {boolean} 是否在夜间狼队名单中
 */
function isNightWolf(game, seat) {
  // 单行箭头回调：逐个比对夜间狼队名单里的座位号
  return game.nightWolves().some((p) => p.seat === seat);
}

/**
 * 校验提交的 pendingId 是否与当前等待中的操作一致（乐观防重）
 *
 * 幂等约定：仅当 `game.pending.id` 存在时才要求提交方带上它；缺号（null／空串／undefined）
 * 与不等号分别返回 PENDING_ID_REQUIRED / PENDING_ID_STALE，两者都是 409 且**不消费**等待中的操作——
 * 因此重复提交与过期提交都会被拒绝，任务仍可用正确 id 重试。pending.id 缺失（老存档）时不做校验，
 * 与旧客户端的"当前没有等待中的操作"路径保持兼容。取号顺序：先 body.pendingId，再 body.payload.pendingId。
 *
 * @param {object} game 对局实例
 * @param {object} body 请求体
 * @returns {object|null} 冲突响应体（含 error 与 code）；通过校验返回 null
 */
function pendingIdConflict(game, body) {
  const currentId = game.pending.id;
  if (!currentId) return null;
  const submitted = body.pendingId != null ? body.pendingId : body.payload ? body.payload.pendingId : undefined;
  if (submitted == null || submitted === '') {
    return {
      error: '缺少 pendingId：该操作已过期或已被处理，请刷新页面后重试',
      code: 'PENDING_ID_REQUIRED',
    };
  }
  if (String(submitted) !== String(currentId)) {
    return {
      error: '该操作已过期或已被处理（pendingId 已失效），请刷新页面后重试',
      code: 'PENDING_ID_STALE',
    };
  }
  return null;
}

/**
 * 处理 POST /api/games/:id/action 人类玩家决策提交（带 pendingId 乐观防重）
 *
 * 拒绝顺序与既有契约一致：令牌（403）→ 无等待操作（409）→ 已结束（409 SESSION_FINISHED）
 * → 已暂停（409 SESSION_NOT_ACTIVE）→ pendingId 校验（409）。所有拒绝路径都在调用 resolveHuman
 * 之前返回，因此**不产生任何对局副作用**（不推进事件流、不改变 pending）；幂等语义见 pendingIdConflict。
 * 受理时把解析结果原样作为响应体返回，成功 200、业务失败 400（由 resolveHuman 的 ok 决定）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, pendingId, payload）
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleAction(api, res, entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return api.json(res, 403, { error: 'token 无效' });
  if (!game.pending) return api.json(res, 409, { error: '当前没有等待中的操作' });
  if (game.finished || game.forceEnded) return api.json(res, 409, { error: '对局已结束', errorCode: 'SESSION_FINISHED' });
  if (game.paused) return api.json(res, 409, { error: '对局已暂停', errorCode: 'SESSION_NOT_ACTIVE' });

  const conflict = pendingIdConflict(game, body);
  if (conflict) return api.json(res, 409, conflict);
  const result = game.resolveHuman(body.payload || {});
  return api.json(res, result.ok ? 200 : 400, result);
}

/**
 * 校验狼队夜间讨论的参与资格
 *
 * 拒绝顺序与既有契约一致：令牌（403）→ 已结束（409 SESSION_FINISHED）→ 已暂停（409 SESSION_NOT_ACTIVE）
 * → 不在狼队讨论阶段（409）→ 非存活人类狼人（403）。全部拒绝都不改动对局状态、不消费队列。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 * @returns {{status: number, body: object}|null} 拒绝响应；通过校验返回 null
 */
function wolfTalkGate(entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return { status: 403, body: { error: 'token 无效' } };
  if (game.finished || game.forceEnded) {
    return { status: 409, body: { error: '对局已结束', errorCode: 'SESSION_FINISHED' } };
  }
  if (game.paused) return { status: 409, body: { error: '对局已暂停', errorCode: 'SESSION_NOT_ACTIVE' } };
  const wt = game.wolfTalk;
  if (!wt || !wt.active) return { status: 409, body: { error: '当前不在狼队讨论阶段' } };
  const me = findHumanPlayer(game);
  if (!me || !isNightWolf(game, me.seat)) {
    return { status: 403, body: { error: '只有存活的人类狼人可以参与狼队讨论' } };
  }
  return null;
}

/**
 * 按 kind 应用一次狼队讨论互动
 *
 * 载荷约定：kind 只接受 say/extra/end。say 的文本先 trim 再按 600 字截断，空文本回 400，
 * 受理时只入队（由引擎在狼队回合消费，本函数不直接产生可见发言）；extra 每局最多追加 10 轮，
 * 超出回 400，受理时轮数加一并广播一条仅狼队可见的系统事件；end 只置结束标记，不改队列。
 * 未识别的 kind 回 400。成功时返回 null，调用方负责拼装计数响应体。
 *
 * @param {object} game 对局实例
 * @param {object} wt 狼队讨论状态
 * @param {object} me 人类狼人玩家
 * @param {object} body 请求体（含 kind, text）
 * @returns {{status: number, body: object}|null} 拒绝响应；受理成功返回 null
 */
function applyWolfTalkKind(game, wt, me, body) {
  if (body.kind === 'say') {
    const text = typeof body.text === 'string' ? body.text.trim().slice(0, 600) : '';
    if (!text) return { status: 400, body: { error: '发言不能为空' } };
    wt.queue.push({ seat: me.seat, text });
    game.logger.debug('engine', `人类狼 ${me.seat} 插话（队列 ${wt.queue.length} 条）`, { gameId: game.id });
    return null;
  }
  if (body.kind === 'extra') {
    if (wt.rounds >= 10) return { status: 400, body: { error: '讨论轮数已达上限（10 轮）' } };
    wt.rounds += 1;
    game.emit('system', {
      // 可见范围：本夜狼队全体座位（外人不该看到追加轮提示）
      visibleTo: game.wolves().map((p) => p.seat),
      data: { code: 'wolf_extra_round' },
      text: '狼队讨论：人类队友追加了一轮发言机会。',
    });
    return null;
  }
  if (body.kind === 'end') {
    wt.endNow = true;
    return null;
  }
  return { status: 400, body: { error: 'kind 必须是 say/extra/end' } };
}

/**
 * 处理 POST /api/games/:id/wolftalk 狼队夜间私密讨论互动
 *
 * 拒绝语义见 wolfTalkGate 与 applyWolfTalkKind；所有拒绝路径都不改动对局状态。
 * 成功响应固定回 `{ ok: true, wolfTalk: { round, rounds, queued } }`（当前轮次、已追加轮数、队列条数），
 * 三个计数都取**受理之后**的即时值，便于客户端就地刷新面板。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, kind, text）
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleWolfTalk(api, res, entry, body) {
  const gate = wolfTalkGate(entry, body);
  if (gate) return api.json(res, gate.status, gate.body);
  const { game } = entry;
  const wt = game.wolfTalk;
  // 资格校验已确认存在人类狼人，这里取回同一对象用于入队与日志
  const me = findHumanPlayer(game);
  const rejected = applyWolfTalkKind(game, wt, me, body);
  if (rejected) return api.json(res, rejected.status, rejected.body);
  return api.json(res, 200, { ok: true, wolfTalk: { round: wt.round, rounds: wt.rounds, queued: wt.queue.length } });
}

/**
 * 校验随时自爆的前置资格
 *
 * 拒绝顺序与既有契约一致：令牌（403）→ 已结束（409）→ 非存活人类（409）→ 规则不允许（409）
 * → 身份不能自爆（409）→ 已有在途自爆请求（409）。重复提交只拿到同样的 409，
 * 因此不会产生第二次自爆；全部拒绝都不改动对局状态。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 * @returns {{status: number, body: object}|null} 拒绝响应；通过校验返回 null
 */
function explodeGuard(entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return { status: 403, body: { error: '仅玩家本人可自爆' } };
  if (game.finished) return { status: 409, body: { error: '对局已结束' } };
  const me = findHumanPlayer(game);
  if (!me || !me.alive) return { status: 409, body: { error: '你已出局，无法自爆' } };
  if (!game.rules.allowSelfExplode) return { status: 409, body: { error: '本局规则不允许自爆' } };
  if (!canSelfExplode(me.role)) return { status: 409, body: { error: '你的身份不能自爆' } };
  if (game.explodeRequest) return { status: 409, body: { error: '自爆请求已提交，等待生效' } };
  return null;
}

/**
 * 判断自爆是否处于可发动的时机
 *
 * 时机约定：仅白天（发言/投票/PK）可发动。轮到本人操作时给出针对性的 409 文案
 * （发言阶段提示改用发言框的自爆勾选，其余阶段提示先完成当前操作），
 * 不消费、也不改变等待中的操作。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} me 人类玩家
 * @returns {{status: number, body: object}|null} 拒绝响应；时机合法返回 null
 */
function explodeTimingReject(entry, me) {
  const { game } = entry;
  if (game.pending && game.pending.seat === me.seat) {
    const t = game.pending.request.task;
    return {
      status: 409,
      body: {
        error: t === 'speech'
          ? '轮到你发言了：请在发言框勾选"自爆"直接发动'
          : '轮到你了：请先完成当前操作，之后再发动自爆',
      },
    };
  }
  if (!['speech', 'vote', 'pk'].includes(game.phase)) {
    return { status: 409, body: { error: '自爆只能在白天（发言/投票/PK 阶段）发动' } };
  }
  return null;
}

/**
 * 解析自爆要带走的座位
 *
 * 目标约定：只有白狼王需要指定目标，且必须是**存活的、非本人**的座位，目标非法回 400；
 * 其他可自爆身份不带人，target 恒为 0。target 先做整数判定再查座位，非整数按"无此座位"处理。
 *
 * @param {object} game 对局实例
 * @param {object} body 请求体（含 target）
 * @param {object} me 人类玩家
 * @returns {{target: number}|{status: number, body: object}} 受理时返回目标座位，拒绝时返回状态码与响应体
 */
function resolveExplodeTarget(game, body, me) {
  if (me.role !== 'whitewolfking') return { target: 0 };
  const target = Number(body.target);
  const tp = Number.isInteger(target) ? game.player(target) : null;
  if (!tp || !tp.alive || target === me.seat) {
    return { status: 400, body: { error: '白狼王自爆需要指定一名存活的其他玩家' } };
  }
  return { target };
}

/**
 * 处理 POST /api/games/:id/explode 人类狼人随时自爆打断
 *
 * 受理语义：只登记 `game.explodeRequest = { seat, target }`（由引擎在下一个可打断点生效），
 * 本端点不立即结算、不写存档；成功固定回 `{ ok: true, queued: true }`。
 * 重复提交由 explodeGuard 挡下（409），因此不会排队两次自爆。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, target）
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleExplodeAction(api, res, entry, body) {
  const { game } = entry;
  const guard = explodeGuard(entry, body);
  if (guard) return api.json(res, guard.status, guard.body);
  // 资格校验已确认存在人类玩家，这里取回同一对象用于登记与日志
  const me = findHumanPlayer(game);
  const timing = explodeTimingReject(entry, me);
  if (timing) return api.json(res, timing.status, timing.body);
  const decided = resolveExplodeTarget(game, body, me);
  if (decided.status) return api.json(res, decided.status, decided.body);
  game.explodeRequest = { seat: me.seat, target: decided.target };
  api.logger.info('api', `${me.seat}号 提交随时自爆（阶段 ${game.phase}${decided.target ? '，带走 ' + decided.target + '号' : ''}）`, {
    gameId: game.id,
  });
  return api.json(res, 200, { ok: true, queued: true });
}

/**
 * 校验随时决斗的前置资格
 *
 * 拒绝顺序与既有契约一致：令牌（403）→ 已结束（409）→ 非存活人类（409）→ 非骑士（409）
 * → 已有在途决斗请求（409）。重复提交只拿到同样的 409，因此不会排队两次决斗；
 * 全部拒绝都不改动对局状态。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 * @returns {{status: number, body: object}|null} 拒绝响应；通过校验返回 null
 */
function duelGuard(entry, body) {
  const { game } = entry;
  if (body.token !== entry.tokens.player) return { status: 403, body: { error: '仅玩家本人可发起决斗' } };
  if (game.finished) return { status: 409, body: { error: '对局已结束' } };
  const me = findHumanPlayer(game);
  if (!me || !me.alive) return { status: 409, body: { error: '你已出局，无法决斗' } };
  if (me.role !== 'knight') return { status: 409, body: { error: '只有骑士能发起决斗' } };
  if (game.duelRequest) return { status: 409, body: { error: '决斗请求已提交，等待生效' } };
  return null;
}

/**
 * 判断决斗是否处于可发动的时机
 *
 * 时机约定：仅白天（发言/投票/PK）可发动，警长竞选阶段不可。轮到本人操作时回 409
 * 提示先完成当前操作，不消费、也不改变等待中的操作。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} me 人类玩家
 * @returns {{status: number, body: object}|null} 拒绝响应；时机合法返回 null
 */
function duelTimingReject(entry, me) {
  const { game } = entry;
  if (game.pending && game.pending.seat === me.seat) {
    return { status: 409, body: { error: '轮到你了：请先完成当前操作，之后再发起决斗' } };
  }
  if (!['speech', 'vote', 'pk'].includes(game.phase)) {
    return { status: 409, body: { error: '决斗只能在白天（发言/投票/PK 阶段）发动，警长竞选阶段不可' } };
  }
  return null;
}

/**
 * 解析决斗要挑战的座位
 *
 * 目标约定：必须是**存活的、非本人**的座位，否则回 400；target 先做整数判定再查座位，
 * 非整数按"无此座位"处理（与自爆目标同一口径）。
 *
 * @param {object} game 对局实例
 * @param {object} body 请求体（含 target）
 * @param {object} me 人类玩家
 * @returns {{target: number}|{status: number, body: object}} 受理时返回目标座位，拒绝时返回状态码与响应体
 */
function resolveDuelTarget(game, body, me) {
  const target = Number(body.target);
  const tp = Number.isInteger(target) ? game.player(target) : null;
  if (!tp || !tp.alive || target === me.seat) {
    return { status: 400, body: { error: '决斗需要指定一名存活的其他玩家' } };
  }
  return { target };
}

/**
 * 处理 POST /api/games/:id/duel 人类骑士随时决斗打断
 *
 * 受理语义：只登记 `game.duelRequest = { seat, target }`（由引擎在下一个可打断点生效），
 * 本端点不立即结算、不写存档；成功固定回 `{ ok: true, queued: true }`。
 * 重复提交由 duelGuard 挡下（409），因此不会排队两次决斗。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, target）
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleDuelAction(api, res, entry, body) {
  const { game } = entry;
  const guard = duelGuard(entry, body);
  if (guard) return api.json(res, guard.status, guard.body);
  // 资格校验已确认存在人类玩家，这里取回同一对象用于登记与日志
  const me = findHumanPlayer(game);
  const timing = duelTimingReject(entry, me);
  if (timing) return api.json(res, timing.status, timing.body);
  const decided = resolveDuelTarget(game, body, me);
  if (decided.status) return api.json(res, decided.status, decided.body);
  game.duelRequest = { seat: me.seat, target: decided.target };
  api.logger.info('api', `${me.seat}号(骑士) 提交随时决斗（阶段 ${game.phase}，目标 ${decided.target}号）`, { gameId: game.id });
  return api.json(res, 200, { ok: true, queued: true });
}

/**
 * 处理 POST /api/games/:id/terminate 手动终止结算对局
 *
 * 令牌约定：玩家令牌或上帝令牌均可。拒绝顺序：令牌（403）→ 已结束（409）
 * → 非进行中且非暂停（409）。
 * 结算语义（三条路径，均 force 落盘后回 `{ ok: true, settled: true }`）：
 *   ① 尚未开局：直接置 finished/terminated 并记原因 before_start，胜方为 null；
 *   ② 已暂停：以"暂停中的对局被玩家终止"结算；
 *   ③ 进行中：以"玩家手动终止对局"结算。
 * 本端点会写存档，因此不是幂等的空操作——重复调用在第二条路径即被 409 挡下。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 * @returns {Promise<void>} 无返回值（响应已由 api.json 写出）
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
 * 校验开局令牌是否为本局玩家令牌或上帝令牌
 *
 * 约定：令牌必须是**非空字符串**，且与该局的玩家令牌或上帝令牌完全相等；
 * 数字、null、空串一律判否（不做字符串强转，避免 0 与 '0' 之类的误判）。
 *
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token）
 * @returns {boolean} 令牌是否有效
 */
function isValidStartToken(entry, body) {
  // 先判类型与空值，再比对两个合法令牌（顺序与原条件的取反等价）
  return typeof body.token === 'string'
    && !!body.token
    && (body.token === entry.tokens.player || body.token === entry.tokens.god);
}

/**
 * 处理 POST /api/games/:id/start 开启对局推进
 *
 * 拒绝顺序与既有契约一致：令牌（403）→ 已在运行（409）→ 已结束（409）→ 暂停态（409，提示走 resume）
 * → 上次异常终止（409，提示从存档恢复）→ 已开局（409）→ 初次存档未成功（503 CREATE_SAVE_FAILED）。
 * 受理语义：置 entry.running 后交给 api._drive 推进（本端点不等待推进完成），
 * 成功固定回 `{ ok: true, started: true }`；重复调用在第二条即被 409 挡下。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局内存 Entry
 * @param {object} body 请求体（含 token）
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleStartGame(api, res, entry, body) {
  if (!isValidStartToken(entry, body)) {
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
