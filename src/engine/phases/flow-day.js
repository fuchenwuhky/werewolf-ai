/**
 * flow-day.js — 白天发言流、随时自爆与骑士决斗状态机
 *
 * 负责构建白天发言顺逆时针序列、白天轮流发言、
 * 人类狼/骑士随时插话自爆与决斗的消费拦截、白狼王/骑士发言后技能询问。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb, randomOf } = require('./flow-ask');
const { settleDeath, processShots, checkEnd } = require('../resolution/flow-death');

/**
 * 从 anchor 下家开始沿指定方向环绕存活座位构建发言顺序
 * @param {object} game - 对局实例
 * @param {number} anchor - 起始参考座位
 * @param {number} dir - 方向（+1 顺时针 / -1 逆时针）
 * @param {boolean} sheriffLast - 是否警长归票发言（放在最后）
 * @returns {Array<number>} 发言座位顺序列表
 */
function buildSpeechOrder(game, anchor, dir, sheriffLast) {
  const alive = game.aliveSeats();
  if (!alive.length) return [];
  let pos = alive.indexOf(anchor);
  if (pos === -1) pos = dir === 1 ? -1 : 0;
  const n = alive.length;
  const order = [];
  for (let i = 1; i <= n; i++) order.push(alive[(((pos + dir * i) % n) + n) % n]);
  if (sheriffLast) {
    const sh = game.sheriff();
    if (sh && sh.alive) {
      const i = order.indexOf(sh.seat);
      if (i !== -1) {
        order.splice(i, 1);
        order.push(sh.seat);
      }
    }
  }
  return order;
}

/**
 * 处理狼人自爆（包含竞选打断、吞徽逻辑与白狼王带人）
 * @param {object} game - 对局实例
 * @param {number} seat - 自爆座位号
 * @param {object} v - 自爆行动载荷
 * @param {object} opts - 选项（inElection: 是否处于警长竞选阶段）
 * @returns {Promise<'dayEnded'>}
 */
async function handleExplode(game, seat, v, { inElection }) {
  game.emit('explode', { actor: seat, data: { target: v.target || 0 } });
  await settleDeath(game, seat, 'explode_self', { firstDay: game.day === 1 });
  if (inElection) {
    game.swallowCount++;
    const mode = game.rules.badgeSwallow;
    if (mode === 'single' || (mode === 'double' && game.swallowCount >= 2)) {
      game.badgeSwallowed = true;
      game.emit('system', { visibleTo: 'all', data: { code: 'badge_swallowed' }, text: '警徽被吞掉，本局不再有警长。' });
    } else {
      game.sheriffElectionPending = true;
      game.emit('system', { visibleTo: 'all', data: { code: 'election_interrupted' }, text: '警长竞选被打断，今日直接天黑；警徽保留，明日重新竞选。' });
    }
    if (v.target) await settleDeath(game, v.target, 'shot', {});
    await processShots(game);
    checkEnd(game);
    return 'dayEnded';
  }
  if (v.target) await settleDeath(game, v.target, 'shot', {});
  await processShots(game);
  checkEnd(game);
  return 'dayEnded';
}

/**
 * 消费人类狼通过 API 提交的“随时自爆”请求
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否发生了自爆
 */
async function consumeExplodeRequest(game) {
  const req = game.explodeRequest;
  if (!req) return false;
  game.explodeRequest = null;
  const p = game.player(req.seat);
  if (!p || !p.alive || game.finished || !game.rules.allowSelfExplode) return false;
  if (!ROLES[p.role] || !ROLES[p.role].selfExplode) return false;

  let target = req.target || 0;
  if (target && !game.player(target).alive) {
    game.emit('system', {
      visibleTo: 'all',
      data: { code: 'explode_dead_target', params: { seat: p.seat, role: p.role, target } },
      text: `⚠️ ${p.seat}号（${ROLES[p.role].name}）自爆：原目标 ${target}号 已出局，本次自爆不带人，天黑了。`,
    });
    target = 0;
  }
  game.logger.info('engine', `${req.seat}号 随时自爆生效（target=${target || 0}）`);
  await handleExplode(game, req.seat, { text: '', explode: true, target }, { inElection: false });
  return true;
}

/**
 * 处理骑士发起决斗（决斗狼人入夜，决斗好人骑士以死谢罪白天继续）
 * @param {object} game - 对局实例
 * @param {number} knightSeat - 骑士座位号
 * @param {number} target - 决斗目标座位号
 * @returns {Promise<'dayEnded'|'duelFail'>}
 */
async function handleDuel(game, knightSeat, target) {
  const kp = game.player(knightSeat);
  kp.revealed = true;
  game.emit('role_reveal', { visibleTo: 'all', actor: knightSeat, data: { seat: knightSeat, role: kp.role } });
  game.emit('duel', { actor: knightSeat, data: { target } });
  const tp = game.player(target);
  if (tp && tp.alive && ROLES[tp.role].team === 'wolf') {
    await settleDeath(game, target, 'duel_win', {});
    await processShots(game);
    checkEnd(game);
    game.emit('system', { visibleTo: 'all', data: { code: 'duel_win', params: { target } }, text: `⚔️ 决斗成功：${target}号 是狼人，立即出局，天黑了。` });
    return 'dayEnded';
  }
  await settleDeath(game, knightSeat, 'duel_fail', {});
  await processShots(game);
  checkEnd(game);
  game.emit('system', { visibleTo: 'all', data: { code: 'duel_fail', params: { target } }, text: `⚔️ 决斗失败：${target}号 是好人，骑士以死谢罪，白天继续。` });
  return 'duelFail';
}

/**
 * 消费人类骑士通过 API 提交的“随时决斗”请求
 * @param {object} game - 对局实例
 * @returns {Promise<'dayEnded'|'duelFail'|false>}
 */
async function consumeDuelRequest(game) {
  const req = game.duelRequest;
  if (!req) return false;
  game.duelRequest = null;
  const p = game.player(req.seat);
  if (!p || !p.alive || game.finished || p.role !== 'knight') return false;
  const tp = Number.isInteger(req.target) ? game.player(req.target) : null;
  if (!tp || !tp.alive || req.target === req.seat) {
    game.emit('system', {
      visibleTo: 'all',
      data: { code: 'duel_cancelled', params: { seat: req.seat } },
      text: `⚠️ ${req.seat}号（骑士）的决斗目标已出局，本次决斗取消。`,
    });
    return false;
  }
  game.logger.info('engine', `${req.seat}号(骑士) 随时决斗生效（target=${req.target}）`);
  return handleDuel(game, req.seat, req.target);
}

/**
 * 白狼王/骑士在每次发言结束后按随机顺序询问是否发动白天技能
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否导致提前天黑
 */
async function daySkillCheck(game) {
  const actors = game.alivePlayers().filter((p) => !p.isHuman && (p.role === 'whitewolfking' || p.role === 'knight'));
  for (let i = actors.length - 1; i > 0; i--) {
    const j = Math.floor(game.rnd() * (i + 1));
    [actors[i], actors[j]] = [actors[j], actors[i]];
  }
  for (const p of actors) {
    if (game.finished || !p.alive) continue;
    if (p.role === 'whitewolfking') {
      const v = await askValidated(game, p.seat, { task: 'explode_check' }, fb(() => ({ explode: false })));
      if (v.explode) {
        await handleExplode(game, p.seat, v, { inElection: false });
        return true;
      }
    } else {
      const v = await askValidated(game, p.seat, {
        task: 'duel_check',
        candidates: game.aliveSeats().filter((x) => x !== p.seat),
      }, fb(() => ({ duel: false })));
      if (v.duel) {
        const r = await handleDuel(game, p.seat, v.target);
        if (r === 'dayEnded') return true;
      }
    }
  }
  return false;
}

/**
 * 白天发言主阶段
 * @param {object} game - 对局实例
 * @returns {Promise<'ok'|'dayEnded'>}
 */
async function speechPhase(game) {
  if (typeof game.markAnchor === 'function') game.markAnchor('speech');
  game.phase = 'speech';
  game.emit('phase', { data: { code: 'speech', title: `第${game.day}天 · 白天发言` } });
  if (await consumeExplodeRequest(game)) return 'dayEnded';

  for (const s of game.aliveSeats()) {
    const p = game.player(s);
    if (p.isHuman || game.finished) continue;
    if (!game.rules.allowSelfExplode || !ROLES[p.role].selfExplode) continue;
    const v = await askValidated(game, s, { task: 'explode_check' }, fb(() => ({ explode: false })));
    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return 'dayEnded';
    }
  }

  let order;
  const sh = game.sheriff();
  const deaths = game.lastNightDeaths || [];
  if (sh && sh.alive) {
    const v = await askValidated(game, sh.seat, { task: 'direction' }, fb(() => ({ direction: 'cw' })));
    const anchor = deaths.length ? deaths[0].seat : sh.seat;
    order = buildSpeechOrder(game, anchor, v.direction === 'cw' ? 1 : -1, game.rules.sheriffFinalSpeech);
    game.emit('direction', { actor: sh.seat, data: { by: sh.seat, direction: v.direction, startSeat: order[0] || 0 } });
  } else {
    let anchor;
    if (game.rules.noSheriffSpeechStart === 'afterDeath' && deaths.length) anchor = deaths[0].seat;
    else anchor = randomOf(game.aliveSeats(), game.rnd);
    order = buildSpeechOrder(game, anchor, 1, false);
    game.emit('system', {
      visibleTo: 'all',
      data: { code: 'speech_order', params: { start: order[0] || 0 } },
      text: order.length ? `今天从 ${order[0]}号 开始顺时针依次发言。` : '',
    });
  }
  game.lastSpeechOrder = order;

  for (const s of order) {
    if (game.winner) return 'ok';
    const p = game.player(s);
    if (!p.alive) continue;
    if (await consumeExplodeRequest(game)) return 'dayEnded';
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    const explodeTargets = () => game.aliveSeats().filter((x) => x !== s);
    const v = await askValidated(game, s, {
      task: 'speech',
      speechOrder: order,
      speechRound: 'day',
      canExplode,
      candidates: explodeTargets(),
    }, fb(() => ({ text: '我过。' })));

    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return 'dayEnded';
    }
    emitSpeech(game, s, v, 'day');
    if (await consumeExplodeRequest(game)) return 'dayEnded';
    const dr = await consumeDuelRequest(game);
    if (dr === 'dayEnded') return 'dayEnded';
    if (await daySkillCheck(game)) return 'dayEnded';
  }
  return 'ok';
}

module.exports = {
  buildSpeechOrder,
  handleExplode,
  consumeExplodeRequest,
  handleDuel,
  consumeDuelRequest,
  daySkillCheck,
  speechPhase,
};
