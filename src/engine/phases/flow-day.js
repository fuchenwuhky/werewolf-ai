/**
 * flow-day.js — 白天发言流、随时自爆与骑士决斗状态机
 *
 * 负责构建白天发言顺逆时针序列、白天轮流发言、
 * 人类狼/骑士随时插话自爆与决斗的消费拦截、白狼王/骑士发言后技能询问。
 *
 * 随机数约定：本文件只在两处消费随机数 —— 无警长时抽取发言起点（randomOf，恰好 1 次）
 * 与 daySkillCheck 的 Fisher-Yates 洗牌（恰好 技能询问对象数 - 1 次）。
 * 调用次数与顺序即语义，不可增减、合并或提前，否则同一 seed 的牌局会改变。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb, randomOf } = require('./flow-ask');
const { settleDeath, processShots, checkEnd } = require('../resolution/flow-death');

/**
 * 从 anchor 下家开始沿指定方向环绕存活座位构建发言顺序
 *
 * 口径：anchor 必须是存活座位，否则按方向取边界（顺时针取"最后一个座位之前"、
 * 逆时针取"第一个座位之前"），等价于从队首/队尾起算；存活座位表按座位号升序，
 * 因此同一状态下的顺序完全确定（不消费随机数）。
 * sheriffLast 为真且警长存活时，把警长从原位置摘出并追加到队尾（压轴发言）。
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
 *
 * 事件顺序（对外契约）：先广播 explode，再结算自爆者出局（原因 explode_self，
 * 首日标记 firstDay），然后才是竞选相关分支与带人结算 —— 顺序影响回放与存档。
 * 竞选分支（inElection）：累计 swallowCount 并按 rules.badgeSwallow 判定"警徽被吞"
 * （single 一次即吞、double 两次才吞）或"竞选被打断、警徽保留待明日重选"。
 * 返回约定：无论哪种分支都返回 'dayEnded'（自爆必然结束当天白天）。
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
 * 校验自爆带人目标：目标已出局时降级为"不带人"，并广播一条公开提示
 *
 * 口径：目标为 0（不带人）时原样返回且不广播；目标座位已出局则改为 0 并提示
 * "原目标已出局、本次自爆不带人"，该降级只影响带人，自爆本身仍然生效。
 * @param {object} game - 对局实例
 * @param {object} p - 自爆者玩家
 * @param {number} target - 请求里的原始目标座位
 * @returns {number} 实际生效的目标座位（0 = 不带人）
 */
function resolveExplodeTarget(game, p, target) {
  if (!target || game.player(target).alive) return target;
  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'explode_dead_target', params: { seat: p.seat, role: p.role, target } },
    text: `⚠️ ${p.seat}号（${ROLES[p.role].name}）自爆：原目标 ${target}号 已出局，本次自爆不带人，天黑了。`,
  });
  return 0;
}

/**
 * 消费人类狼通过 API 提交的“随时自爆”请求
 *
 * 受理条件（全部满足才生效）：请求者存在、存活、对局未结束、规则允许自爆、
 * 且该角色的规则表标记 selfExplode（例如石像鬼不能自爆）。
 * 请求一旦存在就无条件清空（无论是否受理），避免同一请求被重复消费。
 * 目标口径：目标已出局时降级为不带人（见 resolveExplodeTarget）。
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否发生了自爆
 */
async function consumeExplodeRequest(game) {
  const req = game.explodeRequest;
  if (!req) return false;
  game.explodeRequest = null;
  const p = game.player(req.seat);
  // 受理条件：请求者存在、存活、对局未结束、规则允许自爆
  if (!p || !p.alive || game.finished || !game.rules.allowSelfExplode) return false;
  if (!ROLES[p.role] || !ROLES[p.role].selfExplode) return false;

  // 目标降级：目标已出局则本次自爆不带人（自爆本身照常生效）
  const target = resolveExplodeTarget(game, p, req.target || 0);
  game.logger.info('engine', `${req.seat}号 随时自爆生效（target=${target || 0}）`);
  await handleExplode(game, req.seat, { text: '', explode: true, target }, { inElection: false });
  return true;
}

/**
 * 处理骑士发起决斗（决斗狼人入夜，决斗好人骑士以死谢罪白天继续）
 *
 * 事件顺序（对外契约）：先翻牌（role_reveal）再广播 duel，然后才结算死亡与胜负。
 * 判定口径：目标存活且 ROLES[target].team === 'wolf' 才算决斗成功（team 而非 category，
 * 隐狼/石像鬼等按规则表取值）；目标出局或不存在一律走"以死谢罪"分支。
 * 返回约定：决斗成功返回 'dayEnded'（天黑），失败返回 'duelFail'（白天继续）。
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
 *
 * 受理条件：请求者存在、存活、对局未结束、且身份恰为 knight；请求一旦存在就无条件清空。
 * 目标口径：目标必须是整数座位、存活、且不是自己，否则广播 duel_cancelled 并放弃本次决斗
 * （返回 false，不消耗骑士技能，白天继续）。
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
 * 询问单个骑士是否发动决斗，并按其结果回报是否提前天黑
 *
 * 候选口径：除自己以外的全部存活座位；询问前重新取，反映最新出局情况。
 * 失败处理：模型异常由 askValidated 兜底为"不决斗"；决斗失败（以死谢罪）不结束白天。
 * @param {object} game - 对局实例
 * @param {object} p - 骑士玩家
 * @returns {Promise<boolean>} 是否因决斗成功导致提前天黑
 */
async function askKnightDuel(game, p) {
  // 兜底：模型异常或超时视为不发动决斗
  const noDuel = fb(() => ({ duel: false }));
  // 决斗候选：除自己以外的全部存活座位
  const targets = game.aliveSeats().filter((x) => x !== p.seat);
  const v = await askValidated(game, p.seat, { task: 'duel_check', candidates: targets }, noDuel);
  if (!v.duel) return false;
  const r = await handleDuel(game, p.seat, v.target);
  return r === 'dayEnded';
}

/**
 * 白狼王/骑士在每次发言结束后按随机顺序询问是否发动白天技能
 *
 * 随机数口径（不可改）：先对询问对象做 Fisher-Yates 原地洗牌，恰好消耗
 * "询问对象数 - 1" 次随机数；对象数 ≤1 时不消耗。洗牌结果决定询问顺序，
 * 而询问顺序会通过消耗模型决策影响对局走向，因此该次数与顺序即语义。
 * 对象口径：存活的 AI 白狼王与骑士；人类玩家走 API 主动提交，不在此询问。
 * 失败处理：模型异常一律按"不发动"兜底；白狼王自爆成功或骑士决斗成功都返回 true（提前天黑）。
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否导致提前天黑
 */
async function daySkillCheck(game) {
  // 询问对象：存活的 AI 白狼王与骑士（人类玩家不在询问范围）
  const actors = game.alivePlayers().filter((p) => !p.isHuman && (p.role === 'whitewolfking' || p.role === 'knight'));
  // 询问顺序：Fisher-Yates 原地洗牌，消耗 actors.length - 1 次随机数
  for (let i = actors.length - 1; i > 0; i--) {
    const j = Math.floor(game.rnd() * (i + 1));
    [actors[i], actors[j]] = [actors[j], actors[i]];
  }
  // 兜底：模型异常时视为不发动白天技能
  const noExplode = fb(() => ({ explode: false }));
  for (const p of actors) {
    if (game.finished || !p.alive) continue;
    if (p.role === 'whitewolfking') {
      const v = await askValidated(game, p.seat, { task: 'explode_check' }, noExplode);
      if (v.explode) {
        await handleExplode(game, p.seat, v, { inElection: false });
        return true;
      }
    } else if (await askKnightDuel(game, p)) {
      // 骑士决斗成功即天黑；决斗失败则白天继续，继续问下一位
      return true;
    }
  }
  return false;
}

/**
 * 发言前的自爆预询问：逐个问存活 AI 自爆型角色是否立即自爆
 *
 * 顺序口径：按存活座位升序逐个询问（与后续发言顺序无关，不可改成洗牌或并发）；
 * 人类玩家不在询问范围（人类通过 API 主动提交自爆请求）。
 * 失败处理：模型异常兜底为不自爆；一旦有人自爆即结算并立即天黑。
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否已因自爆提前天黑
 */
async function askDayExplodeChecks(game) {
  for (const s of game.aliveSeats()) {
    const p = game.player(s);
    if (p.isHuman || game.finished) continue;
    if (!game.rules.allowSelfExplode || !ROLES[p.role].selfExplode) continue;
    // 兜底：模型异常或超时视为不自爆
    const v = await askValidated(game, s, { task: 'explode_check' }, fb(() => ({ explode: false })));
    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return true;
    }
  }
  return false;
}

/**
 * 有警长时的发言顺序：警长选顺/逆时针方向并决定起点
 *
 * 起点口径：昨夜有死亡则从死者下家开始，否则从警长自己开始；方向由警长决定，
 * 警长是否压轴由 rules.sheriffFinalSpeech 决定。本分支不消耗随机数。
 * 失败处理：方向询问由 askValidated 兜底为顺时针。
 * @param {object} game - 对局实例
 * @param {object} sh - 警长玩家
 * @param {Array<object>} deaths - 昨夜死亡记录
 * @returns {Promise<Array<number>>} 发言座位顺序
 */
async function sheriffSpeechOrder(game, sh, deaths) {
  // 兜底：模型异常时默认顺时针
  const v = await askValidated(game, sh.seat, { task: 'direction' }, fb(() => ({ direction: 'cw' })));
  const anchor = deaths.length ? deaths[0].seat : sh.seat;
  const order = buildSpeechOrder(game, anchor, v.direction === 'cw' ? 1 : -1, game.rules.sheriffFinalSpeech);
  game.emit('direction', { actor: sh.seat, data: { by: sh.seat, direction: v.direction, startSeat: order[0] || 0 } });
  return order;
}

/**
 * 无警长时的发言顺序：按规则取起点后顺时针排列
 *
 * 随机数口径（不可改）：仅当规则不是"从昨夜死亡者下家开始"、或昨夜无人死亡时，
 * 用 randomOf 从存活座位里抽一次起点，恰好消耗 1 个随机数；afterDeath 且确有死亡时不消耗。
 * @param {object} game - 对局实例
 * @param {Array<object>} deaths - 昨夜死亡记录
 * @returns {Array<number>} 发言座位顺序
 */
function defaultSpeechOrder(game, deaths) {
  let anchor;
  if (game.rules.noSheriffSpeechStart === 'afterDeath' && deaths.length) anchor = deaths[0].seat;
  else anchor = randomOf(game.aliveSeats(), game.rnd);
  const order = buildSpeechOrder(game, anchor, 1, false);
  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'speech_order', params: { start: order[0] || 0 } },
    text: order.length ? `今天从 ${order[0]}号 开始顺时针依次发言。` : '',
  });
  return order;
}

/**
 * 决定今天的发言顺序（有警长由警长定方向，无警长按规则取起点）
 *
 * 分支口径：警长存在且存活才走警长分支；警长已出局等同于无警长（本局规则不做警徽移交判定）。
 * @param {object} game - 对局实例
 * @returns {Promise<Array<number>>} 发言座位顺序
 */
async function resolveSpeechOrder(game) {
  const sh = game.sheriff();
  const deaths = game.lastNightDeaths || [];
  if (sh && sh.alive) return sheriffSpeechOrder(game, sh, deaths);
  return defaultSpeechOrder(game, deaths);
}

/**
 * 发言结束后的外部请求消费：自爆 → 天黑；决斗成功 → 天黑；白天技能发动 → 天黑
 *
 * 口径：自爆请求只要生效就结束白天；决斗请求只有 'dayEnded' 才结束（'duelFail' 表示
 * 骑士以死谢罪、白天继续）；三项按固定顺序消费，顺序影响事件序列与随机数消耗。
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否应结束白天阶段
 */
async function afterSpeechInterrupts(game) {
  if (await consumeExplodeRequest(game)) return true;
  const dr = await consumeDuelRequest(game);
  if (dr === 'dayEnded') return true;
  return daySkillCheck(game);
}

/**
 * 按发言顺序逐位发言，并在每次发言前后消费人类提交的自爆/决斗请求
 *
 * 顺序与中断口径：严格按 order 依次进行；出局者跳过且不占发言位；一旦产生胜者
 * 立即返回 'ok'（不再走完剩余发言）；自爆、决斗成功或白天技能生效都立刻返回 'dayEnded'。
 * 失败处理：发言由 askValidated 兜底为固定台词，不中断流程。
 * @param {object} game - 对局实例
 * @param {Array<number>} order - 发言座位顺序
 * @returns {Promise<'ok'|'dayEnded'>}
 */
async function runSpeechTurns(game, order) {
  // 兜底发言：模型异常时用固定台词，避免白天出现空场
  const speechFallback = fb(() => ({ text: '我过。' }));
  for (const s of order) {
    if (game.winner) return 'ok';
    const p = game.player(s);
    if (!p.alive) continue;
    if (await consumeExplodeRequest(game)) return 'dayEnded';
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    // 自爆带人候选：除自己以外的全部存活座位（每次询问前重新取，反映最新出局情况）
    const targets = game.aliveSeats().filter((x) => x !== s);
    const v = await askValidated(game, s, {
      task: 'speech',
      speechOrder: order,
      speechRound: 'day',
      canExplode,
      candidates: targets,
    }, speechFallback);

    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return 'dayEnded';
    }
    emitSpeech(game, s, v, 'day');
    if (await afterSpeechInterrupts(game)) return 'dayEnded';
  }
  return 'ok';
}

/**
 * 白天发言主阶段
 *
 * 阶段顺序（不可调换）：标记断点锚点 → 广播 phase=speech → 消费自爆请求 →
 * 自爆预询问 → 决定发言顺序并记录 lastSpeechOrder → 逐位发言。
 * 返回约定：'dayEnded' 表示因自爆/决斗提前天黑，调用方不再执行放逐投票。
 * @param {object} game - 对局实例
 * @returns {Promise<'ok'|'dayEnded'>}
 */
async function speechPhase(game) {
  if (typeof game.markAnchor === 'function') game.markAnchor('speech');
  game.phase = 'speech';
  game.emit('phase', { data: { code: 'speech', title: `第${game.day}天 · 白天发言` } });
  if (await consumeExplodeRequest(game)) return 'dayEnded';
  if (await askDayExplodeChecks(game)) return 'dayEnded';

  const order = await resolveSpeechOrder(game);
  game.lastSpeechOrder = order;
  return runSpeechTurns(game, order);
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
