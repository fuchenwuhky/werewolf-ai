/**
 * flow-vote.js — 投票、平票 PK、弃票统计与放逐结算
 *
 * 负责收集全场合法玩家选票（支持人机并行、秘密投票）、
 * 统计乌鸦诅咒加权与警长 1.5 票权重、平票 PK 轮次以及白痴翻牌豁免与放逐出局。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb } = require('./flow-ask');
const { settleDeath, processShots, checkEnd } = require('../resolution/flow-death');
const { consumeExplodeRequest, consumeDuelRequest, handleExplode } = require('./flow-day');

/**
 * 计算当前放逐/PK投票中乌鸦诅咒的加权票数
 * @param {object} game - 对局实例
 * @param {string} task - 任务名称（vote / pk_vote）
 * @param {Array<number>} candidates - 候选座位列表
 * @returns {Record<number, number>} 目标座位 -> 加权票数
 */
function computeCurseBonus(game, task, candidates) {
  const curseBonus = {};
  if ((task === 'vote' || task === 'pk_vote') && Array.isArray(game.activeCurse)) {
    for (const t of game.activeCurse) {
      if (t && candidates.includes(t)) {
        curseBonus[t] = (curseBonus[t] || 0) + game.rules.crowVoteBonus;
      }
    }
  }
  return curseBonus;
}

/**
 * 收集并等待全场合法投票者的选票
 * @param {object} game - 对局实例
 * @param {object} req - 任务请求
 * @param {Array<object>} eligible - 合法投票玩家列表
 * @returns {Promise<Map<number, object>>} 座位 -> 投票结果载荷
 */
async function gatherBallots(game, req, eligible) {
  const human = eligible.find((p) => p.isHuman);
  const humanJob = human
    ? game.ask(human.seat, req).then(
        (v) => ({ ok: true, v }),
        (err) => ({ ok: false, err }),
      )
    : null;
  const bySeat = new Map();
  const aiVoters = eligible.filter((p) => !p.isHuman);
  if (aiVoters.length) game.emit('vote_progress', { data: { done: 0, total: aiVoters.length } });

  if (game.parallelLlm && aiVoters.length > 1) {
    let done = 0;
    await Promise.all(aiVoters.map(async (p) => {
      const v = await askValidated(game, p.seat, req, fb(() => ({ target: 0 })));
      bySeat.set(p.seat, v);
      done++;
      game.emit('vote_progress', { data: { done, total: aiVoters.length } });
    }));
  } else {
    for (const p of aiVoters) {
      const v = await askValidated(game, p.seat, req, fb(() => ({ target: 0 })));
      bySeat.set(p.seat, v);
      game.emit('vote_progress', { data: { done: bySeat.size, total: aiVoters.length } });
    }
  }

  if (humanJob) {
    const r = await humanJob;
    if (!r.ok) {
      if (r.err && r.err.code === 'FORCE_ENDED') throw r.err;
      bySeat.set(human.seat, { target: 0 });
    } else {
      bySeat.set(human.seat, r.v);
    }
  }
  return bySeat;
}

/**
 * 统计选票并结算出最高票与平票状态
 * @param {object} game - 对局实例
 * @param {Array<object>} eligible - 合法投票玩家列表
 * @param {Map<number, object>} bySeat - 座位 -> 选票
 * @param {Record<number, number>} curseBonus - 诅咒加权
 * @returns {{votes: Array<object>, tally: Record<string, number>, topSeats: Array<number>, allZero: boolean}}
 */
function tallyBallots(game, eligible, bySeat, curseBonus) {
  const votes = [];
  for (const p of eligible) {
    const v = bySeat.get(p.seat) || { target: 0 };
    const weight = p.isSheriff ? game.rules.sheriffVoteWeight : 1;
    votes.push({ seat: p.seat, target: v.target, weight });
    game.emit('vote_cast', { actor: p.seat, visibleTo: [p.seat], data: { target: v.target } });
  }
  const tally = {};
  for (const v of votes) {
    const key = String(v.target);
    tally[key] = (tally[key] || 0) + v.weight;
  }
  for (const [t, b] of Object.entries(curseBonus)) {
    tally[t] = (tally[t] || 0) + b;
  }
  game.emit('vote_reveal', { data: Object.keys(curseBonus).length ? { votes, tally, curseBonus } : { votes, tally } });

  let max = 0;
  let topSeats = [];
  for (const [t, n] of Object.entries(tally)) {
    const ti = Number(t);
    if (ti === 0) continue;
    if (n > max) {
      max = n;
      topSeats = [ti];
    } else if (n === max) {
      topSeats.push(ti);
    }
  }
  const allZero = max === 0;
  return { votes, tally, topSeats, allZero };
}

/**
 * 秘密投票主流程（互相不可见，协同收集与加权统计）
 * @param {object} game - 对局实例
 * @param {object} params
 * @param {string} params.task - 任务标识
 * @param {Array<number>} params.voters - 投票资格座位列表
 * @param {Array<number>} params.candidates - 候选目标列表
 * @param {boolean} params.allowNone - 是否允许弃票
 * @returns {Promise<{votes: Array<object>, tally: Record<string, number>, topSeats: Array<number>, allZero: boolean}>}
 */
async function secretVote(game, { task, voters, candidates, allowNone }) {
  const curseBonus = computeCurseBonus(game, task, candidates);
  const req = { task, candidates, allowNone };
  const eligible = voters.map((s) => game.player(s)).filter((p) => p.alive && !p.lostVote);
  const bySeat = await gatherBallots(game, req, eligible);
  return tallyBallots(game, eligible, bySeat, curseBonus);
}

/**
 * 放逐投票阶段（投票、平票 PK 发言与二次投票）
 * @param {object} game - 对局实例
 */
async function votePhase(game) {
  game.phase = 'vote';
  game.emit('phase', { data: { code: 'vote', title: '放逐投票' } });
  if (await consumeExplodeRequest(game)) return;
  if (await consumeDuelRequest(game)) return;

  const voters = game.alivePlayers().filter((p) => !p.lostVote).map((p) => p.seat);
  const candidates = game.aliveSeats();
  const r = await secretVote(game, { task: 'vote', voters, candidates, allowNone: true });
  if (await consumeExplodeRequest(game)) return;
  if (await consumeDuelRequest(game)) return;

  if (r.allZero) {
    game.emit('system', { visibleTo: 'all', data: { code: 'all_abstain' }, text: '全员弃票，今天无人被放逐。' });
    return;
  }
  if (r.topSeats.length === 1) {
    await exile(game, r.topSeats[0]);
    return;
  }

  game.phase = 'pk';
  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'exile_tie', params: { seats: r.topSeats.slice() } },
    text: `平票！${r.topSeats.join('、')} 号进行 PK 发言。`,
  });

  const pkOrder = (game.lastSpeechOrder || []).filter((s) => r.topSeats.includes(s)).reverse();
  const missing = r.topSeats.filter((s) => !pkOrder.includes(s));
  pkOrder.push(...missing);

  for (const s of pkOrder) {
    const p = game.player(s);
    if (!p.alive) continue;
    if (await consumeExplodeRequest(game)) return;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    const v = await askValidated(game, s, {
      task: 'pk_speech',
      speechOrder: pkOrder,
      speechRound: 'exile_pk',
      canExplode,
      candidates: game.aliveSeats().filter((x) => x !== s),
    }, fb(() => ({ text: '我再说明一下，我不是狼。' })));

    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return;
    }
    emitSpeech(game, s, v, 'pk');
    if (await consumeExplodeRequest(game)) return;
    if (await consumeDuelRequest(game)) return;
  }

  const voters2 = voters.filter((s) => !r.topSeats.includes(s));
  const r2 = await secretVote(game, { task: 'pk_vote', voters: voters2, candidates: r.topSeats, allowNone: true });
  if (r2.allZero || r2.topSeats.length !== 1) {
    game.emit('system', { visibleTo: 'all', data: { code: 'runoff_tie' }, text: 'PK 后仍未分出胜负，今天无人被放逐。' });
    return;
  }
  await exile(game, r2.topSeats[0]);
}

/**
 * 执行放逐某玩家出局（白痴翻牌免死保留发言权但剥夺投票权）
 * @param {object} game - 对局实例
 * @param {number} seat - 被放逐座位号
 */
async function exile(game, seat) {
  const p = game.player(seat);
  if (p.role === 'idiot' && !p.lostVote) {
    p.revealed = true;
    p.lostVote = true;
    game.emit('idiot_save', { actor: seat, data: { seat } });
    return;
  }
  const isWolf = ROLES[p.role]?.category === 'wolf';
  game.lastExiled = { day: game.day, seat, role: p.role, isWolf };
  await settleDeath(game, seat, 'vote_out', {});
  await processShots(game);
  checkEnd(game);
}

module.exports = {
  computeCurseBonus,
  gatherBallots,
  tallyBallots,
  secretVote,
  votePhase,
  exile,
};
