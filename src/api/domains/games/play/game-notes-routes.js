/**
 * @file game-notes-routes.js - 对局内玩家私人笔记标注与翻译路由
 * @description 处理 GET/PUT/DELETE /api/games/:id/annotations 与 /annotations/translation/* 端点。
 */
'use strict';

const NoteTranslation = require('../../../../annotations/note-translations');
const { parseApiKeys } = require('../../../../platform/config/config');
const { accountingForDevice } = require('../../../../ai/accounting/device/device-ledger');
const { checkRateAllow } = require('../../../transport/rate-limiter');
const { denyManagement } = require('../../configuration/system-routes');

/**
 * 校验玩家或上帝令牌对该对局私人笔记的访问权
 *
 * 约定：管理会话（本机/已配对的局域网管理身份）直接放行；否则令牌必须与该局的玩家令牌或
 * 上帝令牌**完全相等**，缺令牌一律判否。取令牌顺序为"先 query 再 body"，两者都没有时判否。
 *
 * 参数约定：第 4/5 位（query、body）是跨文件调用点（game-route-dispatcher）按位置传入的，
 * 不允许改动调用方，故用可变参数接住后按默认值语义还原——缺省即 null，与旧签名的默认参数等价。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[query=null] 查询参数；[body=null] 请求体
 * @returns {boolean} 是否具备访问权限
 */
function checkAnnotationAccess(api, req, entry, ...rest) {
  const [query = null, body = null] = rest;
  if (api.auth.isManagement(req)) return true;
  const token = (query && query.get('token')) || (body && body.token);
  if (!token) return false;
  return token === entry.tokens.player || token === entry.tokens.god;
}

/**
 * 把请求体适配成 URLSearchParams 风格的只读查询视图
 *
 * 用途：标注写入（PUT）的令牌来自请求体，而读取/删除的令牌来自 query，两者要共用
 * checkAnnotationAccess 的同一条判定路径。约定：调用方只以 'token' 取值，
 * 因此实现忽略键名、恒返回请求体里的 token（与旧实现的等价写法一致）；只读、无副作用。
 *
 * @param {object} body 请求体
 * @returns {{ get: () => any }} 只暴露 get 的查询视图
 */
function bodyAsQuery(body) {
  // 单行箭头回调：键名不参与判定，恒取请求体 token
  return { get: () => body.token };
}

/**
 * 封装标注统一响应格式
 *
 * 响应体固定三字段且顺序不变：annotations（完整标注文档）、revision（文档修订号）、
 * noteDisplays（按座位投影的展示译文映射，供前端直接渲染）。本函数只做投影，不改文档。
 *
 * @param {object} doc 标注文档
 * @returns {object} 包含 annotations, revision 与 noteDisplays 的结构
 */
function formatAnnotationResponse(doc) {
  return {
    annotations: doc,
    revision: doc.revision,
    noteDisplays: NoteTranslation.displayMap(doc),
  };
}

/**
 * 判断座位号文本是否合法（1 至 3 位纯数字）
 *
 * 约定：只判形态，不查该座位在对局里是否存在；null/undefined/空串按非法处理
 * （与旧实现 `!/^[0-9]{1,3}$/.test(String(seat || ''))` 等价，含前导零如 '007' 也算合法）。
 *
 * @param {string|null} seat 座位号文本
 * @returns {boolean} 形态是否合法
 */
function isSeatNumber(seat) {
  return /^[0-9]{1,3}$/.test(String(seat || ''));
}

/**
 * 判断某座位号是否属于该对局的玩家列表
 *
 * 约定：直接读 game.players 做逐座位比对，只认玩家列表里出现过的座位号；
 * players 缺失时按原样抛错（不吞异常、不做兜底），调用方均在 try 块内调用，
 * 异常会被归一成失败响应，因此不会把"没有该座位"与"读不到座位表"混为一谈。
 *
 * @param {object} game 对局实例
 * @param {number} seat 座位号
 * @returns {boolean} 是否存在该座位
 */
function isSeatOfGame(game, seat) {
  // 单行箭头回调：逐个比对玩家列表里的座位号
  return game.players.some((p) => p.seat === seat);
}

/**
 * 处理 GET /api/games/:id/annotations 读取私人笔记
 *
 * 拒绝顺序：访问权（403）→ 归属档案（404，旧局/观战局没有 ownerProfileId）。
 * 通过后按 strict 模式读取标注文档（缺失即由存储层抛错，不返回空壳文档），
 * 响应体为 formatAnnotationResponse 的三字段结构。本端点只读，不推进修订号。
 * 第 4/5 位参数由跨文件调用点按位置传入，签名与旧实现保持一致（见 checkAnnotationAccess 说明）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[query] 查询参数；[req] HTTP 请求对象
 * @returns {void} 无返回值（响应已由 api.json 写出）
 */
function handleGameAnnotationsGet(api, res, entry, ...rest) {
  const [query, req] = rest;
  if (!checkAnnotationAccess(api, req, entry, query)) return api.json(res, 403, { error: 'token 无效' });
  const pid = entry.ownerProfileId;
  if (!pid) return api.json(res, 404, { error: '该对局没有归属档案（旧局/观战局）' });
  const doc = api.annotations.get(pid, entry.game.id, { strict: true });
  return api.json(res, 200, formatAnnotationResponse(doc));
}

/**
 * 处理 PUT /api/games/:id/annotations 提交全量或局部笔记修改
 *
 * 载荷约定：expectedRevision 是乐观锁，与当前修订号不一致即 409 且**不落盘**；
 * seats 省略时按空对象提交（即只推进修订号、不改座位内容）；令牌来自请求体。
 * 失败语义：冲突类错误（code 409 或 AnnotationConflict）统一回 409 且响应体带 code: 409，
 * 其余错误按自带状态码返回；本端点不返回部分成功。
 * 第 4/5 位参数由跨文件调用点按位置传入，签名与旧实现保持一致（见 checkAnnotationAccess 说明）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[req] HTTP 请求对象；[body] 请求体（含 expectedRevision, seats, token）
 * @returns {Promise<void>} 无返回值（响应已由 api.json 写出）
 */
async function handleGameAnnotationsPut(api, res, entry, ...rest) {
  const [req, body] = rest;
  if (!checkAnnotationAccess(api, req, entry, bodyAsQuery(body))) {
    return api.json(res, 403, { error: 'token 无效' });
  }
  const pid = entry.ownerProfileId;
  if (!pid) return api.json(res, 404, { error: '该对局没有归属档案' });
  try {
    const doc = await api.annotations.put({
      profileId: pid,
      gameId: entry.game.id,
      expectedRevision: body.expectedRevision,
      seats: body.seats || {},
    });
    return api.json(res, 200, formatAnnotationResponse(doc));
  } catch (e) {
    // 冲突归一：修订号不匹配（AnnotationConflict 或 code 409）统一回 409 并带 code 字段
    if (e.code === 409 || e.name === 'AnnotationConflict') {
      return api.json(res, 409, { error: e.message, code: 409 });
    }
    return api.json(res, api.statusOf(e), { error: e.message });
  }
}

/**
 * 处理 DELETE /api/games/:id/annotations 清除指定座位的笔记
 *
 * 载荷约定：seat 必须是 1 至 3 位纯数字文本（只判形态，不查该座位是否存在），否则 400；
 * expectedRevision 缺省时按 undefined 提交（由存储层决定是否放宽），提供时转成数值。
 * 失败语义：冲突类错误（AnnotationConflict 或 code 409）统一回 409 且响应体带 code: 409，
 * 其余按自带状态码返回。成功回 200 与三字段标注响应。
 * 第 4/5 位参数由跨文件调用点按位置传入，签名与旧实现保持一致（见 checkAnnotationAccess 说明）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[req] HTTP 请求对象；[query] 查询参数（含 seat, expectedRevision, token）
 * @returns {Promise<void>} 无返回值（响应已由 api.json 写出）
 */
async function handleGameAnnotationDelete(api, res, entry, ...rest) {
  const [req, query] = rest;
  if (!checkAnnotationAccess(api, req, entry, query)) return api.json(res, 403, { error: 'token 无效' });
  const pid = entry.ownerProfileId;
  if (!pid) return api.json(res, 404, { error: '该对局没有归属档案' });
  const seat = query.get('seat');
  if (!isSeatNumber(seat)) return api.json(res, 400, { error: 'seat 必须是数字座位号' });
  const rev = query.get('expectedRevision');
  try {
    const doc = await api.annotations.clearSeat({
      profileId: pid,
      gameId: entry.game.id,
      seat: Number(seat),
      expectedRevision: rev === null ? undefined : Number(rev),
    });
    return api.json(res, 200, formatAnnotationResponse(doc));
  } catch (e) {
    // 冲突归一：与 PUT 同一语义——修订号不匹配回 409 并带 code 字段
    if (e.name === 'AnnotationConflict' || e.code === 409) return api.json(res, 409, { error: e.message, code: 409 });
    return api.json(res, api.statusOf(e), { error: e.message });
  }
}

/**
 * 处理 PUT /api/games/:id/annotations/translation 保存笔记的人工或已确认翻译
 *
 * 载荷校验：targetLocale 必须等于 NoteTranslation.TARGET（en-US），seat 必须是本局真实存在的座位，
 * 任一不满足即 400 NOTE_TRANSLATION_REQUEST_INVALID 且不落盘；令牌来自请求体。
 * 失败语义：错误按自带状态码返回（校验 400、修订冲突 409、损坏存档 500），
 * 响应体固定带 error 与 errorCode 两个字段（errorCode 可能为 undefined，字段本身仍在）。
 * 第 4/5 位参数由跨文件调用点按位置传入，签名与旧实现保持一致（见 checkAnnotationAccess 说明）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[req] HTTP 请求对象；[body] 请求体
 * @returns {Promise<void>} 无返回值（响应已由 api.json 写出）
 */
async function handleGameNoteTranslationPut(api, res, entry, ...rest) {
  const [req, body] = rest;
  if (!checkAnnotationAccess(api, req, entry, null, body)) return api.json(res, 403, { error: 'token 无效' });
  if (!entry.ownerProfileId) return api.json(res, 404, { error: '该对局没有归属档案' });
  try {
    if (body.targetLocale !== NoteTranslation.TARGET || !isSeatOfGame(entry.game, body.seat)) {
      throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_REQUEST_INVALID');
    }
    const doc = await api.annotations.putNoteTranslation({
      profileId: entry.ownerProfileId,
      gameId: entry.game.id,
      seat: body.seat,
      sourceHash: body.sourceHash,
      expectedRevision: body.expectedRevision,
      text: body.text,
    });
    return api.json(res, 200, formatAnnotationResponse(doc));
  } catch (e) {
    // 失败归一：状态码一律由错误自带的 code 决定，不做兜底改写
    return api.json(res, api.statusOf(e), { error: e.message, errorCode: e.errorCode });
  }
}

/**
 * 解析并校验机器翻译预览请求
 *
 * 校验顺序与拒绝语义（含状态码与错误码）与旧实现逐条一致：
 * 付费确认（400 CONSENT_REQUIRED）→ 目标语言与座位（400 REQUEST_INVALID）
 * → 笔记快照（sourceHash/expectedRevision 乐观锁，冲突由 checkSnapshot 抛 409）
 * → 模型与密钥绑定（400 MODEL_REQUIRED / 400 MODEL_BINDING_INVALID）。
 * 任一步失败都抛 NoteTranslation 业务错误，由调用方归一成响应；本函数不改任何对局状态、不占并发槽。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} entry 对局实体 Entry
 * @param {object} body 请求体
 * @returns {{ cfg: object, before: object }} 模型配置与提交前快照
 */
function resolvePreviewRequest(api, entry, body) {
  if (body.confirmPaid !== true) throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_CONSENT_REQUIRED');
  if (body.targetLocale !== NoteTranslation.TARGET || !isSeatOfGame(entry.game, body.seat)) {
    throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_REQUEST_INVALID');
  }
  const before = NoteTranslation.checkSnapshot(
    api.annotations.get(entry.ownerProfileId, entry.game.id, { strict: true }),
    body.seat,
    body.sourceHash,
    body.expectedRevision
  );
  const cfg = api.aiConfig();
  if (!parseApiKeys(cfg).length || !cfg.model) throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_MODEL_REQUIRED');
  if (!api.keyBindingValid()) throw NoteTranslation.fail(400, 'MODEL_BINDING_INVALID');
  return { cfg, before };
}

/**
 * 占用该座位的翻译任务并发槽并挂好断连中止回调
 *
 * 并发约定：同一 `profileId:gameId:seat` 同时只允许一个在飞的预览任务，重复提交直接
 * 409 NOTE_TRANSLATION_BUSY 且**不覆盖**已有任务的槽位；限流按 note-translation 桶
 * 每 60 秒 6 次（本机回环同样计数），超限 429。占槽成功后才注册 close 监听：
 * 客户端提前断开时中止上游请求，避免白跑一次付费调用。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} job 任务键（profileId:gameId:seat）
 * @returns {{ controller: AbortController, disconnect: Function }} 中止控制器与断连回调
 */
function beginPreviewJob(api, req, res, job) {
  if (api._noteTranslationJobs.has(job)) throw NoteTranslation.fail(409, 'NOTE_TRANSLATION_BUSY');
  if (!checkRateAllow(api._rateBuckets, req, 'note-translation', 6, 60000, { includeLoopback: true })) {
    throw NoteTranslation.fail(429, 'NOTE_TRANSLATION_RATE_LIMITED');
  }
  api._noteTranslationJobs.add(job);
  const controller = new AbortController();
  // 单行箭头回调：仅在响应尚未结束时中止，已写完的响应不重复中止
  const disconnect = () => { if (!res.writableEnded) controller.abort(); };
  if (res.on) res.on('close', disconnect);
  return { controller, disconnect };
}

/**
 * 释放预览任务的并发槽与断连监听
 *
 * 约定：只有真正占槽成功的调用才需要释放——state 为空表示未占槽（校验失败或任务忙），
 * 直接返回，绝不误删他人占用的槽位；先摘 close 监听再删槽，保证断连回调不会在任务结束后再触发。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} job 任务键（profileId:gameId:seat）
 * @param {{controller: AbortController, disconnect: Function}|undefined} state 占槽结果
 */
function releasePreviewJob(api, res, job, state) {
  if (!state) return;
  if (state.disconnect && res.off) res.off('close', state.disconnect);
  if (state.controller) api._noteTranslationJobs.delete(job);
}

/**
 * 校验模型输出的正文可用性
 *
 * 约定：正文必须是合法英文展示文本（按 NoteTranslation.validText 的口径：非空、不超长、
 * 无汉字、无控制字符）；任何校验失败都统一改写成 502 NOTE_TRANSLATION_OUTPUT_INVALID，
 * 不把内部校验细节泄露到响应里，也不落盘。
 *
 * @param {object} preview 翻译器返回结果（含 text）
 * @returns {void} 校验通过无返回值
 */
function assertPreviewTextUsable(preview) {
  try {
    NoteTranslation.validText(preview.text);
  } catch (_) {
    // 输出校验失败：统一按 502 输出无效上报，不区分具体违规原因
    throw NoteTranslation.fail(502, 'NOTE_TRANSLATION_OUTPUT_INVALID');
  }
}

/**
 * 组装预览成功响应体
 *
 * 字段与顺序固定：text、translatorVersion、sourceHash、expectedRevision、targetLocale。
 * 其中 sourceHash 取**生成后重新校验**得到的最新值（保证与 expectedRevision 同属一版），
 * expectedRevision 回显请求值——预览不提交任何东西，因此不推进修订号。
 *
 * @param {object} preview 翻译器返回结果（含 text）
 * @param {object} latest 生成后重新校验得到的最新快照
 * @param {object} body 请求体
 * @returns {object} 预览响应体
 */
function buildPreviewResponse(preview, latest, body) {
  return {
    text: preview.text,
    translatorVersion: NoteTranslation.VERSION,
    sourceHash: latest.sourceHash,
    expectedRevision: body.expectedRevision,
    targetLocale: NoteTranslation.TARGET,
  };
}

/**
 * 把预览过程中的异常映射成对外的状态码与响应体
 *
 * 失败语义：带 errorCode 的业务错误按错误自带的 code 回状态码；上游模型超时
 * （code 为 LLM_DEADLINE）归一成 NOTE_TRANSLATION_TIMEOUT；其余未分类失败统一 502
 * NOTE_TRANSLATION_FAILED。响应体固定 error 与 errorCode 同值、字段顺序不变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {Error} e 捕获到的异常
 * @returns {{ status: number, body: object }} 状态码与响应体
 */
function previewErrorResponse(api, e) {
  const errorCode =
    e.errorCode || (e.code === 'LLM_DEADLINE' ? 'NOTE_TRANSLATION_TIMEOUT' : 'NOTE_TRANSLATION_FAILED');
  return { status: e.errorCode ? api.statusOf(e) : 502, body: { error: errorCode, errorCode } };
}

/**
 * 处理 POST /api/games/:id/annotations/translation/preview 预览笔记机器翻译
 *
 * 权限与顺序约定：先判标注访问权（403），再要求管理会话（否则 401 配对提示），最后判归属档案（404）。
 * 幂等与并发约定：本端点**只预览不提交**——不写标注、不改对局、不推进修订号；同一座位同一时刻
 * 只允许一个在飞任务，重复提交 409 BUSY 且不影响已在飞的任务；模型返回后会重新校验快照，
 * 原文或人工译文在此期间变化则 409（SOURCE_CHANGED / CHANGED）；客户端断开则中止上游调用并
 * 按 409 CANCELLED 上报。无论成功失败，占用的并发槽与断连监听都在 finally 释放。
 * 第 4/5 位参数由跨文件调用点按位置传入，签名与旧实现保持一致（见 checkAnnotationAccess 说明）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {...any} rest 位置参数：[req] HTTP 请求对象；[body] 请求体
 * @returns {Promise<void>} 无返回值（响应已由 api.json 写出）
 */
async function handleGameNoteTranslationPreview(api, res, entry, ...rest) {
  const [req, body] = rest;
  if (!checkAnnotationAccess(api, req, entry, null, body)) return api.json(res, 403, { error: 'token 无效' });
  if (!api.auth.isManagement(req)) return denyManagement(api, res);
  if (!entry.ownerProfileId) return api.json(res, 404, { error: '该对局没有归属档案' });
  const pid = entry.ownerProfileId;
  const gid = entry.game.id;
  let job;
  let state;
  try {
    const { cfg, before } = resolvePreviewRequest(api, entry, body);
    job = `${pid}:${gid}:${body.seat}`;
    state = beginPreviewJob(api, req, res, job);
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'translation',
      model: cfg.model,
      inMatch: false,
    });
    const preview = await api._noteTranslator(cfg, before.sourceNote, { signal: state.controller.signal, accounting: devAcc });
    if (state.controller.signal.aborted) throw NoteTranslation.fail(409, 'NOTE_TRANSLATION_CANCELLED');
    const latest = NoteTranslation.checkSnapshot(
      api.annotations.get(pid, gid, { strict: true }),
      body.seat,
      body.sourceHash,
      body.expectedRevision
    );
    assertPreviewTextUsable(preview);
    return api.json(res, 200, buildPreviewResponse(preview, latest, body));
  } catch (e) {
    // 失败归一：状态码与错误码映射见 previewErrorResponse，本分支不落盘
    const mapped = previewErrorResponse(api, e);
    return api.json(res, mapped.status, mapped.body);
  } finally {
    releasePreviewJob(api, res, job, state);
  }
}

module.exports = {
  checkAnnotationAccess,
  formatAnnotationResponse,
  handleGameAnnotationsGet,
  handleGameAnnotationsPut,
  handleGameAnnotationDelete,
  handleGameNoteTranslationPut,
  handleGameNoteTranslationPreview,
};
