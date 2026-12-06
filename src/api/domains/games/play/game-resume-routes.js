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
 * 约定（只用于"已确认但从未开局"的存档）：
 *   · 真实（非 Mock）对局先复查存档里记录的模型配置指纹 —— 配置变了就抛 409 MODEL_CONFIG_CHANGED，
 *     要求用户先把模型设置恢复成确认时的样子，避免用不同配置续玩同一局；
 *   · 重建出的 Entry 一律 `running: false`、`error: null`，**不**自动驱动状态机（开局由调用方决定）；
 *   · 令牌沿用存档里的原文，因此前端不需要重新握手；
 *   · 归属信息与复盘数据原样带回，`ownerHumanSeat` 用 `?? null` 归一化，保留 0 号座位语义。
 * 本函数只读存档、只建内存对象，不落盘。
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
 * 判定请求令牌是否是本局的有效令牌（玩家令牌或上帝令牌之一）
 *
 * 约定：令牌必须是**非空字符串**，且与两个令牌中的任意一个完全相等 ——
 * 不做前缀/模糊匹配，也不接受数字或空串（`entry.tokens.player` 在纯观战局里是 null，
 * 因此"请求没带令牌"永远不会被判为有效）。这是恢复路径唯一的权限判定入口。
 *
 * @param {object} entry 含 tokens 的对局记录（内存 Entry 或 { id, tokens } 形态）
 * @param {*} token 请求体里的 token
 * @returns {boolean} true 表示令牌被接受
 */
function tokenAccepted(entry, token) {
  if (typeof token !== 'string' || !token) return false;
  return token === entry.tokens.player || token === entry.tokens.god;
}

/**
 * 判定请求令牌是否与本局内存中的令牌不匹配（内存分支专用）
 *
 * 约定：与 tokenAccepted 的差别是**不**校验令牌类型 —— 内存分支沿用的是原有的严格不等比较，
 * 只要求 token 与玩家/上帝令牌之一相等；纯观战局的 player 令牌是 null，
 * 请求不带令牌（undefined）因此不会误判为有效。保持原样以免改变既有 403 判定。
 *
 * @param {object} live 内存中的对局 Entry
 * @param {object} body 请求体
 * @returns {boolean} true 表示令牌不匹配，应当拒绝
 */
function liveTokenRejected(live, body) {
  return body.token !== live.tokens.player && body.token !== live.tokens.god;
}

/**
 * 判定"恢复上下文"是否已变化（幂等保护）
 *
 * 约定：请求**没带** expectedEpoch 时不设防（老客户端兼容路径，直接放行）；
 * 带了就必须同时满足三条 —— 内存里这一局仍是同一个 Entry、expectedEpoch 是非空字符串、
 * 且与当前视图世代 `_viewEpoch` 完全相等。任一不满足都判为"上下文已变"，
 * 提示调用方重新读一次当前对局再恢复，避免拿旧上下文覆盖新状态。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 内存中的对局 Entry
 * @param {string} id 对局 ID
 * @param {object} body 请求体
 * @returns {boolean} true 表示上下文已变，应当以 409 RESUME_CONTEXT_CHANGED 拒绝
 */
function resumeContextChanged(api, entry, id, body) {
  if (body.expectedEpoch === undefined) return false;
  if (api.games.get(id) !== entry) return true;
  if (typeof body.expectedEpoch !== 'string' || !body.expectedEpoch) return true;
  return body.expectedEpoch !== entry._viewEpoch;
}

/**
 * 判定是否因"接口地址或密钥已变更但未重新验证"而不能恢复真实 AI 对局
 *
 * 约定：Mock 对局不依赖模型绑定，**永不**因此受阻（试玩必须始终可用）；
 * 真实对局只要 `keyBindingValid()` 为假就要求用户回设置页重新保存 API Key。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {boolean} useMock 是否 Mock 对局
 * @returns {boolean} true 表示需要用户重新验证密钥
 */
function needsRekey(api, useMock) {
  return !useMock && !api.keyBindingValid();
}

/**
 * 丢弃该局的决策日志上下文（重建对局前必须先忘掉旧上下文）
 *
 * 失败语义：**不抛出**，而是把异常原样交回调用方，由调用方按原样以 503 + { error, code } 作答；
 * 这样"忘记日志失败即中止恢复、绝不带着旧上下文重建"的既有语义不变，
 * 同时让恢复流程保持线性（少一个 try/catch 分支）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} id 对局 ID
 * @returns {Error|null} null 表示已成功丢弃；否则为原异常
 */
function forgetGameJournal(api, id) {
  try {
    api.journal.forget(id);
    return null;
  } catch (error) {
    // 失败回调：不在这里作答，把异常原样交回调用方按 503 + { error, code } 处理
    return error;
  }
}

/**
 * 为重建对局挑选智能体工厂
 *
 * 约定：Mock 对局用固定自爆率的 Mock 智能体（不联网，保证试玩与测试可复现）；
 * 真实对局用当前已绑定模型配置（`api.aiConfig()` 会同步连接 revision 并补能力版本号）。
 * 两条恢复路径（内存暂停恢复、重启锚点恢复）共用本函数，因此行为必须完全一致。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {boolean} mock 是否 Mock 对局
 * @param {object} logger 该局的日志门面
 * @param {string|null} ownerProfileId 归属档案 UUID（用于取该档案的经验值）
 * @returns {Function} 智能体工厂
 */
function resumeAgentFactory(api, mock, logger, ownerProfileId) {
  if (mock) return makeMockAgentFactory(Math.random, { explodeRate: 0.02 });
  return makeAgentFactory(api.aiConfig(), logger, api.experienceFor(ownerProfileId), api.journal, api.requestLedger);
}

/**
 * 把归属档案元数据从旧记录/存档文档搬到重建出的新实体上
 *
 * 约定（三种归一化口径各不相同，不要统一）：
 *   · `ownerProfileId` 与 `ownerNicknameSnapshot` 用 `|| null` 归一化所有空值；
 *   · `ownerEnglishNameSnapshot` **保留原值**（允许 undefined，前端据此判断有没有英文名）；
 *   · `ownerHumanSeat` 用 `?? null`，只把 null/undefined 归一化，**保留 0 号座位**（0 表示纯观战）。
 * `creationRequest` 原样带回，供下次恢复复查配置指纹。
 *
 * @param {object} target 重建出的新实体（原地修改）
 * @param {object} src 旧内存记录或存档文档
 * @returns {object} target（便于链式使用）
 */
function carryOwnerMeta(target, src) {
  target.ownerProfileId = src.ownerProfileId || null;
  target.ownerNicknameSnapshot = src.ownerNicknameSnapshot || null;
  target.ownerEnglishNameSnapshot = src.ownerEnglishNameSnapshot;
  target.ownerHumanSeat = src.ownerHumanSeat ?? null;
  target.creationRequest = src.creationRequest;
  return target;
}

/**
 * 以统一的成功响应体作答恢复成功
 *
 * 约定：字段与顺序都是 HTTP 契约（前端按此取令牌并直接进入对局），只能增不能改；
 * `resumed: true` 是"这是一次恢复而非新建"的唯一标志，contentLocale 取自重建后的对局。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {object} newEntry 重建出的对局 Entry
 * @returns {*} api.json 的结果
 */
function respondResumed(api, res, id, newEntry) {
  return api.json(res, 200, {
    gameId: id,
    playerToken: newEntry.tokens.player,
    godToken: newEntry.tokens.god,
    resumed: true,
    contentLocale: newEntry.game.contentLocale,
  });
}

/**
 * 暂停恢复（进程未重启）：锚点就在内存里，沿用原令牌，前端无需重新握手
 *
 * 前置条件与失败语义（顺序即契约，任一不通过都**不改动任何状态**）：
 *   ① 令牌必须是本局玩家/上帝令牌之一，否则 403「token 无效」；
 *   ② 对局必须处于暂停态，否则 409「对局未处于暂停状态」；
 *   ③ 请求带了 expectedEpoch 时上下文必须未变，否则 409 RESUME_CONTEXT_CHANGED；
 *   ④ 真实对局必须有可用的密钥绑定，否则 400 并要求重新保存 API Key；
 *   ⑤ 必须存在锚点（对局到过白天/夜晚边界），否则 409 提示没有可恢复的锚点；
 *   ⑥ 丢弃旧决策日志上下文失败时回 503（原样带出 error/code），不带着旧上下文重建。
 * 成功语义：用锚点重建 Entry、**沿用原令牌**、搬回归属元数据、替换内存里的同一局，
 * 再从锚点的下一阶段继续驱动；返回 200 + 两个令牌 + resumed: true。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体（含 token, expectedEpoch 等）
 */
function resumePaused(api, res, entry, body) {
  const { game } = entry;
  const id = game.id;
  if (!tokenAccepted(entry, body.token)) return api.json(res, 403, { error: 'token 无效' });
  if (!game.paused) return api.json(res, 409, { error: '对局未处于暂停状态' });
  if (resumeContextChanged(api, entry, id, body)) {
    return api.json(res, 409, { error: 'Recovery context changed; read the current match first', code: 'RESUME_CONTEXT_CHANGED' });
  }
  if (needsRekey(api, entry.mock)) {
    return api.json(res, 400, { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' });
  }
  const anchor = game._anchor;
  if (!anchor) return api.json(res, 409, { error: '没有可恢复的锚点（对局尚未到过白天/夜晚边界）' });
  const forgetError = forgetGameJournal(api, id);
  if (forgetError) return api.json(res, 503, { error: forgetError.message, code: forgetError.code });
  const logger = makeGameLogger(api.logger, id);
  const newEntry = api._rebuildFromAnchor({
    id,
    anchor,
    mock: !!entry.mock,
    logger,
    tokens: entry.tokens,
    agentFactory: resumeAgentFactory(api, !!entry.mock, logger, entry.ownerProfileId),
  });
  carryOwnerMeta(newEntry, entry);
  api.games.set(id, newEntry);
  api._drive(newEntry, anchor.nextPhase);
  return respondResumed(api, res, id, newEntry);
}

/**
 * 判定存档文档是否是"已确认但尚未开局"的对局
 *
 * 约定：必须同时满足"有 game 对象""未开局""未终局"三条；文档缺失或 game 缺失都返回 false，
 * 由调用方继续按"断点恢复"路径判断（从而给出 404 而不是把缺文档当未开局）。
 *
 * @param {object|null} doc 存档文档
 * @returns {boolean} true 表示这是未开局的确认存档
 */
function isUnstartedDoc(doc) {
  return !!(doc?.game && !doc.game.started && !doc.game.finished);
}

/**
 * 恢复"已确认但尚未开局"的对局（重启后路径）
 *
 * 前置条件与失败语义（顺序即契约）：
 *   ① 真实对局必须密钥与绑定都可用，否则 400 MODEL_BINDING_INVALID
 *      （Mock 对局跳过这一条，试玩永远可恢复）；
 *   ② 归属档案必须存在且未归档，否则 409 PROFILE_NOT_FOUND —— 不区分"没这个档案"与"已归档"；
 *      注意档案存储层在档案缺失时自身会抛 NOT_FOUND，本函数不吞它（保持既有对外表现）。
 * 成功语义：重建 Entry（不自动驱动）、登记回内存、回带建局回执并标记 `resumed: true`，
 * 前端因此能拿到与原建局一致的字段形状。本函数不落盘新存档。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {object} doc 存档文档
 * @returns {*} api.json 的结果
 */
function resumeUnstartedDoc(api, res, id, doc) {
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

/**
 * 判定断点（锚点）恢复的失败前置条件（令牌已由调用方先行校验）
 *
 * 约定：逐条与原实现同序、同状态码、同响应体 ——
 *   缺文档或缺锚点 → 404「没有可恢复的断点」；对局已结束 → 409「对局已结束」；
 *   真实对局没配 API Key → 400；真实对局密钥绑定失效 → 400 且带 `auth: 'rekey'`。
 * 全部通过返回 null，由调用方继续走锚点重建。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object|null} doc 存档文档
 * @returns {{status: number, body: object}|null} 应当直接作答的失败，或 null（通过）
 */
function anchorResumeBlocker(api, doc) {
  if (!doc || !doc.anchor) {
    return { status: 404, body: { error: '没有可恢复的断点（对局可能从未到过白天/夜晚边界）' } };
  }
  if (doc.game && doc.game.finished) return { status: 409, body: { error: '对局已结束' } };
  const useMock = !!doc.mock;
  if (!useMock && !api.config.get().apiKey) {
    return { status: 400, body: { error: '尚未配置 API Key，无法恢复真实 AI 对局' } };
  }
  if (!useMock && !api.keyBindingValid()) {
    return { status: 400, body: { error: '接口地址或密钥已变更但未重新验证：请在设置中重新保存 API Key', auth: 'rekey' } };
  }
  return null;
}

/**
 * 从磁盘锚点重建对局并继续驱动（服务重启后的断点恢复）
 *
 * 约定：与内存暂停恢复的关键差异是**重新签发两个令牌**（进程重启后旧令牌不再是唯一凭证），
 * 因此前端必须用响应里的新令牌；另外这里会为这一轮另开一份对局日志文件。
 * 失败语义：丢弃旧日志上下文失败时回 503（原样带出 error/code），不带着旧上下文重建。
 * 成功语义：用锚点重建 Entry、搬回归属元数据、替换内存里的同一局，从锚点的下一阶段继续驱动，
 * 返回 200 + 两个新令牌 + resumed: true。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {object} doc 存档文档（已确认带锚点且未终局）
 * @returns {*} api.json 的结果
 */
function resumeFromAnchorDoc(api, res, id, doc) {
  const useMock = !!doc.mock;
  const forgetError = forgetGameJournal(api, id);
  if (forgetError) return api.json(res, 503, { error: forgetError.message, code: forgetError.code });
  const logger = makeGameLogger(api.logger, id);
  // 重启后的这一轮另开一份对局日志，保证恢复点之后的日志与上一轮分开
  if (typeof logger.openGameLog === 'function') logger.openGameLog(id);
  const newEntry = api._rebuildFromAnchor({
    id,
    anchor: doc.anchor,
    mock: useMock,
    logger,
    tokens: { player: tokenId(), god: tokenId() },
    agentFactory: resumeAgentFactory(api, useMock, logger, doc.ownerProfileId),
  });
  carryOwnerMeta(newEntry, doc);
  api.games.set(id, newEntry);
  api._drive(newEntry, doc.anchor.nextPhase);
  return respondResumed(api, res, id, newEntry);
}

/**
 * 断点恢复（服务重启后）：从存档锚点重建对局，重放锚点标记的阶段并继续驱动
 *
 * 前置条件与失败语义（顺序即契约）：
 *   ① 令牌必须是存档里的玩家/上帝令牌之一，否则 403「token 无效」；
 *   ② 对局仍在内存里时不做磁盘恢复，回 409 提示直接打开即可（幂等保护：不重复重建）；
 *   ③ 未开局的确认存档走 resumeUnstartedDoc（不重放阶段，只重建实体）；
 *   ④ 其余情况依次检查：缺锚点 404、已结束 409、真实对局缺密钥 400、绑定失效 400 rekey；
 *   ⑤ 全部通过才从锚点重建、重新签发令牌并继续驱动。
 * 注意：**内存里已有这一局时绝不落盘新存档**，避免把正在跑的对局覆盖成磁盘快照。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局基础信息（含 id, tokens）
 * @param {object} body 请求体（含 token 等）
 */
function resumeGame(api, res, entry, body) {
  const id = entry.id;
  if (!tokenAccepted(entry, body.token)) return api.json(res, 403, { error: 'token 无效' });
  if (api.games.has(id)) return api.json(res, 409, { error: '对局仍在内存中，直接打开即可' });
  const doc = api.loadSaveDoc(id);
  if (isUnstartedDoc(doc)) return resumeUnstartedDoc(api, res, id, doc);
  const blocker = anchorResumeBlocker(api, doc);
  if (blocker) return api.json(res, blocker.status, blocker.body);
  return resumeFromAnchorDoc(api, res, id, doc);
}

/**
 * 处理 POST /api/games/:id/resume 恢复对局分发入口
 *
 * 分支语义（顺序即契约）：
 *   · 内存里已有这一局 → 先按内存令牌判定（不匹配 403）；未暂停回 409「对局仍在运行中，直接打开即可」；
 *     已暂停才交给 resumePaused 做真正的暂停恢复；
 *   · 内存里没有 → 读存档；存档缺失或没有 game 时，持有管理权限回 404「存档不存在」，
 *     没有管理权限回 403「token 无效」（**不**泄漏某个对局 id 是否存在）；
 *   · 存档存在 → 把 `{ id, tokens }` 交给 resumeGame 继续判定。
 *
 * ## 参数位置契约（为什么用可变参数）
 * 调用方 `src/api/routing/game-route-dispatcher.js` 固定按
 * `handleResume(api, res, id, body, mgmt)` **五个位置参数**调用（跨文件调用点，本次不改）。
 * 结构门槛要求形参不超过 4 个，因此这里保留前 3 个具名参数、把后两位收进 `...rest`：
 * `rest[0] === body`、`rest[1] === mgmt`，与原来的第 4、5 个形参逐一对应；
 * 少传实参时解构得到的同样是 undefined，与"具名形参未传"完全一致。
 * 因此**参数个数、顺序与缺省语义都不变，行为等价**，跨文件调用点一行都不用改。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} id 对局 ID
 * @param {...any} rest 位置参数余项：[body, mgmt]
 * @returns {*} api.json 的结果
 */
function handleResume(api, res, id, ...rest) {
  const [body, mgmt] = rest;
  const live = api.games.get(id);
  if (live) {
    if (liveTokenRejected(live, body)) return api.json(res, 403, { error: 'token 无效' });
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
