/**
 * @file game-resume-routes.js - 对局暂停恢复与重启断点恢复
 * @description 处理 POST /api/games/:id/resume，支持内存暂停恢复与从磁盘锚点恢复状态机驱动。
 */
'use strict';

const { Game } = require('../../../../engine/game/game');
const { makeGameLogger } = require('../../../../platform/observability/log');
const { makeAgentFactory } = require('../../../../ai/agent/agent');
const { makeMockAgentFactory } = require('../../../../../scripts/mock-agent');
const { tokenId } = require('../../../constants');
const { canFanOut } = require('../../../../platform/config/config');
const { fingerprint: modelFingerprint } = require('../../../../ai/gateway/transport/model-connection');
const { failure: creationFailure } = require('../../../../platform/persistence/game-creation');
const { creationReceipt } = require('../creation/creation-helpers');

/**
 * 重建未开局的确认存档 Entry
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} doc 存档文档
 * @returns {object} 对局实体 Entry
 */
function restoreUnstarted(api, doc) {
  const cfg = structuredClone(api.config.get());
  if (!doc.mock && doc.creationRequest?.configFingerprint && doc.creationRequest.configFingerprint !== modelFingerprint(cfg)) {
    throw creationFailure(409, 'MODEL_CONFIG_CHANGED', 'Restore the confirmed model settings before recovering this match');
  }
  const id = doc.game.id;
  const logger = makeGameLogger(api.logger, id);
  const game = Game.fromJSON(doc.game, {
    logger,
    parallelLlm: canFanOut(cfg),
    agentFactory: doc.mock
      ? makeMockAgentFactory(Math.random, { explodeRate: 0.02 })
      : makeAgentFactory(api.aiConfig(cfg), logger, api.experienceFor(doc.ownerProfileId), api.journal, api.requestLedger),
  });
  return {
    game,
    running: false,
    error: null,
    mock: !!doc.mock,
    tokens: doc.tokens,
    ownerProfileId: doc.ownerProfileId,
    ownerNicknameSnapshot: doc.ownerNicknameSnapshot,
    ownerEnglishNameSnapshot: doc.ownerEnglishNameSnapshot,
    ownerHumanSeat: doc.ownerHumanSeat ?? null,
    creationRequest: doc.creationRequest,
    review: doc.review || null,
    createdAt: doc.savedAt,
    lastAccess: Date.now(),
  };
}

/**
 * 暂停恢复（进程未重启）：锚点就在内存里，沿用原令牌，前端无需重新握手
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, expectedEpoch 等）
 */
function resumePaused(api, res, entry, body) {
  const { game } = entry;
  const id = game.id;
  if (typeof body.token !== 'string' || !body.token || (body.token !== entry.tokens.player && body.token !== entry.tokens.god)) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  if (!game.paused) return api.json(res, 409, { error: '对局未处于暂停状态' });
  if (body.expectedEpoch !== undefined && (api.games.get(id) !== entry || typeof body.expectedEpoch !== 'string' || !body.expectedEpoch || body.expectedEpoch !== entry._viewEpoch)) {
    return api.json(res, 409, { error: 'Recovery context changed; read the current match first', code: 'RESUME_CONTEXT_CHANGED' });
  }
  if (!entry.mock && !api.keyBindingValid()) {
    return api.json(res, 400, { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' });
  }
  const anchor = game._anchor;
  if (!anchor) return api.json(res, 409, { error: '没有可恢复的锚点（对局尚未到过白天/夜晚边界）' });
  try {
    api.journal.forget(id);
  } catch (error) {
    return api.json(res, 503, { error: error.message, code: error.code });
  }
  const logger = makeGameLogger(api.logger, id);
  const newEntry = api._rebuildFromAnchor({
    id,
    anchor,
    mock: !!entry.mock,
    logger,
    tokens: entry.tokens,
    agentFactory: entry.mock
      ? makeMockAgentFactory(Math.random, { explodeRate: 0.02 })
      : makeAgentFactory(api.aiConfig(), logger, api.experienceFor(entry.ownerProfileId), api.journal, api.requestLedger),
  });
  newEntry.ownerProfileId = entry.ownerProfileId || null;
  newEntry.ownerNicknameSnapshot = entry.ownerNicknameSnapshot || null;
  newEntry.ownerEnglishNameSnapshot = entry.ownerEnglishNameSnapshot;
  newEntry.ownerHumanSeat = entry.ownerHumanSeat ?? null;
  newEntry.creationRequest = entry.creationRequest;
  api.games.set(id, newEntry);
  api._drive(newEntry, anchor.nextPhase);
  return api.json(res, 200, {
    gameId: id,
    playerToken: newEntry.tokens.player,
    godToken: newEntry.tokens.god,
    resumed: true,
    contentLocale: newEntry.game.contentLocale,
  });
}

/**
 * 断点恢复（服务重启后）：从存档锚点重建对局，重放锚点标记的阶段并继续驱动
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局基础信息（含 id, tokens）
 * @param {object} body 请求体（含 token 等）
 */
function resumeGame(api, res, entry, body) {
  const id = entry.id;
  if (typeof body.token !== 'string' || !body.token || (body.token !== entry.tokens.player && body.token !== entry.tokens.god)) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  if (api.games.has(id)) return api.json(res, 409, { error: '对局仍在内存中，直接打开即可' });
  const doc = api.loadSaveDoc(id);
  if (doc?.game && !doc.game.started && !doc.game.finished) {
    if (!doc.mock && (!api.config.get().apiKey || !api.keyBindingValid())) {
      return api.json(res, 400, { error: 'Model key or binding is unavailable', code: 'MODEL_BINDING_INVALID' });
    }
    const owner = doc.ownerProfileId ? api.profiles.get(doc.ownerProfileId) : null;
    if (doc.ownerProfileId && (!owner || owner.archivedAt)) {
      return api.json(res, 409, { error: 'The owning profile is unavailable', code: 'PROFILE_NOT_FOUND' });
    }
    const restored = restoreUnstarted(api, doc);
    api.games.set(id, restored);
    return api.json(res, 200, { ...creationReceipt(api, doc), resumed: true });
  }
  if (!doc || !doc.anchor) return api.json(res, 404, { error: '没有可恢复的断点（对局可能从未到过白天/夜晚边界）' });
  if (doc.game && doc.game.finished) return api.json(res, 409, { error: '对局已结束' });
  const useMock = !!doc.mock;
  if (!useMock && !api.config.get().apiKey) return api.json(res, 400, { error: '尚未配置 API Key，无法恢复真实 AI 对局' });
  if (!useMock && !api.keyBindingValid()) {
    return api.json(res, 400, { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' });
  }
  try {
    api.journal.forget(id);
  } catch (error) {
    return api.json(res, 503, { error: error.message, code: error.code });
  }
  const logger = makeGameLogger(api.logger, id);
  if (typeof logger.openGameLog === 'function') logger.openGameLog(id);
  const newEntry = api._rebuildFromAnchor({
    id,
    anchor: doc.anchor,
    mock: useMock,
    logger,
    tokens: { player: tokenId(), god: tokenId() },
    agentFactory: useMock
      ? makeMockAgentFactory(Math.random, { explodeRate: 0.02 })
      : makeAgentFactory(api.aiConfig(), logger, api.experienceFor(doc.ownerProfileId), api.journal, api.requestLedger),
  });
  newEntry.ownerProfileId = doc.ownerProfileId || null;
  newEntry.ownerNicknameSnapshot = doc.ownerNicknameSnapshot || null;
  newEntry.ownerEnglishNameSnapshot = doc.ownerEnglishNameSnapshot;
  newEntry.ownerHumanSeat = doc.ownerHumanSeat ?? null;
  newEntry.creationRequest = doc.creationRequest;
  api.games.set(id, newEntry);
  api._drive(newEntry, doc.anchor.nextPhase);
  return api.json(res, 200, {
    gameId: id,
    playerToken: newEntry.tokens.player,
    godToken: newEntry.tokens.god,
    resumed: true,
    contentLocale: newEntry.game.contentLocale,
  });
}

/**
 * 处理 POST /api/games/:id/resume 恢复对局分发入口
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {object} body 请求体
 * @param {boolean} mgmt 是否持有管理权限
 */
function handleResume(api, res, id, body, mgmt) {
  const live = api.games.get(id);
  if (live) {
    if (body.token !== live.tokens.player && body.token !== live.tokens.god) {
      return api.json(res, 403, { error: 'token 无效' });
    }
    if (!live.game.paused) return api.json(res, 409, { error: '对局仍在运行中，直接打开即可' });
    return resumePaused(api, res, live, body);
  }
  const doc = api.loadSaveDoc(id);
  if (!doc || !doc.game) {
    if (!mgmt) return api.json(res, 403, { error: 'token 无效' });
    return api.json(res, 404, { error: '存档不存在' });
  }
  return resumeGame(api, res, { id, tokens: doc.tokens || {} }, body);
}

module.exports = {
  restoreUnstarted,
  resumePaused,
  resumeGame,
  handleResume,
};
