/**
 * flow-night-wolf.js — 狼人夜间频道多轮讨论、指刀投票与袭击加权
 *
 * 负责狼人阵营夜间多轮讨论（支持人类狼插话队列与跳过）、
 * 全员指刀意向收集与广播、以及首领狼（狼王）平票加权计票。
 *
 * 行为约定（本文件决定整局的随机数消耗，改动必须保持等价）：
 * · 讨论与投刀两步顺序固定，先讨论后投刀，不得互换；
 * · 讨论按轮次、轮内按 wolves 列表顺序（座位升序）逐个询问；
 * · 投刀时人类狼的询问先挂起，AI 狼随后询问（parallelLlm 时并发），
 *   收票后一律按座位升序排序，保证并发完成顺序不影响事件与计票；
 * · 随机数只在「计票出现并列需要挑一个刀口」时消耗一次（见 pickWolfKillTarget），
 *   空刀或无人投票不消耗随机数；
 * · 本文件的拆分一律使用**同步**助手：夜晚波次是并发跑的，多一层 await 就会改变
 *   与其它步骤的事件交错顺序，因此询问的 await 必须留在原位置。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { askValidated, fb, randomOf } = require('./flow-ask');

/**
 * 获取拥有夜间行动权的狼人座位列表
 * @param {object} game - 对局实例
 * @returns {Array<number>} 狼人座位列表（按座位升序）
 */
function wolfVis(game) {
  // 逐个取出今夜真正接刀的狼人座位（顺序即座位升序）
  return game.nightWolves().map((p) => p.seat);
}

/**
 * 狼刀计票（每人一票；存活狼王票若已得票则再 +1 加权）
 *
 * 空刀票（target 为 0）不计入任何目标。狼王加权有双重前提：其本人确实投了
 * 有效目标，且该目标已经在票池里——因此狼王空刀不会把自己的票"送"给别人。
 *
 * @param {Array<{seat: number, target: number}>} votes - 各狼选票
 * @param {number|null} kingSeat - 存活狼王座位号，无则传 null
 * @returns {Record<string, number>} 目标座位 -> 票数
 */
function tallyWolfKill(votes, kingSeat) {
  const tally = {};
  for (const v of votes) {
    // 空刀（target 为 0）不计票
    if (v.target) tally[v.target] = (tally[v.target] || 0) + 1;
  }
  if (kingSeat != null) {
    // 找出狼王本人的选票（无票则视为空刀，不加权）
    const kv = votes.find((v) => v.seat === kingSeat);
    // 加权前提：狼王本人投了有效目标，且该目标已有票
    if (kv && kv.target && tally[kv.target]) tally[kv.target] += 1;
  }
  return tally;
}

/**
 * 冲刷人类狼插话队列：把积压的发言按入队顺序广播给狼队
 *
 * 用 splice(0) 一次性取走并清空队列，保证同一条插话只广播一次；
 * 队列为空时什么都不做（不产生事件、不消耗随机数）。讨论的每轮开始前、
 * 每只狼发言后与讨论收尾时各调用一次，因此人类插话总是紧跟在其入队时机之后出现。
 * 必须是同步函数：夜晚波次并发执行，任何额外 await 都会改变事件交错顺序。
 *
 * @param {object} game - 对局实例
 * @param {Array<number>} vis - 狼队可见性范围
 * @returns {void} 无返回值，仅产生 wolf_propose 事件
 */
function flushWolfHuman(game, vis) {
  if (!game.wolfTalk.queue.length) return;
  for (const m of game.wolfTalk.queue.splice(0)) {
    game.emit('wolf_propose', { actor: m.seat, visibleTo: vis, data: { text: m.text, target: 0, human: true } });
  }
}

/**
 * 人类狼发言的事件出口：有内容就广播发言，没有内容就广播"本轮不发话"
 *
 * 这是与 AI 狼刻意不同的语义——人类弃权要让其他狼看见，AI 空回复则静默。
 *
 * @param {object} game - 对局实例
 * @param {object} w - 发言的人类狼玩家
 * @param {Array<number>} vis - 狼队可见性范围
 * @param {object} v - 询问结果（可能为 null 或空文本）
 * @returns {void} 无返回值，仅产生事件
 */
function emitWolfSay(game, w, vis, v) {
  if (v && v.text) {
    game.emit('wolf_propose', { actor: w.seat, visibleTo: vis, data: { text: v.text, target: 0, human: true } });
    return;
  }
  game.emit('system', {
    visibleTo: vis,
    data: { code: 'wolf_skip', params: { seat: w.seat } },
    text: `${w.seat}号（你）本轮选择不发话。`,
  });
}

/**
 * AI 狼发言的事件出口：只有真的说了话才广播
 *
 * 校验失败或超时会被 askValidated 兜底成空文本，此时不产生任何事件
 * （与人类狼的"空发话"不同，不要合并处理）。
 *
 * @param {object} game - 对局实例
 * @param {object} w - 发言的 AI 狼玩家
 * @param {Array<number>} vis - 狼队可见性范围
 * @param {object} v - 询问结果（可能为 null 或空文本）
 * @returns {void} 无返回值，仅产生事件
 */
function emitWolfChat(game, w, vis, v) {
  if (v && v.text) {
    game.emit('wolf_propose', { actor: w.seat, visibleTo: vis, data: { text: v.text, target: v.target || 0 } });
  }
}

/**
 * 狼队夜间频道多轮讨论
 *
 * 轮数取自 rules.wolfChatRounds（缺省 2）。每轮先广播轮次提示，再按 wolves
 * 顺序逐只发言，人类插话队列在每轮开始前、每只狼发言后各冲刷一次。
 * 只有一只狼（或更少）时不讨论，直接返回且不写入 game.wolfTalk。
 * 人类可通过置 game.wolfTalk.endNow 提前结束讨论。
 *
 * 位置参数契约：第 4、5 个参数为 vis（狼队可见性范围）与 allowNone（是否允许空刀），
 * 通过 rest 解构承接，调用方仍按原位置传参。
 *
 * @param {object} game - 对局实例
 * @param {Array<object>} wolves - 拥有夜动权的存活狼人列表
 * @param {Array<number>} prey - 可袭击的目标列表
 * @param {...any} rest - 续接位置参数：[0] vis 狼队可见性范围，[1] allowNone 是否允许空刀
 * @returns {Promise<void>} 讨论结束
 */
async function conductWolfDiscussion(game, wolves, prey, ...rest) {
  const [vis, allowNone] = rest;
  if (wolves.length <= 1) return;
  const baseRounds = game.rules.wolfChatRounds != null ? game.rules.wolfChatRounds : 2;
  game.wolfTalk = { active: true, round: 0, rounds: baseRounds, endNow: false, queue: [] };

  flushWolfHuman(game, vis);
  for (let r = 0; r < game.wolfTalk.rounds && !game.wolfTalk.endNow; r++) {
    game.wolfTalk.round = r + 1;
    game.emit('system', {
      visibleTo: vis,
      data: { code: 'wolf_discussion', params: { round: game.wolfTalk.round, total: game.wolfTalk.rounds } },
      text: `狼队讨论：第 ${game.wolfTalk.round}/${game.wolfTalk.rounds} 轮（按座位顺序发言）`,
    });
    flushWolfHuman(game, vis);
    for (const w of wolves) {
      if (!w.alive) continue;
      if (game.wolfTalk.endNow) break;
      if (w.isHuman) {
        // 询问人类狼发言；失败或超时兜底为"未发话"
        const v = await askValidated(game, w.seat, { task: 'wolf_say' }, fb(() => ({ text: '', skipped: true })));
        emitWolfSay(game, w, vis, v);
      } else {
        const req = { task: 'wolf_chat', candidates: prey, allowNone };
        // 询问 AI 狼发言；失败或超时兜底为空文本，随后不广播任何事件
        const v = await askValidated(game, w.seat, req, fb(() => ({ text: '', target: 0 })));
        emitWolfChat(game, w, vis, v);
      }
      flushWolfHuman(game, vis);
    }
  }
  flushWolfHuman(game, vis);
  game.wolfTalk.active = false;
}

/**
 * 发起人类狼的刀票询问，并把「成功／失败」折叠成永不 reject 的结果对象
 *
 * 之所以要包一层：人类狼的询问必须与 AI 狼的询问并行等待（先把 promise 挂起，
 * 等 AI 票收齐后再取结果），而失败信息要留给调用方判断是否为强制结束。
 * 必须是同步函数：它只负责挂起 promise，不能引入额外的 await 层。
 *
 * @param {object} game - 对局实例
 * @param {number} seat - 人类狼座位号
 * @param {object} killReq - wolf_kill 任务请求
 * @returns {Promise<{ok: boolean, v?: object, err?: Error}>} 折叠后的结果
 */
function askHumanKill(game, seat, killReq) {
  return game.ask(seat, killReq).then(
    // 成功分支：原样带回行动值
    (v) => ({ ok: true, v }),
    // 失败分支：带回错误对象，由调用方判断是否上抛
    (err) => ({ ok: false, err }),
  );
}

/**
 * 判断人类狼询问结果是否为「对局被强制结束」
 * @param {{ok: boolean, err?: Error}} r - askHumanKill 的折叠结果
 * @returns {boolean} 是否属于强制结束（需原样上抛）
 */
function isForceEndedResult(r) {
  return !r.ok && !!(r.err && r.err.code === 'FORCE_ENDED');
}

/**
 * 按座位升序广播每一张刀票
 * @param {object} game - 对局实例
 * @param {Array<{seat: number, target: number}>} votes - 已排序的选票
 * @param {Array<number>} vis - 狼队可见性范围
 * @returns {void} 无返回值，仅产生 wolf_kill_vote 事件
 */
function emitWolfKillVotes(game, votes, vis) {
  for (const v of votes) {
    game.emit('wolf_kill_vote', { actor: v.seat, visibleTo: vis, data: { target: v.target } });
  }
}

/**
 * 从狼刀计票中选出最终刀口
 *
 * 取票数最高者；出现并列时用 randomOf 在并列目标里随机取一。随机数语义：
 * 当且仅当票池非空（存在有效计票）时消耗一次随机数；票池为空
 * （全员空刀或无人投票）直接返回 0 表示空刀，且不消耗随机数。
 *
 * @param {Record<string, number>} tally - 目标座位（字符串键） -> 票数
 * @param {Function} rnd - 随机数发生器（game.rnd）
 * @returns {number} 最终刀口座位号，0 表示空刀
 */
function pickWolfKillTarget(tally, rnd) {
  const entries = Object.entries(tally);
  if (!entries.length) return 0;
  let max = 0;
  let tops = [];
  for (const [t, n] of entries) {
    if (n > max) {
      max = n;
      tops = [Number(t)];
    } else if (n === max) {
      tops.push(Number(t));
    }
  }
  return randomOf(tops, rnd);
}

/**
 * 狼队夜间投刀与计票结算
 *
 * 流程固定为：收票（人类狼先挂起、AI 狼随后，parallelLlm 时 AI 之间并发）→
 * 按座位升序广播 wolf_kill_vote → 计票（存活狼王本人票加权一票）→
 * 选刀口（并列随机）→ 广播 wolf_kill 并写入 game.night.wolfKill。
 * 事件顺序即存档／回放看到的顺序，不得调整。
 * 人类狼询问以 FORCE_ENDED 失败时原样上抛（对局已被强制结束），其它失败按
 * 空刀（target 0）记账，与基线一致。
 *
 * 位置参数契约：第 4、5 个参数为 vis（狼队可见性范围）与 allowNone（是否允许空刀），
 * 通过 rest 解构承接，调用方仍按原位置传参。
 *
 * @param {object} game - 对局实例
 * @param {Array<object>} wolves - 拥有夜动权的存活狼人列表
 * @param {Array<number>} prey - 可袭击的目标列表
 * @param {...any} rest - 续接位置参数：[0] vis 狼队可见性范围，[1] allowNone 是否允许空刀
 * @returns {Promise<void>} 结算完成
 */
async function conductWolfKillVoting(game, wolves, prey, ...rest) {
  const [vis, allowNone] = rest;
  const killReq = { task: 'wolf_kill', candidates: prey, allowNone };
  // 人类狼只可能有一个（真人玩家），找到后单独走挂起询问
  const humanWolf = wolves.find((w) => w.isHuman);
  const humanJob = humanWolf ? askHumanKill(game, humanWolf.seat, killReq) : null;
  // AI 狼投票者：除人类狼以外的全部接刀狼
  const aiWolfVoters = wolves.filter((w) => !w.isHuman);
  const votes = [];

  // AI 狼询问助手：按询问完成顺序把票压入 votes（排序在收票后统一做）
  const askKill = async (w) => {
    // 询问 AI 狼刀口；失败或超时兜底为空刀或首个候选（由 allowNone 决定）
    const v = await askValidated(game, w.seat, killReq, fb(() => ({ target: allowNone ? 0 : prey[0] })));
    votes.push({ seat: w.seat, target: v.target });
  };

  if (game.parallelLlm && aiWolfVoters.length > 1) {
    await Promise.all(aiWolfVoters.map(askKill));
  } else {
    for (const w of aiWolfVoters) await askKill(w);
  }

  if (humanJob) {
    const r = await humanJob;
    if (isForceEndedResult(r)) throw r.err;
    if (!r.ok) r.v = { target: 0 };
    votes.push({ seat: humanWolf.seat, target: r.v.target });
  }

  // 统一按座位升序排序：并发完成顺序不影响后续计票与事件顺序
  votes.sort((a, b) => a.seat - b.seat);
  emitWolfKillVotes(game, votes, vis);

  // 存活狼王才有加权票（狼王已出局则传 null，全员一票）
  const kingPlayer = wolves.find((w) => w.role === 'wolfking');
  const tally = tallyWolfKill(votes, kingPlayer ? kingPlayer.seat : null);
  const final = pickWolfKillTarget(tally, game.rnd);
  game.emit('wolf_kill', { visibleTo: vis, data: { target: final } });
  game.night.wolfKill = final;
}

/**
 * 协调夜间狼人行动总入口（讨论 → 投刀，两步顺序固定）
 *
 * 无狼可动刀、或不存在任何可袭击目标时直接返回：既不广播事件也不消耗随机数。
 * allowEmptyKill 决定是否允许空刀，并一路透传给讨论与投刀两步。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 狼人步骤结束
 */
async function wolfStep(game) {
  const wolves = game.nightWolves();
  if (!wolves.length) return;
  const vis = wolfVis(game);
  const prey = game.alivePlayers()
    // 可袭击目标：阵营类别不是狼的存活玩家（暗恋者按被暗恋者类别判定）
    .filter((p) => ROLES[p.role].category !== 'wolf')
    // 转成座位号列表，顺序保持座位升序
    .map((p) => p.seat);
  if (!prey.length) return;
  const allowNone = game.rules.allowEmptyKill;

  await conductWolfDiscussion(game, wolves, prey, vis, allowNone);
  await conductWolfKillVoting(game, wolves, prey, vis, allowNone);
}

module.exports = {
  wolfVis,
  tallyWolfKill,
  conductWolfDiscussion,
  conductWolfKillVoting,
  wolfStep,
};
