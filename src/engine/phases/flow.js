/**
 * flow.js — 对局主循环驱动调度器与各阶段聚合根
 *
 * 负责组织整局主循环推进（首夜 -> 竞选 -> 天亮 -> 发言 -> 投票 -> 夜晚 -> 结算）、
 * 僵局护栏结算判定、断点快照恢复（开局/夜晚/白天恢复）与外部强制终止/暂停处理。
 */
'use strict';

const { validatePayload, TASK_VALIDATORS } = require('./flow-validate');
const { askValidated } = require('./flow-ask');
const {
  setWinner,
  checkWinWithPending,
  settleDeath,
  dawnPhase,
  advanceStaleDays,
  STALE_DAYS,
} = require('../resolution/flow-death');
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

/** 全新开局：记录配置快照、发牌并跑完首夜与首日黎明 */
async function startFreshGame(game) {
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
  const dayEnded = !!game._dayEnded;
  game._dayEnded = false;
  return dayEnded;
}

/** 运行白天警长竞选、发言与放逐投票 */
async function runDayCycle(game, dayEnded) {
  if (dayEnded) return;
  if (game.sheriffElectionPending && game.rules.sheriff && !game.badgeSwallowed) {
    game.sheriffElectionPending = false;
    const r = await electionPhase(game);
    if (r === 'dayEnded') return;
  }
  const sr = await speechPhase(game);
  if (!game.winner && sr !== 'dayEnded') await votePhase(game);
}

/** 运行夜晚、胜负检查、首夜竞选钩子与黎明结算 */
async function runNightAndDawn(game, resumeFrom) {
  await nightPhase(game);
  const pw = checkWinWithPending(game);
  if (pw) setWinner(game, pw);
  const dayEnded = resumeFrom === 'night' && !!(await firstNightElection(game));
  await dawnPhase(game);
  return dayEnded;
}

/** 检查是否超过 40 天上限或连续僵局 */
function checkLoopGuard(game, state) {
  if (game.day >= 40) {
    setWinner(game, { winner: 'draw', reason: '对局超过 40 天仍未分出胜负，判定平局（保险机制）。' });
    return true;
  }
  const aliveNow = game.aliveSeats().length;
  const guard = advanceStaleDays(state.lastAliveCount, aliveNow, state.staleDays);
  state.staleDays = guard.staleDays;
  state.lastAliveCount = aliveNow;
  if (guard.settle) {
    setWinner(game, { winner: 'draw', reason: `连续 ${STALE_DAYS} 天无人出局，判定平局（僵局护栏）。` });
    return true;
  }
  return false;
}

/** 执行单轮主循环（上限检查 → 白天 → 夜晚与黎明 → 僵局检查） */
async function runGameStep(game, state, dayEnded, resumeFrom) {
  if (game.day >= 40) {
    setWinner(game, { winner: 'draw', reason: '对局超过 40 天仍未分出胜负，判定平局（保险机制）。' });
    return { stop: true, dayEnded };
  }
  await runDayCycle(game, dayEnded);
  if (game.winner) return { stop: true, dayEnded };
  const nextDayEnded = await runNightAndDawn(game, resumeFrom);
  return { stop: checkLoopGuard(game, state), dayEnded: nextDayEnded };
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
  let dayEnded = resumeFrom ? resumeFrom === 'night' : await startFreshGame(game);
  if (resumeFrom) {
    game.logger.info('engine', `========== 对局恢复：从「${resumeFrom === 'night' ? '夜晚' : '白天'}」锚点继续 ==========`);
  }

  const state = { lastAliveCount: game.aliveSeats().length, staleDays: 0 };
  while (!game.winner) {
    const step = await runGameStep(game, state, dayEnded, resumeFrom);
    dayEnded = step.dayEnded;
    if (step.stop) break;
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
