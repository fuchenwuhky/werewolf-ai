/**
 * flow-night-wolf.js — 狼人夜间频道多轮讨论、指刀投票与袭击加权
 *
 * 负责狼人阵营夜间多轮讨论（支持人类狼插话队列与跳过）、
 * 全员指刀意向收集与广播、以及首领狼（狼王）平票加权计票。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { askValidated, fb, randomOf } = require('./flow-ask');

/**
 * 获取拥有夜间行动权的狼人座位列表
 * @param {object} game - 对局实例
 * @returns {Array<number>} 狼人座位列表
 */
function wolfVis(game) {
  return game.nightWolves().map((p) => p.seat);
}

/**
 * 狼刀计票（每人一票；存活狼王票若已得票则再 +1 加权）
 * @param {Array<{seat: number, target: number}>} votes - 各狼选票
 * @param {number|null} kingSeat - 存活狼王座位号，无则传 null
 * @returns {Record<string, number>} 目标座位 -> 票数
 */
function tallyWolfKill(votes, kingSeat) {
  const tally = {};
  for (const v of votes) {
    if (v.target) tally[v.target] = (tally[v.target] || 0) + 1;
  }
  if (kingSeat != null) {
    const kv = votes.find((v) => v.seat === kingSeat);
    if (kv && kv.target && tally[kv.target]) tally[kv.target] += 1;
  }
  return tally;
}

/**
 * 狼队夜间频道多轮讨论
 * @param {object} game - 对局实例
 * @param {Array<object>} wolves - 拥有夜动权的存活狼人列表
 * @param {Array<number>} prey - 可袭击的目标列表
 * @param {Array<number>} vis - 狼队可见性范围
 * @param {boolean} allowNone - 是否允许空刀
 */
async function conductWolfDiscussion(game, wolves, prey, vis, allowNone) {
  if (wolves.length <= 1) return;
  const baseRounds = game.rules.wolfChatRounds != null ? game.rules.wolfChatRounds : 2;
  game.wolfTalk = { active: true, round: 0, rounds: baseRounds, endNow: false, queue: [] };

  const flushHuman = () => {
    if (!game.wolfTalk.queue.length) return;
    for (const m of game.wolfTalk.queue.splice(0)) {
      game.emit('wolf_propose', { actor: m.seat, visibleTo: vis, data: { text: m.text, target: 0, human: true } });
    }
  };

  flushHuman();
  for (let r = 0; r < game.wolfTalk.rounds && !game.wolfTalk.endNow; r++) {
    game.wolfTalk.round = r + 1;
    game.emit('system', {
      visibleTo: vis,
      data: { code: 'wolf_discussion', params: { round: game.wolfTalk.round, total: game.wolfTalk.rounds } },
      text: `狼队讨论：第 ${game.wolfTalk.round}/${game.wolfTalk.rounds} 轮（按座位顺序发言）`,
    });
    flushHuman();
    for (const w of wolves) {
      if (!w.alive) continue;
      if (game.wolfTalk.endNow) break;
      if (w.isHuman) {
        const v = await askValidated(game, w.seat, { task: 'wolf_say' }, fb(() => ({ text: '', skipped: true })));
        if (v && v.text) {
          game.emit('wolf_propose', { actor: w.seat, visibleTo: vis, data: { text: v.text, target: 0, human: true } });
        } else {
          game.emit('system', {
            visibleTo: vis,
            data: { code: 'wolf_skip', params: { seat: w.seat } },
            text: `${w.seat}号（你）本轮选择不发话。`,
          });
        }
      } else {
        const req = { task: 'wolf_chat', candidates: prey, allowNone };
        const v = await askValidated(game, w.seat, req, fb(() => ({ text: '', target: 0 })));
        if (v && v.text) {
          game.emit('wolf_propose', { actor: w.seat, visibleTo: vis, data: { text: v.text, target: v.target || 0 } });
        }
      }
      flushHuman();
    }
  }
  flushHuman();
  game.wolfTalk.active = false;
}

/**
 * 狼队夜间投刀与计票结算
 * @param {object} game - 对局实例
 * @param {Array<object>} wolves - 拥有夜动权的存活狼人列表
 * @param {Array<number>} prey - 可袭击的目标列表
 * @param {Array<number>} vis - 狼队可见性范围
 * @param {boolean} allowNone - 是否允许空刀
 */
async function conductWolfKillVoting(game, wolves, prey, vis, allowNone) {
  const killReq = { task: 'wolf_kill', candidates: prey, allowNone };
  const humanWolf = wolves.find((w) => w.isHuman);
  const humanJob = humanWolf
    ? game.ask(humanWolf.seat, killReq).then(
        (v) => ({ ok: true, v }),
        (err) => ({ ok: false, err }),
      )
    : null;
  const votes = [];
  const aiWolfVoters = wolves.filter((w) => !w.isHuman);

  const askKill = async (w) => {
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
    if (!r.ok) {
      if (r.err && r.err.code === 'FORCE_ENDED') throw r.err;
      r.v = { target: 0 };
    }
    votes.push({ seat: humanWolf.seat, target: r.v.target });
  }

  votes.sort((a, b) => a.seat - b.seat);
  for (const v of votes) {
    game.emit('wolf_kill_vote', { actor: v.seat, visibleTo: vis, data: { target: v.target } });
  }

  const kingPlayer = wolves.find((w) => w.role === 'wolfking');
  const tally = tallyWolfKill(votes, kingPlayer ? kingPlayer.seat : null);
  let final = 0;
  const entries = Object.entries(tally);
  if (entries.length) {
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
    final = randomOf(tops, game.rnd);
  }
  game.emit('wolf_kill', { visibleTo: vis, data: { target: final } });
  game.night.wolfKill = final;
}

/**
 * 协调夜间狼人行动总入口
 * @param {object} game - 对局实例
 */
async function wolfStep(game) {
  const wolves = game.nightWolves();
  if (!wolves.length) return;
  const vis = wolfVis(game);
  const prey = game.alivePlayers().filter((p) => ROLES[p.role].category !== 'wolf').map((p) => p.seat);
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
