/**
 * flow-sheriff.js — 警长竞选、上警演讲、警下投票与平票 PK 状态机
 *
 * 负责收集全场上警报名、主持竞选发言与退水、警下秘密投票、
 * 平票 PK 逆序竞选发言以及当选授徽。
 *
 * 可复现约定：本文件不抽取随机数；竞选发言顺序、PK 顺序与警下投票口径
 * 只由报名座位顺序与既有票型决定，因此同一 seed 下的竞选结果完全可复现。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb } = require('./flow-ask');
const { handleExplode } = require('./flow-day');
const { secretVote } = require('./flow-vote');

/**
 * 收集全场上警报名候选人
 *
 * 时序约定（防信息泄露）：先问完全部存活玩家再统一公布，任何人报名时都看不到
 * 前面谁已上警（"同时举手"）；公布顺序固定按座位号升序，与并行/串行通道无关。
 * 副作用：报名者被标记 everRanSheriff（该标记决定其是否失去警下投票权，不可省略）。
 * 失败处理：单次报名询问由 askValidated 兜底为"不上警"。
 * @param {object} game - 对局实例
 * @returns {Promise<Array<number>>} 最终上警候选人座位号列表（按座位升序）
 */
async function collectSheriffCandidates(game) {
  const alive = game.alivePlayers();
  const runResults = [];
  // 单人报名询问：只采集"是否上警"，此处不广播任何事件，保证报名期间互不可见
  const askRun = async (p) => {
    // 兜底：模型异常或超时视为不上警
    const v = await askValidated(game, p.seat, { task: 'sheriff_run' }, fb(() => ({ run: false })));
    runResults.push({ seat: p.seat, run: !!v.run });
  };
  if (game.parallelLlm && alive.length > 1) {
    // 并行通道：所有座位同时报名，收齐后才进入公布阶段
    await Promise.all(alive.map(askRun));
  } else {
    for (const p of alive) await askRun(p);
  }
  // 公布顺序固定按座位号升序：与报名先后无关，避免泄漏"谁先举手"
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
 *
 * 顺序口径：严格按传入的 candidates 顺序发言；发言前检查存活，出局者直接跳过且不占发言位。
 * 退水口径：退水者仍进入 campaignOrder（PK 顺序以竞选顺序为准），只是被标记 `_withdrawn`，
 * 该标记由调用方在筛选有效候选人时清除。
 * 中断口径：自爆由 handleExplode 结算；警徽被吞则立刻返回（竞选终止），
 * 否则自爆导致天黑时返回 dayEnded，未导致天黑则继续后面的候选人。
 * @param {object} game - 对局实例
 * @param {Array<number>} candidates - 候选座位列表
 * @returns {Promise<{campaignOrder: Array<number>, exploded: boolean, dayEnded: boolean}>}
 */
async function conductSheriffCampaignSpeeches(game, candidates) {
  const campaignOrder = [];
  // 竞选发言兜底：模型异常时给一段中性发言且不自动退水
  const campaignFallback = fb(() => ({ text: '大家好。', withdraw: false }));
  for (const s of candidates) {
    const p = game.player(s);
    if (!p.alive) continue;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    // 自爆带人候选：除自己以外的全部存活座位
    const targets = game.aliveSeats().filter((x) => x !== s);
    const v = await askValidated(game, s, {
      task: 'sheriff_speech',
      speechRound: 'campaign',
      speechOrder: candidates,
      canExplode,
      canWithdraw: true,
      candidates: targets,
    }, campaignFallback);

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
 *
 * 顺序口径：严格按传入的 pkOrder（由调用方构造为竞选顺序的逆序）发言，出局者跳过。
 * 中断口径：自爆结算后，警徽被吞或天黑都立刻返回并标记 exploded；
 * 未导致天黑则继续后面的 PK 候选人。本阶段不接受退水（canWithdraw 恒为假）。
 * @param {object} game - 对局实例
 * @param {Array<number>} pkOrder - PK 发言顺序
 * @returns {Promise<{exploded: boolean, dayEnded: boolean}>}
 */
async function conductSheriffPkSpeeches(game, pkOrder) {
  // PK 发言兜底：模型异常时给一段中性发言
  const pkFallback = fb(() => ({ text: '再给大家讲讲我的逻辑。' }));
  for (const s of pkOrder) {
    const p = game.player(s);
    if (!p.alive) continue;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    // 自爆带人候选：除自己以外的全部存活座位
    const targets = game.aliveSeats().filter((x) => x !== s);
    const v = await askValidated(game, s, {
      task: 'sheriff_speech',
      speechRound: 'sheriff_pk',
      speechOrder: pkOrder,
      canExplode,
      canWithdraw: false,
      candidates: targets,
    }, pkFallback);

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
 *
 * 口径：只负责置 isSheriff 与广播 sheriff_elected，不校验座位是否合法
 * （合法性由调用方在候选人/票型筛选阶段保证）。
 * @param {object} game - 对局实例
 * @param {number} seat - 当选座位号
 * @returns {void}
 */
function electSheriff(game, seat) {
  game.player(seat).isSheriff = true;
  game.emit('sheriff_elected', { actor: seat, data: { seat } });
}

/**
 * 无人当选警长的统一出口
 *
 * 所有"竞选没有结果"的分支（无人上警、全员退水、全员弃票、反复平票、警徽被吞）
 * 都广播同一条 sheriff_none 并结束竞选，保证前端与存档只认这一种"无警长"信号。
 * @param {object} game - 对局实例
 * @returns {'ok'} 固定返回 'ok'，供调用方直接结束竞选阶段
 */
function noSheriff(game) {
  game.emit('sheriff_none', {});
  return 'ok';
}

/**
 * 从竞选发言结果里筛出仍然有效的候选人，并清掉临时的退水标记
 *
 * 口径：只保留存活且未退水的报名者，顺序保持报名顺序（PK 顺序依赖该顺序的逆序）。
 * `_withdrawn` 是竞选期临时字段，无论是否入选都在此处清除，避免泄漏到后续阶段。
 * @param {object} game - 对局实例
 * @param {Array<number>} candidates - 报名座位列表
 * @returns {Array<number>} 仍然有效的候选人（保持报名顺序）
 */
function effectiveCandidates(game, candidates) {
  // 有效候选人：竞选期间存活且没有退水
  const remaining = candidates.filter((s) => game.player(s).alive && !game.player(s)._withdrawn);
  // 清理临时退水标记：无论结果如何都不能把它留到后续阶段
  for (const s of candidates) delete game.player(s)._withdrawn;
  return remaining;
}

/**
 * 结算 PK 后的重投：先剔除 PK 期间出局的平票者，再按存活平票者重投
 *
 * 候选口径：重投候选收窄为**PK 后仍存活**的平票座位；只剩一名存活平票者时直接当选
 * （不再投票），无人存活或重投再次平票/全员弃票一律判"无人当选"，不进行第三轮。
 * @param {object} game - 对局实例
 * @param {object} ctx - 上下文
 * @param {Array<number>} ctx.topSeats - 首轮平票座位
 * @param {Array<number>} ctx.voters - 警下投票人座位
 * @returns {Promise<'ok'>} 固定返回 'ok'（PK 已结束，不再有天黑分支）
 */
async function settlePkOutcome(game, { topSeats, voters }) {
  // 重投候选：PK 后仍然存活的平票座位
  const aliveTops = topSeats.filter((s) => game.player(s).alive);
  if (!aliveTops.length) return noSheriff(game);
  if (aliveTops.length === 1) {
    electSheriff(game, aliveTops[0]);
    return 'ok';
  }
  const r2 = await secretVote(game, { task: 'sheriff_vote', voters, candidates: aliveTops, allowNone: true });
  if (r2.allZero || r2.topSeats.length !== 1) return noSheriff(game);
  electSheriff(game, r2.topSeats[0]);
  return 'ok';
}

/**
 * 主持警下投票并按票型决定当选、进入 PK 或无人当选
 *
 * 票权口径：只有**没上过警**的存活玩家能投票（上过警者无论是否退水都失去警下投票权，
 * 该名单在进入本函数前一次性确定，PK 重投沿用同一名单）。
 * 平票口径：唯一最高票直接当选；平票则广播 sheriff_tie 并按竞选顺序的逆序 PK 后重投。
 * 中断口径：警徽被吞或 PK 导致天黑时不产生警长，直接结束竞选。
 * @param {object} game - 对局实例
 * @param {object} ctx - 上下文
 * @param {object} ctx.campaign - 竞选发言结果（提供 campaignOrder）
 * @param {Array<number>} ctx.remaining - 有效候选人
 * @param {Array<number>} ctx.voters - 警下投票人座位
 * @returns {Promise<'ok'|'dayEnded'>}
 */
async function resolveElectionVote(game, { campaign, remaining, voters }) {
  const r = await secretVote(game, { task: 'sheriff_vote', voters, candidates: remaining, allowNone: true });
  if (r.allZero) return noSheriff(game);
  if (r.topSeats.length === 1) {
    electSheriff(game, r.topSeats[0]);
    return 'ok';
  }

  game.emit('system', {
    visibleTo: 'all',
    data: { code: 'sheriff_tie', params: { seats: r.topSeats.slice() } },
    text: `警长竞选平票，${r.topSeats.join('、')} 号 PK 后重新投票。`,
  });

  // PK 顺序：竞选发言顺序中进入平票者的逆序；缺席者不补（竞选顺序天然覆盖全部候选人）
  const pkOrder = campaign.campaignOrder.filter((s) => r.topSeats.includes(s)).reverse();
  const pkResult = await conductSheriffPkSpeeches(game, pkOrder);
  if (game.badgeSwallowed) return noSheriff(game);
  if (pkResult.dayEnded) return 'dayEnded';
  return settlePkOutcome(game, { topSeats: r.topSeats, voters });
}

/**
 * 警长竞选主流程
 *
 * 阶段口径：进入时先广播 phase=sheriff（警徽已被吞则连阶段事件都不发，直接返回）。
 * 早退分支（按顺序）：警徽已吞 → 无人上警 → 竞选发言后警徽被吞 → 竞选发言导致天黑 →
 * 有效候选人为空 → 只剩一名有效候选人（直接当选）。其余情况交给警下投票结算。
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
  if (game.badgeSwallowed) return noSheriff(game);
  if (campaign.dayEnded) return 'dayEnded';

  const remaining = effectiveCandidates(game, candidates);
  if (!remaining.length) return noSheriff(game);
  if (remaining.length === 1) {
    electSheriff(game, remaining[0]);
    return 'ok';
  }

  // 警下投票人：没上过警的存活玩家（上过警者已失去警下投票权，退水也不恢复）
  const voters = game.alivePlayers().filter((p) => !p.everRanSheriff).map((p) => p.seat);
  return resolveElectionVote(game, { campaign, remaining, voters });
}

/**
 * 首夜后的警长竞选调度入口
 *
 * 前置条件：只有第 1 天、规则启用警长、且警徽未被吞时才真正竞选；
 * 其余情况静默返回 false（不广播任何事件）。
 * @param {object} game - 对局实例
 * @returns {Promise<boolean>} 是否提前进入天黑（竞选导致天黑时为 true）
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
