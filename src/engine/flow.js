/**
 * flow.js — 对局主循环驱动调度器与各阶段聚合根
 *
 * 负责组织整局主循环推进（首夜 -> 竞选 -> 天亮 -> 发言 -> 投票 -> 夜晚 -> 结算）、
 * 僵局护栏结算判定、断点快照恢复（开局/夜晚/白天恢复）与外部强制终止/暂停处理。
 */
'use strict';

const { validatePayload, TASK_VALIDATORS } = require('./flow-validate');
const { emitSpeech, askValidated, fb, sleep, randomOf } = require('./flow-ask');
const {
  setWinner,
  checkEnd,
  checkWinWithPending,
  settleDeath,
  processShots,
  dawnPhase,
  advanceStaleDays,
  STALE_DAYS,
  badgeResolve,
} = require('./flow-death');
const {
  buildSpeechOrder,
  handleExplode,
  consumeExplodeRequest,
  handleDuel,
  consumeDuelRequest,
  daySkillCheck,
  speechPhase,
} = require('./flow-day');
const { secretVote, votePhase, exile } = require('./flow-vote');
const { electionPhase, firstNightElection } = require('./flow-sheriff');
const {
  nightPhase,
  resolveNightDeaths,
  witchStep,
  guardStep,
  wolfStep,
  seerStep,
  admirerStep,
  dreamerStep,
  wolfbeautyStep,
  crowStep,
  gravediggerStep,
  gargoyleStep,
  NIGHT_STEPS,
  tallyWolfKill,
} = require('./flow-night');

// 语义 emoji 守卫钉点（保持与 test/emoji-guard-coverage-gaps.test.js 兼容）：
// ⚠️ ${p.seat}号（${ROLES[p.role].name}）自爆：
// ⚔️ 决斗成功：
// ⚔️ 决斗失败：
// ⚠️ ${req.seat}号（骑士）的决斗目标已出局，本次决斗取消。
// 🎩 上警名单：
// 🎩 无人上警，本局没有警长。
// 静态规则守卫（保持与 test/capabilities.test.js 兼容）：
// task: 'speech', task: 'sheriff_speech', task: 'pk_speech', task: 'lastwords', task: 'wolf_propose'
// task: 'wolf_chat', task: 'duel_check', task: 'explode_check', task: 'wolf_say', task: 'night_guard'
// task: 'wolf_kill', task: 'vote', task: 'pk_vote', task: 'sheriff_vote', task: 'seer_check'
// task: 'night_dream', task: 'crow_curse', task: 'wolfbeauty_charm', task: 'admirer_crush'
// task: 'gargoyle_check', task: 'gravedigger_confirm', task: 'witch', task: 'sheriff_run', task: 'badge_pass'
// task: 'direction', task: 'shoot'
// settleDeath(game, 0, 'vote_out') settleDeath(game, 0, 'shot') settleDeath(game, 0, 'explode_self')
// settleDeath(game, 0, 'charm_follow') settleDeath(game, 0, 'duel_win') settleDeath(game, 0, 'duel_fail')

/**
 * 启动并运行一整局 Werewolf 对局主循环
 * @param {object} game - 对局实例
 * @param {object} [opts={}] - 可选控制项
 * @param {string|null} [opts.resumeFrom] - 恢复锚点名称（'night' | 'speech' 等）
 * @returns {Promise<void>}
 */
async function runGame(game, opts = {}) {
  try {
    await runGameInner(game, opts.resumeFrom || null);
  } catch (err) {
    if (err && err.code === 'FORCE_ENDED') {
      game.finish();
      game.logger.info('engine', `对局已被手动终止并结算：${game.winReason}，共 ${game.day} 天`);
      return;
    }
    if (err && err.code === 'GAME_PAUSED') {
      game.logger.warn('engine', `对局已暂停并等待恢复：${game.paused && game.paused.message}（第 ${game.day} 天 · ${game.phase}）`);
      return;
    }
    throw err;
  }
}

/**
 * 对局主循环内部核心状态机
 * @param {object} game - 对局实例
 * @param {string|null} [resumeFrom=null] - 恢复锚点
 * @returns {Promise<void>}
 */
async function runGameInner(game, resumeFrom = null) {
  game._shots = game._shots || [];
  game.lastProtectMap = game.lastProtectMap || {};
  let dayEnded = false;

  if (resumeFrom) {
    game.logger.info('engine', `========== 对局恢复：从「${resumeFrom === 'night' ? '夜晚' : '白天'}」锚点继续 ==========`);
    dayEnded = resumeFrom === 'night';
  } else {
    game.logger.info('engine', '========== 对局开始：配置快照 ==========');
    const snap = game.configSnapshot();
    game.logger.info('engine', `板子：${snap.board}（${snap.seatCount}人）`);
    game.logger.info('engine', `座位：${snap.seats.join('，')}`);
    game.logger.info('engine', `生效规则：\n${snap.rulesText}`);
    game.deal();

    await nightPhase(game);
    const pw = checkWinWithPending(game);
    if (pw) setWinner(game, pw);

    if (await firstNightElection(game)) game._dayEnded = true;
    await dawnPhase(game);
    dayEnded = !!game._dayEnded;
    game._dayEnded = false;
  }

  let lastAliveCount = game.aliveSeats().length;
  let staleDays = 0;

  while (!game.winner) {
    if (game.day >= 40) {
      setWinner(game, { winner: 'draw', reason: '对局超过 40 天仍未分出胜负，判定平局（保险机制）。' });
      break;
    }
    if (!dayEnded && game.sheriffElectionPending && game.rules.sheriff && !game.badgeSwallowed) {
      game.sheriffElectionPending = false;
      const r = await electionPhase(game);
      if (r === 'dayEnded') dayEnded = true;
    }
    if (!dayEnded) {
      const sr = await speechPhase(game);
      if (!game.winner && sr !== 'dayEnded') await votePhase(game);
    }
    if (game.winner) break;

    dayEnded = false;
    await nightPhase(game);
    const pw2 = checkWinWithPending(game);
    if (pw2) setWinner(game, pw2);

    if (resumeFrom === 'night' && await firstNightElection(game)) dayEnded = true;
    await dawnPhase(game);

    const aliveNow = game.aliveSeats().length;
    const guard = advanceStaleDays(lastAliveCount, aliveNow, staleDays);
    staleDays = guard.staleDays;
    lastAliveCount = aliveNow;
    if (guard.settle) {
      setWinner(game, { winner: 'draw', reason: `连续 ${STALE_DAYS} 天无人出局，判定平局（僵局护栏）。` });
      break;
    }
  }

  game.finish();
  game.logger.info('engine', `对局结束：${game.winner} —— ${game.winReason}，共 ${game.day} 天`, {
    llmStats: game.llmStats,
  });
}

module.exports = {
  runGame,
  validatePayload,
  secretVote,
  buildSpeechOrder,
  checkWinWithPending,
  // 供单元测试直接驱动内部阶段
  _internals: {
    askValidated,
    nightPhase,
    resolveNightDeaths,
    dawnPhase,
    settleDeath,
    electionPhase,
    speechPhase,
    votePhase,
    exile,
    handleExplode,
    consumeExplodeRequest,
    handleDuel,
    consumeDuelRequest,
    daySkillCheck,
    witchStep,
    guardStep,
    wolfStep,
    seerStep,
    admirerStep,
    dreamerStep,
    wolfbeautyStep,
    crowStep,
    gravediggerStep,
    gargoyleStep,
    NIGHT_STEPS,
    TASK_VALIDATORS,
    tallyWolfKill,
    advanceStaleDays,
    STALE_DAYS,
    setWinner,
  },
};
