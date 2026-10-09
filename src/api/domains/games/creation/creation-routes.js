/**
 * @file creation-routes.js - 对局创建、幂等请求与开局路由
 * @description 处理 POST /api/games 对局创建、GET /api/game-creations/:id 状态查询与 POST /api/games/:id/start。
 */
'use strict';

const { Game } = require('../../../../engine/game/game');
const { makeRng } = require('../../../../engine/game/rng');
const { makeAgentFactory } = require('../../../../ai/agent/agent');
const { makeMockAgentFactory } = require('../../../../../scripts/mock-agent');
const { normalizeLocale } = require('../../../../../web/shared/locale-state');
const { fingerprint: modelFingerprint } = require('../../../../ai/gateway/transport/model-connection');
const {
  identity: creationIdentity,
  specification: creationSpec,
} = require('../../../../platform/persistence/game-creation');
const { makeGameLogger } = require('../../../../platform/observability/log');
const { canFanOut } = require('../../../../platform/config/config');
const { tokenId } = require('../../../constants');
const {
  readCreationSave,
  creationReceipt,
  commitCreation,
  validateCreationParams,
  resolveCreationOwner,
  setupSeatsAndPersonalities,
  restoreUnstarted,
} = require('./creation-helpers');

/**
 * 查询建局幂等处理状态
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} profileId 档案 UUID
 * @param {string} requestId 请求 UUID
 */
async function getCreationStatus(api, res, profileId, requestId) {
  const identity = creationIdentity(profileId, requestId);
  await api._profileMigrationReady;
  if (!api.profiles.get(profileId)) {
    return api.json(res, 404, { error: 'Profile not found', code: 'PROFILE_NOT_FOUND' });
  }
  const record = api.creations.read(identity);
  if (!record) {
    return api.json(res, 200, {
      requestId: identity.requestId,
      ownerProfileId: profileId,
      state: api.creations.queues.has(identity.gameId) ? 'pending' : 'absent',
    });
  }
  const doc = readCreationSave(api, record);
  if (doc) {
    return api.json(res, 200, {
      requestId: record.requestId,
      ownerProfileId: profileId,
      state: 'created',
      receipt: creationReceipt(api, doc),
    });
  }
  if (record.state === 'committed') {
    return api.json(res, 410, {
      error: 'The original save is missing; a replacement will not be created',
      code: 'CREATE_SAVE_MISSING',
    });
  }
  return api.json(res, 200, { requestId: record.requestId, ownerProfileId: profileId, state: 'pending' });
}

/**
 * 执行一次单次对局创建流程
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 * @param {object|null} [spec=null] 幂等规格
 */
async function createGameOnce(api, res, body, spec = null) {
  const v = validateCreationParams(body);
  if (!v.ok) return api.json(res, v.status, v.body);
  const { board, boardDef, rules, players, check } = v;

  const useMock = !!body.mock;
  if (!useMock && !api.config.get().apiKey) {
    return api.json(res, 400, {
      error: '尚未配置 API Key（或在设置中勾选 Mock 试玩）',
      code: 'MODEL_KEY_REQUIRED',
    });
  }

  const ownerRes = await resolveCreationOwner(api, body);
  if (!ownerRes.ok) return api.json(res, ownerRes.status, ownerRes.body);
  const { ownerProfileId, ownerNicknameSnapshot, ownerEnglishNameSnapshot } = ownerRes;

  const contentLocale = normalizeLocale(
    body.contentLocale,
    normalizeLocale(ownerProfileId ? api.profiles.get(ownerProfileId)?.preferences?.uiLocale : undefined, 'zh-CN')
  );

  if (!useMock && !api.keyBindingValid()) {
    return api.json(res, 400, {
      error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key',
      auth: 'rekey',
      code: 'MODEL_BINDING_INVALID',
    });
  }

  if (
    (!useMock && spec && body.expectedModelConfigRevision === undefined) ||
    (body.expectedModelConfigRevision !== undefined &&
      (!Number.isSafeInteger(body.expectedModelConfigRevision) || body.expectedModelConfigRevision < 1))
  ) {
    return api.json(res, 400, {
      error: 'Invalid model configuration revision',
      code: 'MODEL_CONFIG_REVISION_INVALID',
      errorCode: 'MODEL_CONFIG_REVISION_INVALID',
    });
  }

  const gameId = spec?.gameId || 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  const llmCfg = structuredClone(api.config.get());
  const configRevision = useMock ? null : api.modelConnection.sync(llmCfg).revision;
  const configFingerprint = useMock ? null : modelFingerprint(llmCfg);

  if (!useMock && body.expectedModelConfigRevision !== undefined && body.expectedModelConfigRevision !== configRevision) {
    return api.json(res, 409, {
      error: 'Model settings changed after confirmation; review them before creating a match',
      code: 'MODEL_CONFIG_CHANGED',
      errorCode: 'MODEL_CONFIG_CHANGED',
    });
  }

  const logger = makeGameLogger(api.logger, gameId);
  const agentFactory = useMock
    ? makeMockAgentFactory(Math.random, { explodeRate: 0.02 })
    : makeAgentFactory(api.aiConfig(llmCfg), logger, api.experienceFor(ownerProfileId), api.journal, api.requestLedger);

  const seed = Number.isInteger(body.seed) ? body.seed : null;
  const seedRng = seed == null ? Math.random : makeRng(seed);
  const { mySeat, humans } = setupSeatsAndPersonalities(body, players, seedRng);
  const ownerHumanSeat = mySeat || null;

  if (contentLocale === 'en-US' && ownerEnglishNameSnapshot) {
    for (const p of players) if (p.isHuman && p.name === ownerNicknameSnapshot) p.name = ownerEnglishNameSnapshot;
  }

  const game = new Game({
    id: gameId,
    board,
    boardId: boardDef?.id,
    rules,
    players,
    agentFactory,
    logger,
    seed,
    parallelLlm: canFanOut(llmCfg),
    contentLocale,
  });

  const entry = {
    game,
    running: false,
    error: null,
    mock: useMock,
    tokens: { player: humans ? tokenId() : null, god: tokenId() },
    ownerProfileId,
    ownerNicknameSnapshot,
    ownerEnglishNameSnapshot,
    ownerHumanSeat,
    createdAt: Date.now(),
    lastAccess: Date.now(),
    ...(spec ? { creationRequest: { ...spec, configRevision, configFingerprint } } : {}),
  };

  const registered = await api.profiles._serialize(async () => {
    if (ownerProfileId) {
      const cur = api.profiles.get(ownerProfileId);
      if (!cur || cur.archivedAt) return false;
    }
    if (
      !useMock &&
      (modelFingerprint(api.config.get()) !== configFingerprint ||
        api.modelConnection.sync(api.config.get()).revision !== configRevision)
    ) {
      return 'config_changed';
    }
    if (spec) api.creations.prepare(spec, api._saveDocument(entry));
    api.games.set(gameId, entry);
    return true;
  });

  if (!registered) return api.json(res, 400, { error: '档案不存在或已归档' });
  if (registered === 'config_changed') {
    return api.json(res, 409, { error: 'Model settings changed after confirmation', code: 'MODEL_CONFIG_CHANGED' });
  }

  logger.openGameLog(gameId);
  logger.info(
    'api',
    `对局已创建 ${gameId}（${useMock ? 'Mock' : llmCfg.model}，${check.total}人${mySeat ? '，你在 ' + mySeat + ' 号' : '，纯观战'}）`,
    { gameId }
  );

  if (!(await api.saveGame(entry, { force: true }))) {
    entry.saveFailed = true;
    return api.json(res, 503, {
      error: 'Initial match save failed; check this same creation request before retrying',
      code: 'CREATE_SAVE_FAILED',
    });
  }

  if (spec) commitCreation(api, spec);
  await api._touchProfileUsage(ownerProfileId);

  if (spec) return api.json(res, 200, creationReceipt(api, api._saveDocument(entry)));
  return api.json(res, 200, {
    gameId,
    playerToken: entry.tokens.player,
    godToken: entry.tokens.god,
    mock: useMock,
    mySeat,
    contentLocale,
  });
}

/**
 * 处理具有幂等保证的对局创建
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 * @param {object} spec 幂等请求规格
 */
async function createIdempotent(api, res, body, spec) {
  await api._profileMigrationReady;
  const record = api.creations.read(spec);
  if (record && record.fingerprint !== spec.fingerprint) {
    return api.json(res, 409, {
      error: 'This request UUID belongs to different confirmed inputs',
      code: 'CREATE_REQUEST_CONFLICT',
    });
  }
  const doc = readCreationSave(api, spec);
  if (doc) {
    commitCreation(api, spec);
    return api.json(res, 200, { ...creationReceipt(api, doc), replayed: true });
  }
  if (record?.state === 'committed') {
    return api.json(res, 410, {
      error: 'The original save is missing; a replacement will not be created',
      code: 'CREATE_SAVE_MISSING',
    });
  }
  if (!record) return createGameOnce(api, res, body, spec);
  let entry = api.games.get(spec.gameId);
  if (!entry) entry = restoreUnstarted(api, record.initialDoc);
  const registered = await api.profiles._serialize(async () => {
    const owner = api.profiles.get(spec.profileId);
    if (!owner || owner.archivedAt) return false;
    api.games.set(spec.gameId, entry);
    return true;
  });
  if (!registered) return api.json(res, 409, { error: 'The owning profile is unavailable', code: 'PROFILE_NOT_FOUND' });
  if (!(await api.saveGame(entry, { force: true }))) {
    entry.saveFailed = true;
    return api.json(res, 503, { error: 'Initial match save failed', code: 'CREATE_SAVE_FAILED' });
  }
  commitCreation(api, spec);
  return api.json(res, 200, { ...creationReceipt(api, api._saveDocument(entry)), replayed: true });
}

/**
 * 对局创建统一入口（支持普通单次与带 UUID 的幂等建局）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 */
async function createGame(api, res, body) {
  if (body.requestId !== undefined) {
    const spec = creationSpec(body);
    return api.creations.serialize(spec, () => createIdempotent(api, res, structuredClone(body), spec));
  }
  return createGameOnce(api, res, body);
}

module.exports = {
  readCreationSave,
  creationReceipt,
  commitCreation,
  getCreationStatus,
  createGameOnce,
  createIdempotent,
  createGame,
};
