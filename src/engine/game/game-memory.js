/**
 * game-memory.js — 对局日切边界 AI 记忆整理与反思调度
 *
 * 负责日切边界时驱动所有存活 AI 玩家生成上一天的反思纪要，
 * 并提供等待屏障，确保在重放或推进对局时记忆处于确定性状态。
 */
'use strict';

const { GamePaused } = require('../../platform/errors/errors');

/**
 * 获取当前对局中可执行日切反思的 AI 智能体列表
 * @param {object} game - Game 实例
 * @returns {Array<object>} 智能体列表
 */
function getReflectionAgents(game) {
  if (game.finished || game.forceEnded) return [];
  return game.alivePlayers()
    .filter((p) => !p.isHuman)
    .map((p) => game._agents.get(p.seat))
    .filter((a) => a && typeof a.scheduleReflection === 'function');
}

/**
 * 在日切边界安排存活 AI 整理上一天的纪要
 * @param {object} game - Game 实例
 * @param {number} completedDay - 已结束的天数
 * @returns {number} 安排的任务数
 */
function scheduleGameReflection(game, completedDay) {
  const agents = getReflectionAgents(game);
  if (!agents.length) {
    game.memory = null;
    return 0;
  }
  const batch = game.memory = {
    day: completedDay,
    total: agents.length,
    done: 0,
    startedAt: Date.now(),
  };
  for (const a of agents) {
    const p = a.scheduleReflection(completedDay);
    if (p && typeof p.then === 'function') {
      p.then(() => markGameMemoryDone(game, batch), () => markGameMemoryDone(game, batch));
    } else {
      markGameMemoryDone(game, batch);
    }
  }
  return agents.length;
}

/**
 * 等待上一天的日切反思全量完成（保证锚点重放确定性）
 * @param {object} game - Game 实例
 * @param {number} completedDay - 已结束的天数
 */
async function waitGameReflection(game, completedDay) {
  scheduleGameReflection(game, completedDay);
  const waits = [];
  for (const a of getReflectionAgents(game)) {
    const p = a && a._reflecting && typeof a._reflecting.get === 'function' ? a._reflecting.get(completedDay) : null;
    if (p && typeof p.then === 'function') {
      waits.push(p.catch(() => {}));
    }
  }
  if (waits.length) {
    await Promise.all(waits);
  }
  if (game.paused) {
    throw new GamePaused(game.paused);
  }
}

/**
 * 标记单份日切反思完成并在全部完成时清空批次
 * @param {object} game - Game 实例
 * @param {object} [batch] - 目标批次
 */
function markGameMemoryDone(game, batch = game.memory) {
  if (!batch || game.memory !== batch) return;
  game.memory.done++;
  if (game.memory.done >= game.memory.total) {
    game.memory = null;
  }
}

module.exports = {
  getReflectionAgents,
  scheduleGameReflection,
  waitGameReflection,
  markGameMemoryDone,
};
