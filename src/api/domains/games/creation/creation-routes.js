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
 * 约定：档案身份只认 UUID —— `profileId` 不是已知档案时回 404 PROFILE_NOT_FOUND，
 * 不区分"没这个档案"与"档案已归档"，也不泄漏建局记录是否存在。
 * 四态语义（前端据此决定是继续轮询还是直接进入对局）：
 *   · 无记录且没有在跑的建局队列 → `absent`（从未建过）；
 *   · 无记录但在跑 → `pending`；有记录但存档还没写出来 → `pending`；
 *   · 有记录且存档可读 → `created` 并回带建局回执；
 *   · 记录已 committed 但存档缺失 → 410 CREATE_SAVE_MISSING（**不**重建替代存档，
 *     否则会重复建局并重复计费）。
 * 读档案前先等档案迁移就绪，避免迁移未完成时把已有档案误判为不存在。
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
 * 把一个建局前置校验的失败结果写成响应，并标记"已作答、调用方应立即返回"
 *
 * 约定：本函数**只**调用一次 `api.json`，与拆分前每个 `return api.json(...)` 分支逐字一致；
 * 返回的 `reply` 就是 `api.json` 的返回值，调用方 `return pre.reply` 与原来的
 * `return api.json(...)` 完全等价（含"api.json 返回 Promise 时被 async 函数再包一层"这一点）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {number} status HTTP 状态码
 * @param {object} body 响应体
 * @returns {{rejected: true, reply: *}} 已作答的标记
 */
function rejected(api, res, status, body) {
  return { rejected: true, reply: api.json(res, status, body) };
}

/**
 * 校验请求里的"模型配置版本"字段是否可用
 *
 * 约定（与拆分前逐条同序、同文案、同状态码）：
 *   · 真实（非 Mock）幂等建局**必须**携带 expectedModelConfigRevision —— 否则无法判定
 *     "用户确认之后模型配置有没有被改过"，只能拒绝；
 *   · 显式给出时必须是 ≥1 的安全整数，小数、负数、0、NaN、字符串一律非法。
 * 任一不满足即返回拒绝信息交给调用方作答；全部通过返回 null。
 *
 * @param {object} body 请求体
 * @param {boolean} useMock 是否 Mock 建局
 * @param {object|null} spec 幂等规格（非幂等建局为 null）
 * @returns {{status: number, body: object}|null} 拒绝信息或 null（通过）
 */
function modelRevisionProblem(body, useMock, spec) {
  const given = body.expectedModelConfigRevision;
  // 幂等建局必须带上确认时的配置版本，否则无法判定确认之后配置有没有被改过
  if (!useMock && spec && given === undefined) {
    return {
      status: 400,
      body: { error: 'Invalid model configuration revision', code: 'MODEL_CONFIG_REVISION_INVALID', errorCode: 'MODEL_CONFIG_REVISION_INVALID' },
    };
  }
  // 显式给出时必须是 ≥1 的安全整数（小数/负数/0/NaN 都不接受）
  if (given !== undefined && (!Number.isSafeInteger(given) || given < 1)) {
    return {
      status: 400,
      body: { error: 'Invalid model configuration revision', code: 'MODEL_CONFIG_REVISION_INVALID', errorCode: 'MODEL_CONFIG_REVISION_INVALID' },
    };
  }
  return null;
}

/**
 * 判定"用户确认时的模型配置版本"是否与本次实际版本不一致
 *
 * 约定：Mock 建局不绑定模型配置，永不判为变更；请求没带版本字段时也不判变更
 * （"该带而没带"由 modelRevisionProblem 负责拦截）。比较是严格相等，不做数值归一化。
 *
 * @param {object} body 请求体
 * @param {boolean} useMock 是否 Mock 建局
 * @param {number|null} configRevision 本次实际使用的配置版本
 * @returns {boolean} true 表示确认后配置已变，应当以 409 拒绝
 */
function modelRevisionChanged(body, useMock, configRevision) {
  return !useMock && body.expectedModelConfigRevision !== undefined && body.expectedModelConfigRevision !== configRevision;
}

/**
 * 计算本次建局实际使用的模型配置快照、配置版本与指纹
 *
 * 约定：Mock 建局不走真实模型，因此**不**读模型连接、也**不**产生配置指纹（两者都是 null）；
 * 真实建局才同步模型连接并取 revision，指纹用于排队登记期间复查配置有没有被改过。
 * 配置先深拷贝再取用，后续任何改动都不会写回真实配置。
 * 副作用：真实建局会经 `modelConnection.sync` 落一次连接证据文件（调用点与拆分前一致）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {boolean} useMock 是否 Mock 建局
 * @returns {{llmCfg: object, configRevision: number|null, configFingerprint: string|null}} 本次建局的模型绑定
 */
function creationModelBinding(api, useMock) {
  const llmCfg = structuredClone(api.config.get());
  // Mock 建局不绑定模型配置：不读模型连接，也不产生配置指纹
  if (useMock) return { llmCfg, configRevision: null, configFingerprint: null };
  return {
    llmCfg,
    configRevision: api.modelConnection.sync(llmCfg).revision,
    configFingerprint: modelFingerprint(llmCfg),
  };
}

/**
 * 生成本次对局的 id
 *
 * 约定：幂等建局必须复用请求里固定的 gameId（重放要落到同一局），
 * 普通建局按"g + 时间戳 36 进制 + 4 位以内随机后缀"生成。
 * 空串与缺失同义，都按"没给 id"处理走随机生成（与拆分前的 `spec?.gameId ||` 语义一致）。
 *
 * @param {object|null} spec 幂等规格（非幂等建局为 null）
 * @returns {string} 对局 id
 */
function nextGameId(spec) {
  if (spec?.gameId) return spec.gameId;
  return 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
}

/**
 * 决定本次对局的内容语言
 *
 * 约定：请求体显式指定优先；没指定时回落到归属档案偏好里的界面语言；
 * 都拿不到时回落 zh-CN。档案偏好读不到（档案不存在）按未指定处理，不抛错。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} body 请求体
 * @param {string|null} ownerProfileId 归属档案 UUID
 * @returns {string} 归一化后的内容语言
 */
function resolveContentLocale(api, body, ownerProfileId) {
  const ownerUiLocale = ownerProfileId ? api.profiles.get(ownerProfileId)?.preferences?.uiLocale : undefined;
  return normalizeLocale(body.contentLocale, normalizeLocale(ownerUiLocale, 'zh-CN'));
}

/**
 * 建局前置校验与上下文准备（拒绝即作答，通过则交出后续要用的全部上下文）
 *
 * 校验顺序即契约，与拆分前逐条一致，任一不通过都**立即**以原来的状态码与响应体作答：
 *   ① 建局参数（板子/人数/规则/人类上限/内容语言）；
 *   ② 真实对局必须已配置 API Key，否则 400 MODEL_KEY_REQUIRED；
 *   ③ 归属档案解析（未携带 profileId 时归入默认档案并记警告）；
 *   ④ 内容语言归一化；
 *   ⑤ 真实对局的密钥-地址绑定必须仍然有效，否则 400 rekey；
 *   ⑥ 模型配置版本字段的形态校验；
 *   ⑦ 生成对局 id 并取本次模型绑定；
 *   ⑧ 真实对局复查"确认时的配置版本"是否已变，变了回 409 MODEL_CONFIG_CHANGED。
 *
 * 失败语义：返回 `{ rejected: true, reply }`，`reply` 已经是 `api.json` 的结果；
 * 调用方直接 `return pre.reply`，与拆分前在该行 `return api.json(...)` 完全等价。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 * @param {object|null} spec 幂等规格（非幂等建局为 null）
 * @returns {Promise<{rejected: true, reply: *}|{rejected: false, ctx: object}>} 拒绝标记或建局上下文
 */
async function preflightCreation(api, res, body, spec) {
  const v = validateCreationParams(body);
  if (!v.ok) return rejected(api, res, v.status, v.body);

  const useMock = !!body.mock;
  if (!useMock && !api.config.get().apiKey) {
    return rejected(api, res, 400, {
      error: '尚未配置 API Key（或在设置中勾选 Mock 试玩）',
      code: 'MODEL_KEY_REQUIRED',
    });
  }

  const ownerRes = await resolveCreationOwner(api, body);
  if (!ownerRes.ok) return rejected(api, res, ownerRes.status, ownerRes.body);
  const { ownerProfileId, ownerNicknameSnapshot, ownerEnglishNameSnapshot } = ownerRes;

  const contentLocale = resolveContentLocale(api, body, ownerProfileId);

  if (!useMock && !api.keyBindingValid()) {
    return rejected(api, res, 400, {
      error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key',
      auth: 'rekey',
      code: 'MODEL_BINDING_INVALID',
    });
  }

  const revisionProblem = modelRevisionProblem(body, useMock, spec);
  if (revisionProblem) return rejected(api, res, revisionProblem.status, revisionProblem.body);

  const gameId = nextGameId(spec);
  const { llmCfg, configRevision, configFingerprint } = creationModelBinding(api, useMock);

  if (modelRevisionChanged(body, useMock, configRevision)) {
    return rejected(api, res, 409, {
      error: 'Model settings changed after confirmation; review them before creating a match',
      code: 'MODEL_CONFIG_CHANGED',
      errorCode: 'MODEL_CONFIG_CHANGED',
    });
  }

  return {
    rejected: false,
    ctx: {
      v, body, spec, useMock, ownerProfileId, ownerNicknameSnapshot, ownerEnglishNameSnapshot,
      contentLocale, gameId, llmCfg, configRevision, configFingerprint,
    },
  };
}

/**
 * 为本次建局挑选智能体工厂
 *
 * 约定：Mock 试玩用固定自爆率的 Mock 智能体（不联网、不产生模型调用）；
 * 真实对局用已绑定模型配置 —— `api.aiConfig(llmCfg)` 会同步连接 revision 并补上能力版本号。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} ctx 建局上下文
 * @param {object} logger 该局的日志门面
 * @returns {Function} 智能体工厂
 */
function makeCreationAgentFactory(api, ctx, logger) {
  if (ctx.useMock) return makeMockAgentFactory(Math.random, { explodeRate: 0.02 });
  return makeAgentFactory(api.aiConfig(ctx.llmCfg), logger, api.experienceFor(ctx.ownerProfileId), api.journal, api.requestLedger);
}

/**
 * 英文对局下把人类座位的昵称替换成档案的英文名快照
 *
 * 约定：只在"内容语言是 en-US 且存在英文名快照"时替换，中文对局保留昵称原文；
 * 逐座位只匹配"真人且昵称等于快照"的那一个座位，只改 name 字段，不动其它属性。
 * 找不到匹配座位不算错误（纯观战、或昵称已被改动都属正常），本函数无返回值。
 *
 * @param {object[]} players 玩家列表（原地修改）
 * @param {object} ctx 建局上下文
 */
function applyEnglishOwnerName(players, ctx) {
  if (ctx.contentLocale !== 'en-US' || !ctx.ownerEnglishNameSnapshot) return;
  // 逐座位匹配"真人且昵称与快照一致"的座位；昵称已被用户改过时匹配不到，保持原样
  for (const p of players) {
    if (p.isHuman && p.name === ctx.ownerNicknameSnapshot) p.name = ctx.ownerEnglishNameSnapshot;
  }
}

/**
 * 组装对局实体与运行依赖（此时尚未登记进 api.games）
 *
 * 顺序即契约，与拆分前逐行一致：日志门面 → 智能体工厂 → 种子与随机源 → 座位与人设随机化 →
 * 英文名替换 → 构造 Game → 构造 Entry。`ownerHumanSeat` 由 mySeat 归一化（0 表示纯观战）。
 * 约定：`seed` 只接受整数，非整数按"未指定"处理走 Math.random；
 * 幂等建局才挂 `creationRequest`（含本次配置版本与指纹，供重启后复查）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} ctx 建局上下文
 * @returns {{logger: object, entry: object, mySeat: number, check: object}} 组装结果
 */
function assembleCreation(api, ctx) {
  const { body, v } = ctx;
  const { board, boardDef, rules, players, check } = v;

  const logger = makeGameLogger(api.logger, ctx.gameId);
  const agentFactory = makeCreationAgentFactory(api, ctx, logger);

  const seed = Number.isInteger(body.seed) ? body.seed : null;
  const seedRng = seed == null ? Math.random : makeRng(seed);
  const { mySeat, humans } = setupSeatsAndPersonalities(body, players, seedRng);

  applyEnglishOwnerName(players, ctx);

  const game = new Game({
    id: ctx.gameId,
    board,
    boardId: boardDef?.id,
    rules,
    players,
    agentFactory,
    logger,
    seed,
    parallelLlm: canFanOut(ctx.llmCfg),
    contentLocale: ctx.contentLocale,
  });

  const entry = {
    game,
    running: false,
    error: null,
    mock: ctx.useMock,
    tokens: { player: humans ? tokenId() : null, god: tokenId() },
    ownerProfileId: ctx.ownerProfileId,
    ownerNicknameSnapshot: ctx.ownerNicknameSnapshot,
    ownerEnglishNameSnapshot: ctx.ownerEnglishNameSnapshot,
    ownerHumanSeat: mySeat || null,
    createdAt: Date.now(),
    lastAccess: Date.now(),
    ...(ctx.spec ? { creationRequest: { ...ctx.spec, configRevision: ctx.configRevision, configFingerprint: ctx.configFingerprint } } : {}),
  };

  return { logger, entry, mySeat, check };
}

/**
 * 判定排队登记期间模型配置是否已经漂移
 *
 * 约定：配置指纹或连接 revision 任一与建局开始时算出的不一致就算漂移 ——
 * 用户确认的是当时的配置，配置变了必须让用户重新确认。
 * `||` 的短路顺序与拆分前一致：先比指纹，指纹一致才去同步 revision。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} ctx 建局上下文
 * @returns {boolean} true 表示配置已漂移
 */
function modelBindingDrifted(api, ctx) {
  return modelFingerprint(api.config.get()) !== ctx.configFingerprint
    || api.modelConnection.sync(api.config.get()).revision !== ctx.configRevision;
}

/**
 * 把建好的对局登记进内存与幂等记录（与档案写入共用同一串行队列）
 *
 * 约定（顺序即契约，登记失败绝不留下半个对局）：
 *   · 归属档案必须存在且未归档，否则返回 false（对外 400「档案不存在或已归档」）；
 *   · 真实对局还要复查模型配置在排队期间有没有漂移，漂移返回 'config_changed'（对外 409）；
 *   · 幂等建局先把 prepared 意图落盘、再登记内存，保证"意图先于结果"，重放时有据可查；
 *   · 三条都通过才 `api.games.set` 并返回 true。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} ctx 建局上下文
 * @param {object} entry 待登记的对局 Entry
 * @returns {Promise<{ok: true}|{ok: false, status: number, body: object}>} 登记结果
 */
async function registerCreation(api, ctx, entry) {
  // 归属校验与配置复查必须在档案串行队列里完成，避免与并发的归档/配置变更互相穿插
  const registered = await api.profiles._serialize(async () => {
    if (ctx.ownerProfileId) {
      const cur = api.profiles.get(ctx.ownerProfileId);
      if (!cur || cur.archivedAt) return false;
    }
    if (!ctx.useMock && modelBindingDrifted(api, ctx)) return 'config_changed';
    if (ctx.spec) api.creations.prepare(ctx.spec, api._saveDocument(entry));
    api.games.set(ctx.gameId, entry);
    return true;
  });
  if (!registered) return { ok: false, status: 400, body: { error: '档案不存在或已归档' } };
  if (registered === 'config_changed') {
    return { ok: false, status: 409, body: { error: 'Model settings changed after confirmation', code: 'MODEL_CONFIG_CHANGED' } };
  }
  return { ok: true };
}

/**
 * 打开该局日志文件并记一条建局成功日志
 *
 * 约定：日志文案与拆分前逐字一致（Mock／真实模型名、总人数、玩家座位或纯观战）；
 * `openGameLog` 必须先于 `info`，这样这条日志才落在该局自己的日志文件里。
 * 本函数无返回值，也不做任何校验。
 *
 * @param {{logger: object, mySeat: number, check: object}} made 组装结果
 * @param {object} ctx 建局上下文
 */
function announceCreation(made, ctx) {
  made.logger.openGameLog(ctx.gameId);
  made.logger.info(
    'api',
    `对局已创建 ${ctx.gameId}（${ctx.useMock ? 'Mock' : ctx.llmCfg.model}，${made.check.total}人${made.mySeat ? '，你在 ' + made.mySeat + ' 号' : '，纯观战'}）`,
    { gameId: ctx.gameId }
  );
}

/**
 * 以 200 作答建局成功
 *
 * 约定（字段与顺序都是 HTTP 契约，只能增不能改）：
 *   · 幂等建局回建局回执（字段由 creation-helpers 的 creationReceipt 固定），
 *     存档文档是**重新读一遍**当前内存态，因此回执反映的是登记后的真实状态；
 *   · 普通建局回 `{ gameId, playerToken, godToken, mock, mySeat, contentLocale }`，
 *     playerToken 在纯观战（没有人类座位）时为 null。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} ctx 建局上下文
 * @param {{entry: object, mySeat: number}} made 组装结果
 * @returns {*} api.json 的结果
 */
function respondCreation(api, res, ctx, made) {
  if (ctx.spec) return api.json(res, 200, creationReceipt(api, api._saveDocument(made.entry)));
  return api.json(res, 200, {
    gameId: ctx.gameId,
    playerToken: made.entry.tokens.player,
    godToken: made.entry.tokens.god,
    mock: ctx.useMock,
    mySeat: made.mySeat,
    contentLocale: ctx.contentLocale,
  });
}

/**
 * 执行一次单次对局创建流程
 *
 * 分四段，顺序即契约：① 前置校验与上下文（preflightCreation）；② 组装实体（assembleCreation）；
 * ③ 串行登记（registerCreation）；④ 日志、首存、固化意图、刷新档案活跃时间、作答。
 * 失败语义（状态码与文案都不变）：
 *   · 前置校验任一不通过 → 直接回该分支的状态码与响应体，**不产生任何副作用**；
 *   · 登记失败 → 400「档案不存在或已归档」或 409 MODEL_CONFIG_CHANGED；
 *   · 首次落盘失败 → 标记 `entry.saveFailed` 并回 503 CREATE_SAVE_FAILED，
 *     提示用户先核对同一个建局请求再重试（避免重复建局重复计费）。
 * 幂等建局在首存成功后才 `commitCreation` 固化意图；最后无论如何都刷新一次档案最近使用时间。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 * @param {object|null} [spec=null] 幂等规格；null 表示普通单次建局
 */
async function createGameOnce(api, res, body, spec = null) {
  const pre = await preflightCreation(api, res, body, spec);
  if (pre.rejected) return pre.reply;
  const ctx = pre.ctx;

  const made = assembleCreation(api, ctx);

  const registered = await registerCreation(api, ctx, made.entry);
  if (!registered.ok) return api.json(res, registered.status, registered.body);

  announceCreation(made, ctx);

  if (!(await api.saveGame(made.entry, { force: true }))) {
    made.entry.saveFailed = true;
    return api.json(res, 503, {
      error: 'Initial match save failed; check this same creation request before retrying',
      code: 'CREATE_SAVE_FAILED',
    });
  }

  if (ctx.spec) commitCreation(api, ctx.spec);
  await api._touchProfileUsage(ctx.ownerProfileId);

  return respondCreation(api, res, ctx, made);
}

/**
 * 处理具有幂等保证的对局创建
 *
 * 约定（同一个 requestId 反复提交的结果必须一致）：
 *   · 记录存在但指纹与本次请求不符 → 409 CREATE_REQUEST_CONFLICT（同一 UUID 不允许换输入）；
 *   · 存档可读 → 直接回放建局回执并补一次 commit，标记 `replayed: true`，**不重复建局**；
 *   · 记录已 committed 但存档缺失 → 410 CREATE_SAVE_MISSING，绝不生成替代存档；
 *   · 记录还在 prepared（意图已落盘、存档尚未写出）→ 优先复用内存里已有的同一局，
 *     否则用记录里的初始文档重建 Entry，重新登记并落盘后再固化意图；
 *   · 完全没有记录 → 走一次完整的普通建局流程（带 spec，因此会先落 prepared 意图）。
 * 档案不可用一律 409 PROFILE_NOT_FOUND，不区分"没这个档案"与"已归档"。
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
  // 重建出来的 Entry 同样要过档案串行队列：档案在此期间被归档就拒绝登记，不留半个对局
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
 * 约定：请求体带 `requestId` 即走幂等路径，并按 gameId 串行化（同一局的并发请求排队、
 * 不同局互不阻塞）；请求体在交给幂等流程前先深拷贝一份，避免排队期间被调用方改动。
 * 不带 `requestId` 时就是一次普通单次建局，不做任何排队。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体
 */
async function createGame(api, res, body) {
  if (body.requestId !== undefined) {
    const spec = creationSpec(body);
    // 排队任务回调：把请求体深拷贝一份再交给幂等流程，防止排队期间调用方改动原始 body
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
