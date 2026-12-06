/**
 * @file creation-helpers.js - 对局创建辅助逻辑
 * @description 封装参数校验、档案属主解析、座位人设随机化与持久化凭证读取。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { BOARDS, validateBoard } = require('../../../../engine/rules/roles');
const { mergeRules } = require('../../../../engine/rules/rules');
const { applyPersonalities } = require('../../../../ai/agent/persona/personalities');
const { normalizeLocale } = require('../../../../../web/shared/locale-state');
const { Game } = require('../../../../engine/game/game');
const { makeGameLogger } = require('../../../../platform/observability/log');
const { canFanOut } = require('../../../../platform/config/config');
const { makeAgentFactory } = require('../../../../ai/agent/agent');
const { makeMockAgentFactory } = require('../../../../../scripts/mock-agent');
const { fingerprint: modelFingerprint } = require('../../../../ai/gateway/transport/model-connection');
const { failure: creationFailure } = require('../../../../platform/persistence/game-creation');

/**
 * 存档是否确实属于这次建局请求：三重身份（对局/档案/请求）＋ 指纹一致 ＋ 上帝令牌齐备。
 *
 * 五项缺一不可。任何一项不符都说明这份存档不是本次请求的产物
 * （可能是别的档案的局、或是被改过的文件），必须失败关闭而不是当成"已建好"返回。
 *
 * @param {object} doc 存档文档
 * @param {object} spec 幂等请求规格
 * @returns {boolean} 是否匹配
 */
function saveMatchesRequest(doc, spec) {
  return doc?.game?.id === spec.gameId
    && doc.ownerProfileId === spec.profileId
    && doc.creationRequest?.requestId === spec.requestId
    && doc.creationRequest?.fingerprint === spec.fingerprint
    && typeof doc.tokens?.god === 'string';
}

/**
 * 读取建局持久化存档并核验证书
 *
 * 文件不存在返回 null（"没建过"是合法状态）；读不动或内容不匹配一律 503 失败关闭——
 * 绝不能把"读失败"当成"没建过"，否则会重复建局并重复计费。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} spec 幂等请求规格
 * @returns {object|null} 存档文档
 */
function readCreationSave(api, spec) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(api.saveDir, `${spec.gameId}.json`), 'utf8'));
  } catch (e) {
    // 只有"文件不存在"才算没建过；其余 IO/解析错误必须上报
    if (e.code === 'ENOENT') return null;
    throw creationFailure(503, 'CREATE_RECORD_CORRUPT', 'The match save cannot be read; no replacement was created');
  }
  if (!saveMatchesRequest(doc, spec)) {
    throw creationFailure(503, 'CREATE_RECORD_CORRUPT', 'The match save does not match this creation request');
  }
  return doc;
}

/**
 * 构造建局完成收据
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} doc 存档文档
 * @returns {object} 收据对象
 */
function creationReceipt(api, doc) {
  const entry = api.games.get(doc.game.id);
  const game = entry?.game || doc.game;
  const tokens = entry?.tokens || doc.tokens;
  return {
    gameId: game.id,
    playerToken: tokens.player,
    godToken: tokens.god,
    mock: !!doc.mock,
    // 人类座位按 1 起算：找不到人类座位时 findIndex 返回 -1，+1 后为 0 表示"没有人类"
    mySeat: game.players.findIndex((player) => player.isHuman) + 1,
    contentLocale: game.contentLocale,
    ownerProfileId: doc.ownerProfileId,
    inMemory: !!entry,
    started: !!game.started,
    finished: !!game.finished,
  };
}

/**
 * 提交并固化建局意图
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} spec 规格对象
 */
function commitCreation(api, spec) {
  try {
    const record = api.creations.read(spec);
    if (record?.state === 'prepared') api.creations.commit(record);
  } catch (_) {
    api.logger.warn('api', 'Creation receipt is durable; intent compaction will be retried on replay');
  }
}

/**
 * 校验对局语言是否受支持。
 *
 * @param {object} body 请求体
 * @returns {object|null} 错误响应片段；null 表示通过
 */
function checkContentLocale(body) {
  if (body.contentLocale === undefined) return null;
  if (normalizeLocale(body.contentLocale)) return null;
  return { ok: false, status: 400, body: { error: '不支持的对局语言', code: 'CONTENT_LOCALE_INVALID' } };
}

/**
 * 解析板子定义并校验板子合法性（按 boardId 查表优先，其次用请求体里的 board）。
 *
 * @param {object} body 请求体
 * @returns {{boardDef: object|null, board: *, check: object}|{error: object}} 板子信息或错误片段
 */
function checkBoardParams(body) {
  const boardDef = body.boardId && BOARDS[body.boardId] ? BOARDS[body.boardId] : null;
  const board = boardDef ? boardDef.roles : body.board;
  const check = validateBoard(board);
  if (check.ok) return { boardDef, board, check };
  return { error: { ok: false, status: 400, body: { error: '板子不合法：' + check.errors.join('；'), code: 'BOARD_INVALID' } } };
}

/**
 * 校验玩家数量、人类数量上限，以及 `mySeat:'random'` 与显式 `isHuman` 的二选一约束。
 *
 * 判定顺序与错误文案保持原样：数量不符 → 人类过多 → 随机座位与人类标记冲突。
 *
 * @param {object} body 请求体
 * @param {object[]} players 玩家列表
 * @param {object} check 板子校验结果（含 `total`）
 * @returns {object|null} 错误响应片段；null 表示通过
 */
function checkPlayerLimits(body, players, check) {
  if (players.length !== check.total) {
    return {
      ok: false,
      status: 400,
      body: {
        error: `玩家数(${players.length})与板子人数(${check.total})不一致`,
        code: 'PLAYER_COUNT_MISMATCH',
        params: { actual: players.length, expected: check.total },
      },
    };
  }
  // 只数显式标了 isHuman 的座位：随机座位模式此时还没挑人
  const humans = players.filter((p) => p.isHuman).length;
  if (humans > 1) {
    return { ok: false, status: 400, body: { error: '最多 1 名人类玩家', code: 'TOO_MANY_HUMANS', params: { limit: 1 } } };
  }
  if (body.mySeat === 'random' && humans === 1) {
    return { ok: false, status: 400, body: { error: "mySeat:'random' 与 players 里的 isHuman 只能二选一" } };
  }
  return null;
}

/**
 * 校验创建对局的入参有效性（板子、人数、规则、人类上限）
 *
 * @param {object} body 请求体
 * @returns {{ ok: true, board: object, boardDef: object|null, rules: object, players: object[], check: object }|{ ok: false, status: number, body: object }} 校验结果
 */
function validateCreationParams(body) {
  const localeError = checkContentLocale(body);
  if (localeError) return localeError;
  const boardInfo = checkBoardParams(body);
  if (boardInfo.error) return boardInfo.error;
  const { boardDef, board, check } = boardInfo;
  const players = Array.isArray(body.players) ? body.players : [];
  const playerError = checkPlayerLimits(body, players, check);
  if (playerError) return playerError;
  const rules = mergeRules({ ...((boardDef && boardDef.rules) || {}), ...(body.rules || {}) });
  return { ok: true, board, boardDef, rules, players, check };
}

/**
 * 解析并确定对局归属档案及其昵称快照
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} body 请求体
 * @returns {Promise<{ ok: true, ownerProfileId: string, ownerNicknameSnapshot: string, ownerEnglishNameSnapshot: string }|{ ok: false, status: number, body: object }>} 解析结果
 */
async function resolveCreationOwner(api, body) {
  await api._profileMigrationReady;
  let ownerProfileId = api.defaultProfileId;
  let ownerNicknameSnapshot = null;
  let ownerEnglishNameSnapshot = '';

  if (body.profileId !== undefined) {
    if (
      typeof body.profileId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.profileId)
    ) {
      return { ok: false, status: 400, body: { error: 'profileId 非法' } };
    }
    let prof = null;
    try {
      prof = api.profiles.get(body.profileId);
    } catch (_) {}
    if (!prof || prof.archivedAt) {
      return { ok: false, status: 400, body: { error: '档案不存在或已归档' } };
    }
    ownerProfileId = prof.id;
    ownerNicknameSnapshot = prof.nickname;
    ownerEnglishNameSnapshot = prof.englishName || '';
  } else {
    api.logger.warn('api', '请求未携带 profileId，归入默认档案（兼容期，新客户端应显式携带）');
    if (ownerProfileId) {
      const prof = api.profiles.get(ownerProfileId);
      ownerNicknameSnapshot = prof.nickname;
      ownerEnglishNameSnapshot = prof.englishName || '';
    }
  }
  return { ok: true, ownerProfileId, ownerNicknameSnapshot, ownerEnglishNameSnapshot };
}

/**
 * 随机化分配人类座位与 AI 角色性格人设
 *
 * @param {object} body 请求体
 * @param {object[]} players 玩家列表
 * @param {number} seedRng 随机数生成器
 * @returns {{ mySeat: number, humans: number }} 座位信息
 */
function setupSeatsAndPersonalities(body, players, seedRng) {
  let mySeat = 0;
  // 先数出显式标了 isHuman 的座位（随机座位模式此时还没挑人）
  let humans = players.filter((p) => p.isHuman).length;
  if (body.mySeat === 'random') {
    const seat = 1 + Math.floor(seedRng() * players.length);
    const target = players[seat - 1];
    target.name = String(body.myName || target.name || '我');
    target.isHuman = true;
    target.personality = '';
    humans = 1;
    mySeat = seat;
  } else {
    // 人类座位按 1 起算；没有人类时 findIndex 返回 -1，+1 后为 0
    mySeat = players.findIndex((p) => p.isHuman) + 1;
  }
  applyPersonalities(players, seedRng);
  return { mySeat, humans };
}

/**
 * 恢复未开始但已确认的对局 Entry
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} doc 存档快照对象
 * @returns {object} 对局 Entry 对象
 */
function restoreUnstarted(api, doc) {
  const cfg = structuredClone(api.config.get());
  if (
    !doc.mock &&
    doc.creationRequest?.configFingerprint &&
    doc.creationRequest.configFingerprint !== modelFingerprint(cfg)
  ) {
    throw creationFailure(
      409,
      'MODEL_CONFIG_CHANGED',
      'Restore the confirmed model settings before recovering this match'
    );
  }
  const id = doc.game.id;
  const logger = makeGameLogger(api.logger, id);
  const game = Game.fromJSON(doc.game, {
    logger,
    parallelLlm: canFanOut(cfg),
    agentFactory: doc.mock
      ? makeMockAgentFactory(Math.random, { explodeRate: 0.02 })
      : makeAgentFactory(
          api.aiConfig(cfg),
          logger,
          api.experienceFor(doc.ownerProfileId),
          api.journal,
          api.requestLedger
        ),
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

module.exports = {
  readCreationSave,
  creationReceipt,
  commitCreation,
  validateCreationParams,
  resolveCreationOwner,
  setupSeatsAndPersonalities,
  restoreUnstarted,
};
