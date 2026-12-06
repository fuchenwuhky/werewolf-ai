/**
 * @file profile-history-display-routes.js - 公开与私密历史事件展示层文本编辑及机器翻译
 * @description 处理 GET/PUT /api/profiles/:id/games/:gid/history/translations/* 与 /private-displays/* 端点。
 */
'use strict';

const PublicHistory = require('../../../profiles/display/public-history');
const PrivateDisplays = require('../../../profiles/display/private-displays');
const HistoryDisplays = require('../../../profiles/display/history-displays');
const { parseApiKeys } = require('../../../platform/config/config');
const { accountingForDevice } = require('../../../ai/accounting/device/device-ledger');
const { checkRateAllow } = require('../../transport/rate-limiter');
const { BUDGET_MS: HISTORY_PREVIEW_MS, MAX_SOURCE: HISTORY_MAX_SOURCE } = require('../../../translations/history-preview');

/**
 * 提取公开历史单行投影事件。
 *
 * 行为与约定（顺序即判定顺序，调用方据此定状态码）：
 *   · 先取源（含归属与已结束校验），再筛事件，最后才判 seq 合法性；
 *   · 只认公开事件——visibleTo 为座位或 god 的私密事件不算公开来源，一律 404；
 *   · seq 必须是正安全整数（否则 400）；命中 0 条 404、命中多条 409（同一条证词挂在两条时间线上，
 *     无法判定译文归属，宁可拒绝也不任选一条）。
 *
 * 参数处理：公开签名仍是 5 个位置参数（api, pid, gid, seq, allowLive），为满足参数上限
 * 只把后两位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {...*} rest 位置参数续段：依次为 seq（事件游标）、allowLive（是否允许进行中对局）
 * @returns {object} 投影后的事件行
 */
function getHistoryDisplayRow(api, pid, gid, ...rest) {
  const [seq, allowLive = false] = rest;
  const source = api._ownedPublicHistory(pid, gid, allowLive);
  // 只保留公开事件：私密事件即使 seq 命中也不得作为公开展示来源
  const matches = source.events.filter((e) => PublicHistory.isPublicHistoryEvent(e) && Number(e.seq) === seq);
  if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
  if (!matches.length) throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  if (matches.length !== 1) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
  return PublicHistory.projectPublicHistoryRow(matches[0], source.game, true);
}

/**
 * 处理 GET /api/profiles/:id/games/:gid/history/translations/:seq 获取公开事件翻译快照。
 *
 * 契约与约定：
 *   · 成功恒为 200，响应体是 `HistoryDisplays.snapshot` 的形状（含 status/translation 等字段），
 *     本函数不增删字段；
 *   · 失败时响应体只带 `error`，**仅当**错误自带 `errorCode` 时才追加同名字段——
 *     这与本文件私密分支的「error + errorCode 恒在」形态不同，不得统一；
 *   · 无 `errorCode` 的错误一律按 500 上报（快照读取失败属服务端故障，不是请求错误）。
 *
 * 参数处理：公开签名仍是 6 个位置参数（api, res, pid, gid, seq, allowLive），为满足参数上限
 * 只把后三位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...*} rest 位置参数续段：依次为 gid、seq、allowLive
 * @returns {Promise<any>|any} 响应结果
 */
function handleProfileHistoryDisplayGet(api, res, pid, ...rest) {
  const [gid, seq, allowLive = false] = rest;
  try {
    return api.json(
      res,
      200,
      HistoryDisplays.snapshot(getHistoryDisplayRow(api, pid, gid, seq, allowLive), api.historyDisplays.get(pid, gid))
    );
  } catch (e) {
    // 失败时仅当错误自带 errorCode 才追加该字段；无 errorCode 的错误一律按 500 上报
    return api.json(res, api.statusOf(e, 500), { error: e.errorCode || e.message, ...(e.errorCode ? { errorCode: e.errorCode } : {}) });
  }
}

/**
 * 汇总一次展示层写入所需的行解析器、作用域、存储与版本标记。
 *
 * 行为与约定：
 *   · `context` 为空（公开历史）时作用域为 `HistoryDisplays.SCOPE`、存储为 `api.historyDisplays`；
 *     传入私密上下文时用上下文自带的作用域与存储（私密副本落在 `private-displays` 目录）；
 *   · 每个字段**各自**回退到默认值，不是「有上下文就整体用它」——上下文缺字段时仍按公开默认值补齐，
 *     这与原实现 `context?.X || 默认值` 的逐字段语义一致；
 *   · `row` 是**延迟**解析器：真正写入或校验时才取源，因此写入前后各取一次能发现来源已被改动；
 *   · `records` 同样是延迟读取器：私密作用域只取本作用域片段，公开作用域取整份记录表。
 *
 * 参数处理：公开签名仍是 6 个位置参数（api, pid, gid, seq, allowLive, context），为满足参数上限
 * 只把后三位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {...*} rest 位置参数续段：依次为 seq、allowLive、context（私密作用域上下文或 null）
 * @returns {object} 写入目标描述对象
 */
function resolveDisplayWriteTarget(api, pid, gid, ...rest) {
  const [seq, allowLive = false, context = null] = rest;
  const ctx = context || {};
  const isPrivate = !!context;
  const scope = ctx.scope || HistoryDisplays.SCOPE;
  const store = ctx.store || api.historyDisplays;
  return {
    pid,
    gid,
    seq,
    scope,
    store,
    isPrivate,
    version: isPrivate ? PrivateDisplays.VERSION : HistoryDisplays.VERSION,
    // 行解析器：延迟取源，写入前后各取一次以发现来源改动；私密上下文自带解析器（内含授权复核）
    row: ctx.row || (() => getHistoryDisplayRow(api, pid, gid, seq, allowLive)),
    // 记录读取器：私密作用域只取本作用域片段，公开作用域取整份记录表
    records: () => (isPrivate ? store.get(pid, gid)[scope] || {} : store.get(pid, gid)),
  };
}

/**
 * 展示副本写入成功后推进修订计数，供前端判断展示层是否已更新。
 *
 * 行为与约定：只在**内存对局仍属于该档案**时计数（`ownerProfileId` 不符直接跳过，不报错）；
 * 私密上下文按作用域分别计数（`_privateDisplayRevisions[scope]`），公开历史记单一计数
 * （`_publicDisplayRevision`）。计数失败不影响写入结果，因此这里不抛错。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {object} target 写入目标描述对象（提供 isPrivate 与 scope）
 * @returns {void} 不返回值
 */
function bumpDisplayRevision(api, pid, gid, target) {
  const entry = api.games.get(gid);
  if (entry?.ownerProfileId !== pid) return;
  if (target.isPrivate) {
    if (!entry._privateDisplayRevisions) entry._privateDisplayRevisions = {};
    entry._privateDisplayRevisions[target.scope] = (entry._privateDisplayRevisions[target.scope] || 0) + 1;
    return;
  }
  entry._publicDisplayRevision = (entry._publicDisplayRevision || 0) + 1;
}

/**
 * 落盘一条展示副本（非预览路径），返回写入后的快照。
 *
 * 行为与约定：
 *   · 写入走 `api.profiles._serialize` 串行化——展示副本与其它档案写事务必须成组，不能互相穿插；
 *   · 落盘与否由存储层按乐观并发校验决定（来源哈希或期望修订号不符即抛 409，不写盘）；
 *   · 写入成功后才推进修订计数，因此失败路径不会留下「已更新」的假信号。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} target 写入目标描述对象
 * @param {object} body 请求体数据
 * @returns {Promise<object>} 写入后的展示快照
 */
async function writeDisplayRecord(api, target, body) {
  // 档案写事务：把本次副本写入排进该档案的串行队列，避免与其它写操作交错
  const out = await api.profiles._serialize(() =>
    target.store.put({ profileId: target.pid, gameId: target.gid, scope: target.scope, resolveRow: target.row, request: body })
  );
  bumpDisplayRevision(api, target.pid, target.gid, target);
  return out;
}

/**
 * 翻译预览的前置准入校验，通过后返回当前快照与模型配置。
 *
 * 失败语义（顺序即判定顺序，状态码固定为 400）：
 *   · 未显式 `confirmPaid === true` → CONSENT_REQUIRED：预览会真实调用模型，必须用户先确认付费；
 *   · 乐观并发校验不通过（来源哈希或期望修订号不符）→ 由 `checkSnapshot` 抛 409，不消耗额度；
 *   · 源文本超过 HISTORY_MAX_SOURCE → SOURCE_TOO_LONG：超长原文不进模型；
 *   · 未配置任何 Key 或模型 → MODEL_REQUIRED；Key 绑定指纹失效 → MODEL_BINDING_INVALID
 *     （配置被改过时必须重新绑定，防止用旧绑定把内容发到别的通道）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} target 写入目标描述对象
 * @param {object} body 请求体数据
 * @returns {{before: object, cfg: object}} 当前展示快照与本次使用的模型配置快照
 */
function assertDisplayPreviewAllowed(api, target, body) {
  if (body.confirmPaid !== true) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_CONSENT_REQUIRED');
  const before = HistoryDisplays.checkSnapshot(target.row(), target.records(), body, target.scope);
  if (before.sourceText.length > HISTORY_MAX_SOURCE) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_SOURCE_TOO_LONG');
  const cfg = api.aiConfig();
  if (!parseApiKeys(cfg).length || !cfg.model) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_MODEL_REQUIRED');
  if (!api.keyBindingValid()) throw HistoryDisplays.fail(400, 'MODEL_BINDING_INVALID');
  return { before, cfg };
}

/**
 * 取得一次翻译预览的并发名额：同一 seq 只允许一个在飞任务，并对本机调用同样限流。
 *
 * 行为与约定：
 *   · 同 `job` 已在飞 → 409 BUSY（作业键含作用域，因此公开与私密互不阻塞、不同观众也互不阻塞）；
 *   · 限流按「桶 + 来源地址」计，**包含回环地址**（`includeLoopback`）：本机客户端同样受限，
 *     否则本机脚本可以无限刷模型额度；超限 429 RATE_LIMITED；
 *   · 两项检查都通过后才登记作业键，因此失败路径不会留下无人清理的作业（否则该 seq 会被永久占用）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {string} job 作业键（作用域 + 档案 + 对局 + seq）
 * @returns {void} 不返回值（失败即抛错）
 */
function acquireDisplayTranslationSlot(api, req, job) {
  if (api._historyTranslationJobs.has(job)) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_BUSY');
  if (!checkRateAllow(api._rateBuckets, req, 'history-translation', 6, 60000, { includeLoopback: true })) {
    throw HistoryDisplays.fail(429, 'HISTORY_DISPLAY_RATE_LIMITED');
  }
  api._historyTranslationJobs.add(job);
}

/**
 * 装配一次翻译预览的中止通道：断连即中止、超时即中止，并保证清理不留监听。
 *
 * 行为与约定：
 *   · 客户端断连（`res` 的 close 事件）且响应尚未结束时按 409 CANCELLED 中止——不再等模型返回；
 *   · 超过 HISTORY_PREVIEW_MS 预览预算按 504 TIMEOUT 中止，避免请求悬挂占住额度；
 *   · 中止信号被转成一个拒绝的 Promise，与翻译任务 `Promise.race`，先到者决定本次结果；
 *   · 返回的 `cleanup` 撤销定时器与两个监听，**必须**在 finally 里调用，
 *     否则中止通道会泄漏到后续请求（同一连接上的下一次请求可能被上一次的定时器误中止）。
 *
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {AbortController} controller 本次预览的中止控制器
 * @returns {{aborted: Promise<never>, cleanup: Function}} 中止 Promise 与清理回调
 */
function armDisplayAbort(res, controller) {
  // 断连回调：客户端提前断开时按 409 取消，避免继续消耗模型额度
  const disconnect = () => {
    if (!res.writableEnded) controller.abort(HistoryDisplays.fail(409, 'HISTORY_DISPLAY_CANCELLED'));
  };
  res.on('close', disconnect);

  // 超时回调：超过预览预算即按 504 结束，防止请求悬挂
  const timer = setTimeout(() => controller.abort(HistoryDisplays.fail(504, 'HISTORY_DISPLAY_TIMEOUT')), HISTORY_PREVIEW_MS);

  let abortListener;
  // Promise 执行器：把中止信号转成拒绝，供与翻译任务竞争；先到者决定本次结果
  const aborted = new Promise((_, reject) => {
    // 中止监听器：只认第一次 abort（once），把中止原因原样作为拒绝理由
    abortListener = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', abortListener, { once: true });
  });

  // 清理：撤销定时器与两个监听，保证中止通道不泄漏到后续请求
  const cleanup = () => {
    clearTimeout(timer);
    res.off('close', disconnect);
    if (abortListener) controller.signal.removeEventListener('abort', abortListener);
  };
  return { aborted, cleanup };
}

/**
 * 校验模型返回的英文展示文本；不合格一律转成 502。
 *
 * 行为与约定：`HistoryDisplays.validText` 要求非空字符串、长度受限且不含汉字与控制字符；
 * 另外单独拦代码围栏（```）——它说明模型没有按「只返回译文」的约定作答。
 * 两类不合格都归并为同一种 502 OUTPUT_INVALID：对外只暴露「输出不可用」，
 * 不区分是空、含中文还是带围栏（细分原因会变成模型行为探针）。
 *
 * @param {string} text 模型返回的文本
 * @returns {void} 不合格即抛 502
 */
function assertDisplayOutputText(text) {
  try {
    HistoryDisplays.validText(text);
    if (/```/u.test(text)) throw Error('Code fence');
  } catch (_) {
    throw HistoryDisplays.fail(502, 'HISTORY_DISPLAY_OUTPUT_INVALID');
  }
}

/**
 * 执行一次翻译预览（不落盘），返回可直接回给客户端的快照负载。
 *
 * 行为与约定：
 *   · **预览不写任何副本**：无论成败都不落盘，落盘由调用方在非预览路径另行决定；
 *   · 翻译器按作用域选择：私密上下文走 `api._privateTranslator` 并带上 `privateScope`，
 *     公开历史走 `api._historyTranslator`；两条通道不得混用（否则私密原文可能落到公开提示词里）；
 *   · 模型返回后**重新**取一次行与记录并复核并发条件：翻译期间来源被改、或别人先写了副本，
 *     一律按 409 失败，绝不把过期结论回给客户端；
 *   · 中止优先于结果：`controller.signal.aborted` 为真时直接抛中止原因（409/504），不看模型输出；
 *   · 失败语义：翻译器抛错且带 errorCode 时按该 code 上报，否则由上层按 502 处理；
 *     作业键与中止通道在 finally 里必定释放，失败不会让该 seq 被永久占用。
 *
 * 参数处理：公开签名仍是 5 个位置参数（api, req, res, target, body），为满足参数上限
 * 把 target 与 body 收进可变参数再解构，位置契约在本文件内部保持一致。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {...*} rest 位置参数续段：依次为 target（写入目标描述对象）、body（请求体数据）
 * @returns {Promise<object>} 预览快照负载（含 text 与 translatorVersion）
 */
async function runDisplayTranslation(api, req, res, ...rest) {
  const [target, body] = rest;
  const gate = assertDisplayPreviewAllowed(api, target, body);
  const job = target.scope + ':' + target.pid + ':' + target.gid + ':' + target.seq;
  acquireDisplayTranslationSlot(api, req, job);
  const controller = new AbortController();
  const abort = armDisplayAbort(res, controller);
  try {
    const translator = target.isPrivate ? api._privateTranslator : api._historyTranslator;
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'translation',
      model: gate.cfg.model,
      inMatch: false,
    });
    const out = await Promise.race([
      translator(gate.cfg, gate.before.sourceText, { signal: controller.signal, accounting: devAcc, ...(target.isPrivate ? { privateScope: target.scope } : {}) }),
      abort.aborted,
    ]);
    if (controller.signal.aborted) throw controller.signal.reason;
    HistoryDisplays.checkSnapshot(target.row(), target.records(), body, target.scope);
    assertDisplayOutputText(out.text);
    return { ...gate.before, text: out.text, translatorVersion: target.version };
  } finally {
    abort.cleanup();
    api._historyTranslationJobs.delete(job);
  }
}

/**
 * 处理 PUT/POST /api/profiles/:id/games/:gid/history/translations/:seq 写入或预览公开事件翻译。
 *
 * 契约与约定（公开与私密共用同一条实现，靠 `context` 区分作用域）：
 *   · 非预览（PUT）：落盘一条展示副本，成功 200 且响应体是写入后的快照；
 *   · 预览（POST /preview）：只调模型不落盘，成功 200 且响应体是「当前快照 + text + translatorVersion」；
 *   · 失败响应体恒为 `{ error, errorCode }`，`errorCode` 优先取错误自带值，
 *     否则把 `LLM_DEADLINE` 映射为 HISTORY_DISPLAY_TIMEOUT、其余映射为 HISTORY_DISPLAY_FAILED；
 *   · 状态码：错误自带 code 时用该 code，否则预览按 502、非预览按 500（预览失败是上游不可用，
 *     写入失败是服务端故障，两者语义不同，不得合并）。
 *
 * 参数处理：公开签名仍是 10 个位置参数
 * （api, req, res, pid, gid, seq, body, preview, allowLive, context），且这三个跨文件调用点
 * —— `routing/profile-games-dispatcher.js`、`api.js` 的 `profileHistoryDisplayWrite`、
 * `games/play/game-private-display-routes.js`——一个都不改。为满足参数上限，只把第 4 位起的
 * 7 个参数收进可变参数再按原顺序解构，位置契约逐位不变（第 9 位仍是 allowLive、第 10 位仍是 context）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {...*} rest 位置参数续段：依次为 pid、gid、seq、body、preview、allowLive、context
 * @returns {Promise<any>} 响应结果
 */
async function handleProfileHistoryDisplayWrite(api, req, res, ...rest) {
  const [pid, gid, seq, body, preview, allowLive = false, context = null] = rest;
  const target = resolveDisplayWriteTarget(api, pid, gid, seq, allowLive, context);
  try {
    if (!preview) {
      const out = await writeDisplayRecord(api, target, body);
      return api.json(res, 200, out);
    }
    return api.json(res, 200, await runDisplayTranslation(api, req, res, target, body));
  } catch (e) {
    // 失败响应体恒为 { error, errorCode }：errorCode 优先取错误自带值，
    // 否则把上游超时 LLM_DEADLINE 映射成 HISTORY_DISPLAY_TIMEOUT、其余映射成 HISTORY_DISPLAY_FAILED
    const status = e.errorCode ? api.statusOf(e, 500) : api.statusOf(e, preview ? 502 : 500);
    const errorCode = e.errorCode || (e.code === 'LLM_DEADLINE' ? 'HISTORY_DISPLAY_TIMEOUT' : 'HISTORY_DISPLAY_FAILED');
    return api.json(res, status, { error: errorCode, errorCode });
  }
}

/**
 * 构建档案私密历史事件展示层上下文。
 *
 * 授权判定（私密可见性的第一道门，语义不得放宽）：
 *   1. 构造时必须能读到本档案、本对局的私密源（令牌有效、对局已结束、来源指纹一致），否则 403；
 *   2. `row` 每次调用都**重新**校验管理会话并重取私密源——翻译期间会话被降权或来源被改，
 *      提交前的复核就会失败，不会用旧授权读到改动后的内容；
 *   3. `row` 只认本作用域可见的私密事件：命中 0 条或事件对该作用域不可见一律 404，
 *      因此「事件是否存在」不会经本函数泄露给未授权观察者。
 * 返回的作用域只来自租约本身，调用方无法通过参数自选观众视角。
 *
 * 参数处理：公开签名仍是 6 个位置参数（api, req, pid, gid, seq, token），为满足参数上限
 * 只把后两位收进可变参数再解构，位置契约在本文件内部保持一致。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {...*} rest 位置参数续段：依次为 seq（事件游标）、token（身份授权令牌）
 * @returns {object} 上下文配置
 */
function getPrivateHistoryDisplayContext(api, req, pid, ...rest) {
  const [gid, seq, token] = rest;
  const source = api._privateHistorySource(pid, gid, token);
  const scope = source.scope;
  // 行解析器：每次调用都重新校验管理会话并重取私密源，防止授权在翻译期间被撤销后仍可读
  const row = () => {
    if (!api.auth.isManagement(req)) throw HistoryDisplays.fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    const curSource = api._privateHistorySource(pid, gid, token);
    if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    // 事件游标必须唯一命中：同一 seq 出现多条即无法判定译文归属，按 409 拒绝
    const matches = curSource.events.filter((e) => e?.seq === seq);
    if (matches.length > 1) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
    if (!matches.length || !PrivateDisplays.isPrivateDisplayEvent(matches[0], scope)) {
      throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
    }
    return PrivateDisplays.projectPrivateDisplayRow(matches[0], curSource.game, true, scope);
  };
  return { pid, gid, scope, row, store: api.privateDisplays };
}

/**
 * 处理 GET /api/profiles/:pid/games/:gid/history/private/translations/:seq 获取私密事件翻译快照。
 *
 * 契约与约定：
 *   · 授权判定完全由 `_privateHistorySource` 负责（令牌 + 已结束 + 来源指纹），本函数不放宽；
 *   · 只认本作用域可见的私密事件：公开事件与别的观众视角一律 404；
 *   · 此处 404 的错误码是 HISTORY_DISPLAY_SOURCE_NOT_FOUND，与本文件私密写入路径的
 *     HISTORY_DISPLAY_SOURCE_UNAVAILABLE **不同**，两者都是既有契约，不得统一；
 *   · 失败响应体恒为 `{ error, errorCode }`，状态码取错误自带 code。
 *
 * 参数处理：公开签名仍是 6 个位置参数（api, res, pid, gid, seq, token），为满足参数上限
 * 只把后三位收进可变参数再解构，位置契约与跨文件调用点完全不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {...*} rest 位置参数续段：依次为 gid、seq、token
 * @returns {Promise<any>|any} 响应结果
 */
function handleProfilePrivateHistoryDisplayGet(api, res, pid, ...rest) {
  const [gid, seq, token] = rest;
  try {
    const source = api._privateHistorySource(pid, gid, token);
    // 只按 seq 收集候选：可见性判定留给下一步，不在这里提前过滤以免改变 409/404 的判定顺序
    const matches = source.events.filter((e) => e?.seq === seq);
    if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    if (matches.length > 1) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
    if (!matches.length || !PrivateDisplays.isPrivateDisplayEvent(matches[0], source.scope)) {
      throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_NOT_FOUND');
    }
    const row = PrivateDisplays.projectPrivateDisplayRow(matches[0], source.game, true, source.scope);
    return api.json(
      res,
      200,
      HistoryDisplays.snapshot(row, api.privateDisplays.get(pid, gid)[source.scope] || {}, source.scope)
    );
  } catch (e) {
    // 失败响应体恒为 error + errorCode，状态码取错误自带 code（无则 500）
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

/**
 * 处理 PUT/POST /api/profiles/:pid/games/:gid/history/private/translations/:seq 写入或预览私密事件翻译。
 *
 * 授权判定（私密写入的入口，语义不得放宽）：
 *   · 先由 `getPrivateHistoryDisplayContext` 完成令牌 + 已结束 + 来源指纹的校验，失败 403；
 *   · 请求声明的 `viewerScope` 必须与租约作用域**完全一致**，否则 400 —— 不允许把译文挂到别的观众名下，
 *     也不允许用 god 令牌替某个座位写副本；
 *   · 之后整体交给公开实现，但固定传 `allowLive = false`（私密写入不接受进行中对局）并带上私密上下文。
 * 失败响应体恒为 `{ error, errorCode }`，状态码取错误自带 code。
 *
 * 参数处理：公开签名仍是 8 个位置参数（api, req, res, pid, gid, seq, body, preview），
 * 且跨文件调用点（dispatcher 与 `api.js` 的 `profilePrivateHistoryDisplayWrite`）一个都不改；
 * 为满足参数上限只把第 4 位起的 5 个参数收进可变参数再按原顺序解构，位置契约逐位不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {...*} rest 位置参数续段：依次为 pid、gid、seq、body、preview
 * @returns {Promise<any>} 响应结果
 */
async function handleProfilePrivateHistoryDisplayWrite(api, req, res, ...rest) {
  const [pid, gid, seq, body, preview] = rest;
  try {
    const context = getPrivateHistoryDisplayContext(api, req, pid, gid, seq, body?.token);
    if (body.viewerScope !== context.scope) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    return await handleProfileHistoryDisplayWrite(api, req, res, pid, gid, seq, body, preview, false, context);
  } catch (e) {
    // 失败响应体恒为 error + errorCode，状态码取错误自带 code（无则 500）
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

module.exports = {
  getHistoryDisplayRow,
  handleProfileHistoryDisplayGet,
  handleProfileHistoryDisplayWrite,
  getPrivateHistoryDisplayContext,
  handleProfilePrivateHistoryDisplayGet,
  handleProfilePrivateHistoryDisplayWrite,
};
