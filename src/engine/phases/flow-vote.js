/**
 * flow-vote.js — 投票、平票 PK、弃票统计与放逐结算
 *
 * 负责收集全场合法玩家选票（支持人机并行、秘密投票）、
 * 统计乌鸦诅咒加权与警长 1.5 票权重、平票 PK 轮次以及白痴翻牌豁免与放逐出局。
 *
 * 可复现约定：本文件只在平票 PK 发言阶段消费人类提交的请求，自身不抽取随机数，
 * 因此同一 seed 下的投票与平票处理结果只由选票内容决定。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { emitSpeech, askValidated, fb } = require('./flow-ask');
const { settleDeath, processShots, checkEnd } = require('../resolution/flow-death');
const { consumeExplodeRequest, consumeDuelRequest, handleExplode } = require('./flow-day');

/**
 * 计算当前放逐/PK投票中乌鸦诅咒的加权票数
 *
 * 口径：只对 vote / pk_vote 两类任务生效，警长竞选投票（sheriff_vote）不吃乌鸦加成；
 * 同一目标被诅咒多次时加成叠加；诅咒目标不在本次候选范围内则忽略（不产生悬空加成）。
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
 *
 * 通道口径：人类座位先发起询问（挂起等待）再收集 AI 选票，最后统一回收人类结果；
 * 因此人类思考不阻塞 AI 取票，且人类选票在票型中的位置由 eligible 顺序决定，与到达时间无关。
 * 进度事件：先广播一条 done=0，之后每登记一名 AI 投票者广播一条递增进度（人类不占进度条）。
 * 失败处理：AI 取票失败由 askValidated 按弃票兜底；人类询问被拒时，若错误码是
 * FORCE_ENDED（对局被终止）则原样抛出，其余错误按弃票（target 0）登记，保证计票不中断。
 * @param {object} game - 对局实例
 * @param {object} req - 任务请求
 * @param {Array<object>} eligible - 合法投票玩家列表
 * @returns {Promise<Map<number, object>>} 座位 -> 投票结果载荷
 */
async function gatherBallots(game, req, eligible) {
  // 人类至多一名：先找出人类座位，与 AI 取票并行进行，最后统一回收
  const human = eligible.find((p) => p.isHuman);
  const humanJob = human
    ? game.ask(human.seat, req).then(
      // 人类正常提交：原样登记其选票
      (v) => ({ ok: true, v }),
      // 人类询问被拒：先记下错误，留到回收阶段决定是抛出还是按弃票兜底
      (err) => ({ ok: false, err }),
    )
    : null;
  const bySeat = new Map();
  // AI 投票者：人类不在其中（人类走上面那条独立通道）
  const aiVoters = eligible.filter((p) => !p.isHuman);
  if (aiVoters.length) game.emit('vote_progress', { data: { done: 0, total: aiVoters.length } });
  // 取票兜底：模型异常或超时按弃票（target 0）处理，不阻断全场计票
  const noBallot = fb(() => ({ target: 0 }));

  if (game.parallelLlm && aiVoters.length > 1) {
    let done = 0;
    // 并行取票：每个 AI 完成即登记座位并广播进度（完成顺序本身不确定，进度只保证计数单调递增）
    const jobs = aiVoters.map(async (p) => {
      const v = await askValidated(game, p.seat, req, noBallot);
      bySeat.set(p.seat, v);
      done++;
      game.emit('vote_progress', { data: { done, total: aiVoters.length } });
    });
    await Promise.all(jobs);
  } else {
    for (const p of aiVoters) {
      const v = await askValidated(game, p.seat, req, noBallot);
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
 * 生成选票记录并逐张广播 vote_cast
 *
 * 可见性约定：vote_cast 只对投票者自己可见（秘密投票），因此广播顺序不影响信息隔离。
 * 权重口径：警长票按 rules.sheriffVoteWeight（默认 1.5）计权，其余玩家每票权重 1；
 * 未取到票的座位按弃票（target 0）登记，仍然广播一条 vote_cast。
 * @param {object} game - 对局实例
 * @param {Array<object>} eligible - 合法投票玩家列表
 * @param {Map<number, object>} bySeat - 座位 -> 选票
 * @returns {Array<object>} 选票记录（seat/target/weight）
 */
function buildVoteRecords(game, eligible, bySeat) {
  const votes = [];
  for (const p of eligible) {
    const v = bySeat.get(p.seat) || { target: 0 };
    const weight = p.isSheriff ? game.rules.sheriffVoteWeight : 1;
    votes.push({ seat: p.seat, target: v.target, weight });
    game.emit('vote_cast', { actor: p.seat, visibleTo: [p.seat], data: { target: v.target } });
  }
  return votes;
}

/**
 * 按目标座位累计加权票数，并叠加乌鸦诅咒的加权票
 *
 * 口径：目标座位以字符串为键（与 JSON 化后的 tally 一致）；弃票（target 0）也占一个键，
 * 但不参与最高票判定；诅咒加成直接加到对应目标上，因此"全员弃票 + 有诅咒"会得到一个
 * 非 0 的最高票（这是既定项目约定，不做特殊处理）。
 * @param {Array<object>} votes - 选票记录
 * @param {Record<number, number>} curseBonus - 诅咒加权
 * @returns {Record<string, number>} 目标座位 -> 加权票数
 */
function sumTally(votes, curseBonus) {
  const tally = {};
  for (const v of votes) {
    const key = String(v.target);
    tally[key] = (tally[key] || 0) + v.weight;
  }
  for (const [t, b] of Object.entries(curseBonus)) {
    tally[t] = (tally[t] || 0) + b;
  }
  return tally;
}

/**
 * 从票型里取出最高票数与并列最高票座位
 *
 * 判定口径：跳过 target 0（弃票）；票数严格大于当前最高才替换并重置并列集合，
 * 等于当前最高则并入并列集合。因此返回的 topSeats 顺序 = tally 键的遍历顺序
 * （并列时的先后与座位号大小无关），该顺序会影响 PK 发言名单的构造。
 * @param {Record<string, number>} tally - 目标座位 -> 加权票数
 * @returns {{max: number, topSeats: Array<number>}} 最高票数与并列最高票座位
 */
function topSeatsOf(tally) {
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
  return { max, topSeats };
}

/**
 * 统计选票并结算出最高票与平票状态
 *
 * 事件顺序（对外契约）：先按 eligible 顺序逐张广播 vote_cast，再广播一条 vote_reveal。
 * vote_reveal 的 data 形状随诅咒是否存在而变（有诅咒时额外带 curseBonus 键），
 * 该形状影响前端展示与存档，不可合并或调整。
 * @param {object} game - 对局实例
 * @param {Array<object>} eligible - 合法投票玩家列表
 * @param {Map<number, object>} bySeat - 座位 -> 选票
 * @param {Record<number, number>} curseBonus - 诅咒加权
 * @returns {{votes: Array<object>, tally: Record<string, number>, topSeats: Array<number>, allZero: boolean}}
 */
function tallyBallots(game, eligible, bySeat, curseBonus) {
  const votes = buildVoteRecords(game, eligible, bySeat);
  const tally = sumTally(votes, curseBonus);
  game.emit('vote_reveal', { data: Object.keys(curseBonus).length ? { votes, tally, curseBonus } : { votes, tally } });
  const { max, topSeats } = topSeatsOf(tally);
  return { votes, tally, topSeats, allZero: max === 0 };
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
  // 实际投票人：出局者与已被剥夺投票权者（白痴翻牌等）一律不产生选票
  const eligible = voters.map((s) => game.player(s)).filter((p) => p.alive && !p.lostVote);
  const bySeat = await gatherBallots(game, req, eligible);
  return tallyBallots(game, eligible, bySeat, curseBonus);
}

/**
 * 构造平票 PK 的发言顺序
 *
 * 口径：先取本轮白天发言顺序中进入平票者的**逆序**（白天越靠后发言者越先 PK）；
 * 未出现在白天顺序里的平票者（例如当日中途复活的座位）按平票座位的原顺序补到队尾，
 * 保证每个平票者都轮到。本函数不抽取随机数，顺序只由既有发言顺序决定。
 * @param {object} game - 对局实例
 * @param {Array<number>} topSeats - 平票座位列表
 * @returns {Array<number>} PK 发言顺序
 */
function buildPkOrder(game, topSeats) {
  // 白天顺序里出现过的平票者：逆序（越靠后发言者越先 PK）
  const pkOrder = (game.lastSpeechOrder || []).filter((s) => topSeats.includes(s)).reverse();
  // 白天顺序里缺席的平票者：按平票座位原顺序补到队尾，避免有人轮不到
  const missing = topSeats.filter((s) => !pkOrder.includes(s));
  pkOrder.push(...missing);
  return pkOrder;
}

/**
 * 依次运行平票 PK 发言，并在每次发言前后消费人类提交的自爆/决斗请求
 *
 * 中断口径：自爆由 handleExplode 结算并立即天黑；自爆请求或决斗请求生效时
 * 一律立刻停止 PK 并让调用方作废本轮放逐（不再进行二次投票）。
 * 失败处理：PK 发言由 askValidated 兜底为固定台词，不中断流程。
 * @param {object} game - 对局实例
 * @param {Array<number>} pkOrder - PK 发言顺序
 * @returns {Promise<boolean>} 是否提前中断（true 表示调用方应立即结束本阶段）
 */
async function runPkSpeeches(game, pkOrder) {
  // 兜底台词：模型异常时用固定发言，避免 PK 阶段出现空场
  const pkFallback = fb(() => ({ text: '我再说明一下，我不是狼。' }));
  for (const s of pkOrder) {
    const p = game.player(s);
    if (!p.alive) continue;
    if (await consumeExplodeRequest(game)) return true;
    const canExplode = game.rules.allowSelfExplode && !!ROLES[p.role].selfExplode;
    // 自爆带人候选：除自己以外的全部存活座位（每次询问前重新取，反映最新出局情况）
    const targets = game.aliveSeats().filter((x) => x !== s);
    const v = await askValidated(game, s, {
      task: 'pk_speech',
      speechOrder: pkOrder,
      speechRound: 'exile_pk',
      canExplode,
      candidates: targets,
    }, pkFallback);

    if (v.explode) {
      await handleExplode(game, s, v, { inElection: false });
      return true;
    }
    emitSpeech(game, s, v, 'pk');
    if (await consumeExplodeRequest(game)) return true;
    if (await consumeDuelRequest(game)) return true;
  }
  return false;
}

/**
 * 结算首轮放逐投票：全员弃票或唯一最高票直接出结果，平票则进入 PK 发言与二次投票
 *
 * 平票处理口径：先广播 exile_tie 并进入 pk 阶段，PK 发言被打断则本轮不放逐任何人；
 * 二次投票只允许非平票者投、候选收窄为平票座位，再次平票或全员弃票都判"无人被放逐"
 * （不做第三轮），成功分出唯一最高票才执行放逐。
 * @param {object} game - 对局实例
 * @param {object} r - 首轮计票结果
 * @param {Array<number>} voters - 首轮有投票资格的座位列表
 * @returns {Promise<void>}
 */
async function settleVote(game, r, voters) {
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

  // PK 发言被打断（自爆或决斗生效）时整轮放逐作废，不进行二次投票
  if (await runPkSpeeches(game, buildPkOrder(game, r.topSeats))) return;

  // 二次投票：平票者失去投票权，候选范围收窄为平票座位
  const voters2 = voters.filter((s) => !r.topSeats.includes(s));
  const r2 = await secretVote(game, { task: 'pk_vote', voters: voters2, candidates: r.topSeats, allowNone: true });
  if (r2.allZero || r2.topSeats.length !== 1) {
    game.emit('system', { visibleTo: 'all', data: { code: 'runoff_tie' }, text: 'PK 后仍未分出胜负，今天无人被放逐。' });
    return;
  }
  await exile(game, r2.topSeats[0]);
}

/**
 * 放逐投票阶段（投票、平票 PK 发言与二次投票）
 *
 * 阶段口径：进入时先广播 phase=vote；投票前后各消费一次人类提交的自爆/决斗请求，
 * 任一请求生效即立刻结束本阶段（此时当天不再放逐任何人，由调用方决定是否天黑）。
 * @param {object} game - 对局实例
 * @returns {Promise<void>}
 */
async function votePhase(game) {
  game.phase = 'vote';
  game.emit('phase', { data: { code: 'vote', title: '放逐投票' } });
  if (await consumeExplodeRequest(game)) return;
  if (await consumeDuelRequest(game)) return;

  // 投票资格与候选：被剥夺投票权者不产生选票；候选为全部存活座位（含弃票选项）
  const voters = game.alivePlayers().filter((p) => !p.lostVote).map((p) => p.seat);
  const candidates = game.aliveSeats();
  const r = await secretVote(game, { task: 'vote', voters, candidates, allowNone: true });
  if (await consumeExplodeRequest(game)) return;
  if (await consumeDuelRequest(game)) return;
  await settleVote(game, r, voters);
}

/**
 * 执行放逐某玩家出局（白痴翻牌免死保留发言权但剥夺投票权）
 *
 * 豁免口径：白痴仅在**尚未翻牌**（lostVote 为假）时免死一次，翻牌后永久失去投票权，
 * 但仍可发言与继续被投票；第二次被放逐按普通出局结算。
 * 结算口径：普通放逐先记录 lastExiled（供复盘/守墓人验尸），再走 settleDeath → 开枪 → 判胜负。
 * @param {object} game - 对局实例
 * @param {number} seat - 被放逐座位号
 * @returns {Promise<void>}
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
