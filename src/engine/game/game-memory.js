/**
 * game-memory.js — 对局日切边界 AI 记忆整理与反思调度
 *
 * 负责日切边界时驱动所有存活 AI 玩家生成上一天的反思纪要，
 * 并提供等待屏障，确保在重放或推进对局时记忆处于确定性状态。
 *
 * 语义要点（改动前请先读这里）：
 *   · **确定性**：重放到同一天时必须得到同一批反思，所以"等谁、等几天"必须可复现；
 *   · **批次身份**：`game.memory` 是当前批次对象，回调里用**对象身份**判断"还是不是这一批"——
 *     否则跨天/跨批次的迟到回调会污染新批次的计数；
 *   · **失败不阻断**：单份反思失败也要计入完成数（否则屏障永远等不到），
 *     但**暂停**要如实抛出，不能被吞掉。
 */
'use strict';

const { GamePaused } = require('../../platform/errors/errors');

/**
 * 获取当前对局中可执行日切反思的 AI 智能体列表
 *
 * 已结束或已强制结束的对局不再安排反思（没有"上一天"可整理）；
 * 只取存活且非人类的座位，并要求对应智能体确实实现了 `scheduleReflection`。
 *
 * @param {object} game - Game 实例
 * @returns {Array<object>} 智能体列表
 */
function getReflectionAgents(game) {
  if (game.finished || game.forceEnded) return [];
  return game.alivePlayers()
    // 人类玩家不需要生成反思
    .filter((p) => !p.isHuman)
    // 按座位取回该玩家的智能体实例
    .map((p) => game._agents.get(p.seat))
    // 未注册或未实现反思能力的智能体跳过（不报错，保持调度健壮）
    .filter((a) => a && typeof a.scheduleReflection === 'function');
}

/**
 * 在日切边界安排存活 AI 整理上一天的纪要
 *
 * 无可用智能体时把 `game.memory` 置空（表示"这一天没有待整理的记忆"）并返回 0。
 * 每个智能体的返回若是 thenable，则成功与失败**都**计入完成数——单份失败不能让屏障卡死。
 *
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
      // 成功与失败都记为完成：反思失败不应让整局卡在屏障上
      p.then(() => markGameMemoryDone(game, batch), () => markGameMemoryDone(game, batch));
    } else {
      // 同步完成（规则模式或已缓存）
      markGameMemoryDone(game, batch);
    }
  }
  return agents.length;
}

/**
 * 等待上一天的日切反思全量完成（保证锚点重放确定性）
 *
 * 先安排、再收集每个智能体当天的进行中 Promise 并全部等待。
 * 单个等待的失败被吞掉（反思失败不影响对局推进），但**对局被暂停要如实抛出**。
 *
 * @param {object} game - Game 实例
 * @param {number} completedDay - 已结束的天数
 * @returns {Promise<void>} 全部完成或对局暂停
 * @throws {GamePaused} 等待期间对局被暂停
 */
async function waitGameReflection(game, completedDay) {
  scheduleGameReflection(game, completedDay);
  const waits = [];
  for (const a of getReflectionAgents(game)) {
    const p = a && a._reflecting && typeof a._reflecting.get === 'function' ? a._reflecting.get(completedDay) : null;
    if (p && typeof p.then === 'function') {
      // 吞掉单份失败：屏障只关心"是否都结束了"
      waits.push(p.catch(() => {}));
    }
  }
  if (waits.length) {
    await Promise.all(waits);
  }
  // 暂停必须在屏障之后如实上报，否则调用方会以为对局仍在正常推进
  if (game.paused) {
    throw new GamePaused(game.paused);
  }
}

/**
 * 标记单份日切反思完成并在全部完成时清空批次
 *
 * 用**对象身份**判断是否仍是当前批次：迟到的回调（属于上一批）直接忽略，
 * 否则会把新批次的 done 计数加错，导致屏障提前放行或永远等不到。
 * 计数达标后把 `game.memory` 置空，表示这一天整理完毕。
 *
 * @param {object} game - Game 实例
 * @param {object} [batch] - 目标批次（缺省取当前批次）
 * @returns {void}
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
