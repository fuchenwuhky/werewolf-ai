/**
 * flow-sheriff.js — 警长竞选、上警演讲、警下投票与平票 PK 状态机
 *
 * 负责收集全场上警报名、主持竞选发言与退水、警下秘密投票、
 * 平票 PK 逆序竞选发言以及当选授徽。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb } = require('./flow-ask');
const { handleExplode } = require('./flow-day');
const { secretVote } = require('./flow-vote');

/**
 * 收集全场上警报名候选人
 * @param {object} game - 对局实例
 * @returns {Promise<Array<number>>} 最终上警候选人座位号列表
 */
async function collectSheriffCandidates(game) {
  const alive = game.alivePlayers();
  const runResults = [];
  const askRun = async (p) => {
    const v = await askValidated(game, p.seat, { task: 'sheriff_run' }, fb(() => ({ run: false })));
    runResults.push({ seat: p.seat, run: !!v.run });
  };
  if (game.parallelLlm && alive.length > 1) {
    await Promise.all(alive.map(askRun));
  } else {
    for (const p of alive) await askRun(p);
  }
  runResults.sort((a, b) => a.seat - b.seat);
  const candidates = [];
  for (const r of runResults) {
    if (r.run) {
      game.player(r.seat).everRanSheriff = true;
      candidates.push(r.seat);
    }
    game.emit('sheriff_run', { actor: r.seat, data: { run: r.run } });
  }
  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'sheriff_candidates', params: { seats: candidates.slice() } },
    text: candidates.length ? `🎩 上警名单：${candidates.join('、')} 号` : '🎩 无人上警，本局没有警长。',
  });
  return candidates;
}

/**
 * 运行警上候选人竞选发言（包含退水与自爆打断）
 * @param {object} game - 对局实例
 * @param {Array<number>} candidates - 候选座位列表
 * @returns {Promise<{campaignOrder: Array<number>, exploded: boolean, dayEnded: boolean}>}
 */
async function conductSheriffCampaignSpeeches(game, candidates) {
  const campaignOrder = [];
  for (const s of candidates) {
    const p = game.player(s);
    if (!p.alive) continue;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    const v = await askValidated(game, s, {
      task: 'sheriff_speech',
      speechRound: 'campaign',
      speechOrder: candidates,
      canExplode,
      canWithdraw: true,
      candidates: game.aliveSeats().filter((x) => x !== s),
    }, fb(() => ({ text: '大家好。', withdraw: false })));

    if (v.explode) {
      const r = await handleExplode(game, s, v, { inElection: true });
      if (game.badgeSwallowed) return { campaignOrder, exploded: true, dayEnded: false };
      if (r === 'dayEnded') return { campaignOrder, exploded: true, dayEnded: true };
      continue;
    }
    campaignOrder.push(s);
    emitSpeech(game, s, v, 'sheriff');
    if (v.withdraw) {
      game.emit('withdraw', { actor: s, data: {} });
      p._withdrawn = true;
    }
  }
  return { campaignOrder, exploded: false, dayEnded: false };
}

/**
 * 运行警长竞选平票 PK 发言（逆序进行发言与自爆处理）
 * @param {object} game - 对局实例
 * @param {Array<number>} pkOrder - PK 发言顺序
 * @returns {Promise<{exploded: boolean, dayEnded: boolean}>}
 */
async function conductSheriffPkSpeeches(game, pkOrder) {
  for (const s of pkOrder) {
    const p = game.player(s);
    if (!p.alive) continue;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    const v = await askValidated(game, s, {
      task: 'sheriff_speech',
      speechRound: 'sheriff_pk',
      speechOrder: pkOrder,
      canExplode,
      canWithdraw: false,
      candidates: game.aliveSeats().filter((x) => x !== s),
    }, fb(() => ({ text: '再给大家讲讲我的逻辑。' })));

    if (v.explode) {
      const r2 = await handleExplode(game, s, v, { inElection: true });
      if (game.badgeSwallowed) return { exploded: true, dayEnded: false };
      if (r2 === 'dayEnded') return { exploded: true, dayEnded: true };
      continue;
    }
    emitSpeech(game, s, v, 'pk');
  }
  return { exploded: false, dayEnded: false };
}

/**
 * 当选警长并广播当选事件
 * @param {object} game - 对局实例
 * @param {number} seat - 当选座位号
 */
function electSheriff(game, seat) {
  game.player(seat).isSheriff = true;
  game.emit('sheriff_elected', { actor: seat, data: { seat } });
}

/**
 * 警长竞选主流程
 * @param {object} game - 对局实例
 * @returns {Promise<'ok'|'dayEnded'>}
 */
async function electionPhase(game) {
  game.phase = 'sheriff';
  if (game.badgeSwallowed) return 'ok';
  game.emit('phase', { data: { code: 'sheriff', title: '警长竞选' } });

  const candidates = await collectSheriffCandidates(game);
  if (!candidates.length) return 'ok';

  const campaign = await conductSheriffCampaignSpeeches(game, candidates);
  if (game.badgeSwallowed) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  if (campaign.dayEnded) return 'dayEnded';

  let remaining = candidates.filter((s) => game.player(s).alive && !game.player(s)._withdrawn);
  for (const s of candidates) delete game.player(s)._withdrawn;
  if (!remaining.length) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  if (remaining.length === 1) {
    electSheriff(game, remaining[0]);
    return 'ok';
  }

  const voters = game.alivePlayers().filter((p) => !p.everRanSheriff).map((p) => p.seat);
  let r = await secretVote(game, { task: 'sheriff_vote', voters, candidates: remaining, allowNone: true });
  if (r.allZero) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  if (r.topSeats.length === 1) {
    electSheriff(game, r.topSeats[0]);
    return 'ok';
  }

  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'sheriff_tie', params: { seats: r.topSeats.slice() } },
    text: `警长竞选平票，${r.topSeats.join('、')} 号 PK 后重新投票。`,
  });

  const pkOrder = campaign.campaignOrder.filter((s) => r.topSeats.includes(s)).reverse();
  const pkResult = await conductSheriffPkSpeeches(game, pkOrder);
  if (game.badgeSwallowed) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  if (pkResult.dayEnded) return 'dayEnded';

  const aliveTops = r.topSeats.filter((s) => game.player(s).alive);
  if (!aliveTops.length) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  if (aliveTops.length === 1) {
    electSheriff(game, aliveTops[0]);
    return 'ok';
  }

  const r2 = await secretVote(game, { task: 'sheriff_vote', voters, candidates: aliveTops, allowNone: true });
  if (r2.allZero || r2.topSeats.length !== 1) {
    game.emit('sheriff_none', {});
    return 'ok';
  }
  electSheriff(game, r2.topSeats[0]);
  return 'ok';
}

/**
 * 首夜后的警长竞选调度入口
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否提前进入天黑
 */
async function firstNightElection(game) {
  if (game.day !== 1 || game.winner) return false;
  if (!game.rules.sheriff || game.badgeSwallowed) return false;
  const r = await electionPhase(game);
  return r === 'dayEnded';
}

module.exports = {
  collectSheriffCandidates,
  conductSheriffCampaignSpeeches,
  conductSheriffPkSpeeches,
  electSheriff,
  electionPhase,
  firstNightElection,
};
