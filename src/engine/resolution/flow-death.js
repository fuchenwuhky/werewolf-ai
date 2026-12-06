/**
 * flow-death.js — 死亡结算、开枪触发、警徽移交与黎明宣布
 *
 * 负责执行玩家出局状态变更、遗言广播、翻牌公告、
 * 警徽移交、猎人/狼王开枪结算与狼美人殉情链条，
 * 以及僵局护栏计算与胜负状态检查。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { triggersCharm } = require('./damage');
const { emitSpeech, askValidated, fb } = require('../phases/flow-ask');

/** 僵局护栏阈值：连续这么多天（昼+夜）无人出局即判定平局结算 */
const STALE_DAYS = 3;

/**
 * 推进连续无出局天数计数并判断是否僵局
 * @param {number} lastAliveCount - 上轮存活人数
 * @param {number} aliveNow - 当前存活人数
 * @param {number} staleDays - 原连续无出局天数
 * @returns {{staleDays: number, settle: boolean}}
 */
function advanceStaleDays(lastAliveCount, aliveNow, staleDays) {
  const next = aliveNow === lastAliveCount ? staleDays + 1 : 0;
  return { staleDays: next, settle: next >= STALE_DAYS };
}

/**
 * 记录胜负结果到对局实例
 * @param {object} game - 对局实例
 * @param {object} w - 胜负结果描述
 */
function setWinner(game, w) {
  if (!game.winner) {
    game.winner = w.winner;
    game.winReason = w.reason;
    game._lastWin = w;
  }
}

/**
 * 检查当前对局是否已达获胜条件
 * @param {object} game - 对局实例
 * @returns {boolean} 是否产生胜负
 */
function checkEnd(game) {
  const w = game.checkWin();
  if (w) setWinner(game, w);
  return !!w;
}

/**
 * 夜晚死亡尚未公布时预判胜负（如女巫毒死最后一狼）
 * @param {object} game - 对局实例
 * @returns {object|null} 胜负描述或 null
 */
function checkWinWithPending(game) {
  // 本轮待结算死亡的座位集合（用于把"已死未结算"的玩家排除出存活判定）
  const dead = new Set(game.pendingDeaths.map((d) => d.seat));
  // 真正还活着的玩家：存活列表里剔除待结算死亡者
  const alive = game.alivePlayers().filter((p) => !dead.has(p.seat));
  // 存活狼人
  const wolves = alive.filter((p) => game.categoryOf(p) === 'wolf');
  if (wolves.length === 0) return { winner: 'good', reason: '所有狼人已出局，好人阵营获胜！' };
  // 存活神职
  const gods = alive.filter((p) => game.categoryOf(p) === 'god');
  // 存活平民
  const villagers = alive.filter((p) => game.categoryOf(p) === 'villager');
  if (gods.length === 0) return { winner: 'wolf', reason: '所有神职出局，狼人屠边成功！' };
  if (villagers.length === 0) return { winner: 'wolf', reason: '所有平民出局，狼人屠边成功！' };
  return null;
}

/**
 * 警长出局后的警徽移交或撕毁处理
 * @param {object} game - 对局实例
 * @param {number} seat - 原警长座位号
 */
async function badgeResolve(game, seat) {
  const p = game.player(seat);
  p.isSheriff = false;
  const aliveOthers = game.aliveSeats();
  if (!aliveOthers.length) {
    game.emit('badge_pass', { actor: seat, data: { to: 0 } });
    return;
  }
  const v = await askValidated(game, seat, {
    task: 'badge_pass',
    _allowDead: true,
    candidates: game.aliveSeats(),
  // 兜底：模型未给出合法目标时按"空刀"处理（不消耗随机数、不产生死亡）
  }, fb(() => ({ target: 0 })));

  if (v && v.target && game.player(v.target).alive) {
    game.player(v.target).isSheriff = true;
    game.emit('badge_pass', { actor: seat, data: { to: v.target } });
  } else {
    game.emit('badge_pass', { actor: seat, data: { to: 0 } });
  }
}

/** 判断出局玩家是否满足当前死因的遗言条件 */
function shouldLeaveLastWords(game, cause, opts) {
  if (cause === 'wolf_kill' || cause === 'poison') return !!opts.firstNight && game.rules.lastWords.night1;
  if (cause === 'vote_out') return game.rules.lastWords.exiled;
  if (cause === 'shot' || cause === 'explode_target') return game.rules.lastWords.shotVictim;
  if (cause === 'explode_self') return game.rules.allowSelfExplode && game.rules.explodeLastWords === 'firstDay' && !!opts.firstDay;
  return false;
}

/** 在允许遗言时向玩家请求并广播遗言 */
async function emitLastWordsIfAllowed(game, seat, cause, opts) {
  if (!shouldLeaveLastWords(game, cause, opts)) return;
  const req = { task: 'lastwords', _allowDead: true };
  // 遗言/发言类询问：失败时回空文本（不阻断结算流程）
  const v = await askValidated(game, seat, req, fb(() => ({ text: '' })));
  const text = (v && v.text) || '';
  emitSpeech(game, seat, { text: text || '（他没有留下遗言。）', degraded: !text }, 'lastwords');
}

/** 触发死亡后的开枪队列登记与狼美人殉情链 */
async function triggerDeathFollowups(game, p, seat, cause) {
  const trig = ROLES[p.role].deathTrigger;
  if (trig && trig.shoot && trig.on.includes(cause)) {
    game._shots.push(seat);
    game.logger.info('engine', `${seat}号(${ROLES[p.role].name}) 因 ${cause} 触发开枪技能`);
  }
  if (p.role !== 'wolfbeauty') return;
  const ts = game.charmMap[seat];
  delete game.charmMap[seat];
  if (ts == null || !triggersCharm(cause)) return;
  const tp = game.player(ts);
  if (tp && tp.alive) {
    game.logger.info('engine', `${ts}号 因狼美人（${seat}号）出局而殉情`);
    await settleDeath(game, ts, 'charm_follow', {});
  }
}

/**
 * 结算单名玩家死亡（包含翻牌、遗言、警徽移交、开枪标记与殉情链）
 * @param {object} game - 对局实例
 * @param {number} seat - 出局座位号
 * @param {string} cause - 死因
 * @param {object} [opts={}] - 额外选项（firstNight, firstDay）
 */
async function settleDeath(game, seat, cause, opts = {}) {
  const p = game.player(seat);
  if (!p.alive) return;
  p.alive = false;
  p.deathDay = game.day;
  p.deathCause = cause;

  if (game.rules.revealOnDeath) {
    p.revealed = true;
    game.emit('role_reveal', { visibleTo: 'all', actor: seat, data: { seat, role: p.role } });
  } else {
    game.emit('role_reveal', { actor: seat, visibleTo: [seat], data: { seat, role: p.role } });
  }

  await emitLastWordsIfAllowed(game, seat, cause, opts);
  if (p.isSheriff) await badgeResolve(game, seat);
  await triggerDeathFollowups(game, p, seat, cause);
}

/**
 * 依次处理待开枪队列中的技能释放
 * @param {object} game - 对局实例
 */
async function processShots(game) {
  while (game._shots && game._shots.length) {
    if (checkEnd(game)) return;
    const seat = game._shots.shift();
    if (!game.player(seat)) continue;
  // 开枪询问：允许已死亡者应答（_allowDead），失败时回"不开枪"
    const v = await askValidated(game, seat, { task: 'shoot', _allowDead: true }, fb(() => ({ target: 0 })));
    game.emit('shoot', { actor: seat, data: { target: v ? v.target : 0 } });
    if (v && v.target) await settleDeath(game, v.target, 'shot', {});
  }
}

/**
 * 黎明公布阶段：公布夜间死讯、结算遗言并处理开枪
 * @param {object} game - 对局实例
 */
async function dawnPhase(game) {
  game.phase = 'dawn';
  const deaths = game.pendingDeaths;
  game.pendingDeaths = [];
  game.emit('deaths', { data: { deaths } });
  const firstNight = game.day === 1;
  for (const d of deaths) {
    await settleDeath(game, d.seat, d.cause, { firstNight });
  }
  await processShots(game);
  checkEnd(game);
}

module.exports = {
  STALE_DAYS,
  advanceStaleDays,
  setWinner,
  checkEnd,
  checkWinWithPending,
  badgeResolve,
  settleDeath,
  processShots,
  dawnPhase,
};
