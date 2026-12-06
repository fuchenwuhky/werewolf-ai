/**
 * @file game-anchor.js - 对局存档磁盘读取与锚点运行态恢复重建
 * @description 封装从磁盘载入对局 JSON 文档与基于 anchor 锚点快照重构 Game 内存运行态。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Game } = require('../../../../engine/game/game');
const { canFanOut } = require('../../../../platform/config/config');

/**
 * 读取磁盘上的对局存档文档
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {string} id 对局 UUID
 * @returns {object|null} 存档文档
 */
function loadSaveDocHelper(api, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(api.saveDir, `${id}.json`), 'utf8'));
  } catch (_) {
    return null;
  }
}

/**
 * 从锚点快照重建对局运行态实例（回填 AI 记忆与怀疑度）
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} params 重建参数
 * @returns {object} 新建的对局 Entry
 */
function rebuildFromAnchorHelper(api, { id, anchor, mock, tokens, logger, agentFactory, review = null }) {
  const game = Game.fromJSON(anchor, { agentFactory, logger, parallelLlm: canFanOut(api.config.get()) });
  if (!mock) api.requestLedger.forGame(game);
  for (const [seat, st] of Object.entries(anchor.agentStates || {})) {
    game.restoreAgentState(Number(seat), st);
  }
  game.paused = null;
  game.logger.info(
    'engine',
    `对局 ${id} 从锚点恢复（第 ${game.day} 天 · ${anchor.nextPhase}），记忆回填 ${Object.keys(anchor.agentStates || {}).length} 个 AI`
  );
  const keepReview = review && review.status === 'done' ? review : null;
  return { game, running: true, error: null, mock, tokens, review: keepReview, createdAt: Date.now(), lastAccess: Date.now() };
}

module.exports = {
  loadSaveDocHelper,
  rebuildFromAnchorHelper,
};
