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
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams|{ get: (k:string) => any }|null} [query=null] 查询参数
 * @param {object|null} [body=null] 请求体数据
 * @returns {boolean} 是否具备访问权限
 */
function checkAnnotationAccess(api, req, entry, query = null, body = null) {
  if (api.auth.isManagement(req)) return true;
  const token = (query && query.get('token')) || (body && body.token);
  if (!token) return false;
  return token === entry.tokens.player || token === entry.tokens.god;
}

/**
 * 封装标注统一响应格式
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
 * 处理 GET /api/games/:id/annotations 读取私人笔记
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {URLSearchParams} query 查询参数
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 */
function handleGameAnnotationsGet(api, res, entry, query, req) {
  if (!checkAnnotationAccess(api, req, entry, query)) return api.json(res, 403, { error: 'token 无效' });
  const pid = entry.ownerProfileId;
  if (!pid) return api.json(res, 404, { error: '该对局没有归属档案（旧局/观战局）' });
  const doc = api.annotations.get(pid, entry.game.id, { strict: true });
  return api.json(res, 200, formatAnnotationResponse(doc));
}

/**
 * 处理 PUT /api/games/:id/annotations 提交全量或局部笔记修改
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {object} body 请求体（含 expectedRevision, seats, token）
 */
async function handleGameAnnotationsPut(api, res, entry, req, body) {
  if (!checkAnnotationAccess(api, req, entry, { get: () => body.token })) {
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
    if (e.code === 409 || e.name === 'AnnotationConflict') {
      return api.json(res, 409, { error: e.message, code: 409 });
    }
    return api.json(res, api.statusOf(e), { error: e.message });
  }
}

/**
 * 处理 DELETE /api/games/:id/annotations 清除指定座位的笔记
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {URLSearchParams} query 查询参数（含 seat, expectedRevision, token）
 */
async function handleGameAnnotationDelete(api, res, entry, req, query) {
  if (!checkAnnotationAccess(api, req, entry, query)) return api.json(res, 403, { error: 'token 无效' });
  const pid = entry.ownerProfileId;
  if (!pid) return api.json(res, 404, { error: '该对局没有归属档案' });
  const seat = query.get('seat');
  if (!/^[0-9]{1,3}$/.test(String(seat || ''))) return api.json(res, 400, { error: 'seat 必须是数字座位号' });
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
    if (e.name === 'AnnotationConflict' || e.code === 409) return api.json(res, 409, { error: e.message, code: 409 });
    return api.json(res, api.statusOf(e), { error: e.message });
  }
}

/**
 * 处理 PUT /api/games/:id/annotations/translation 保存笔记的人工或已确认翻译
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {object} body 请求体
 */
async function handleGameNoteTranslationPut(api, res, entry, req, body) {
  if (!checkAnnotationAccess(api, req, entry, null, body)) return api.json(res, 403, { error: 'token 无效' });
  if (!entry.ownerProfileId) return api.json(res, 404, { error: '该对局没有归属档案' });
  try {
    if (body.targetLocale !== NoteTranslation.TARGET || !entry.game.players.some((p) => p.seat === body.seat)) {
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
    return api.json(res, api.statusOf(e), { error: e.message, errorCode: e.errorCode });
  }
}

/**
 * 处理 POST /api/games/:id/annotations/translation/preview 预览笔记机器翻译
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} entry 对局实体 Entry
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {object} body 请求体
 */
async function handleGameNoteTranslationPreview(api, res, entry, req, body) {
  if (!checkAnnotationAccess(api, req, entry, null, body)) return api.json(res, 403, { error: 'token 无效' });
  if (!api.auth.isManagement(req)) return denyManagement(api, res);
  if (!entry.ownerProfileId) return api.json(res, 404, { error: '该对局没有归属档案' });
  const pid = entry.ownerProfileId;
  const gid = entry.game.id;
  let job;
  let controller;
  let disconnect;

  try {
    if (body.confirmPaid !== true) throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_CONSENT_REQUIRED');
    if (body.targetLocale !== NoteTranslation.TARGET || !entry.game.players.some((p) => p.seat === body.seat)) {
      throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_REQUEST_INVALID');
    }
    const before = NoteTranslation.checkSnapshot(
      api.annotations.get(pid, gid, { strict: true }),
      body.seat,
      body.sourceHash,
      body.expectedRevision
    );
    const cfg = api.aiConfig();
    if (!parseApiKeys(cfg).length || !cfg.model) throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_MODEL_REQUIRED');
    if (!api.keyBindingValid()) throw NoteTranslation.fail(400, 'MODEL_BINDING_INVALID');
    job = `${pid}:${gid}:${body.seat}`;
    if (api._noteTranslationJobs.has(job)) throw NoteTranslation.fail(409, 'NOTE_TRANSLATION_BUSY');
    if (!checkRateAllow(api._rateBuckets, req, 'note-translation', 6, 60000, { includeLoopback: true })) {
      throw NoteTranslation.fail(429, 'NOTE_TRANSLATION_RATE_LIMITED');
    }
    api._noteTranslationJobs.add(job);
    controller = new AbortController();
    disconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    if (res.on) res.on('close', disconnect);
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'translation',
      model: cfg.model,
      inMatch: false,
    });
    const preview = await api._noteTranslator(cfg, before.sourceNote, { signal: controller.signal, accounting: devAcc });
    if (controller.signal.aborted) throw NoteTranslation.fail(409, 'NOTE_TRANSLATION_CANCELLED');
    const latest = NoteTranslation.checkSnapshot(
      api.annotations.get(pid, gid, { strict: true }),
      body.seat,
      body.sourceHash,
      body.expectedRevision
    );
    try {
      NoteTranslation.validText(preview.text);
    } catch (_) {
      throw NoteTranslation.fail(502, 'NOTE_TRANSLATION_OUTPUT_INVALID');
    }
    return api.json(res, 200, {
      text: preview.text,
      translatorVersion: NoteTranslation.VERSION,
      sourceHash: latest.sourceHash,
      expectedRevision: body.expectedRevision,
      targetLocale: NoteTranslation.TARGET,
    });
  } catch (e) {
    const errorCode =
      e.errorCode || (e.code === 'LLM_DEADLINE' ? 'NOTE_TRANSLATION_TIMEOUT' : 'NOTE_TRANSLATION_FAILED');
    return api.json(res, e.errorCode ? api.statusOf(e) : 502, { error: errorCode, errorCode });
  } finally {
    if (disconnect && res.off) res.off('close', disconnect);
    if (controller) api._noteTranslationJobs.delete(job);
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
