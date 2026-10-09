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
 * 提取公开历史单行投影事件
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件游标
 * @param {boolean} [allowLive=false] 是否允许进行中对局
 * @returns {object} 投影后的事件行
 */
function getHistoryDisplayRow(api, pid, gid, seq, allowLive = false) {
  const source = api._ownedPublicHistory(pid, gid, allowLive);
  const matches = source.events.filter((e) => PublicHistory.isPublicHistoryEvent(e) && Number(e.seq) === seq);
  if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
  if (!matches.length) throw HistoryDisplays.fail(404, 'HISTORY_DISPLAY_SOURCE_UNAVAILABLE');
  if (matches.length !== 1) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_SOURCE_AMBIGUOUS');
  return PublicHistory.projectPublicHistoryRow(matches[0], source.game, true);
}

/**
 * 处理 GET /api/profiles/:id/games/:gid/history/translations/:seq 获取公开事件翻译快照
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件序列号
 * @param {boolean} [allowLive=false] 是否允许进行中对局
 */
function handleProfileHistoryDisplayGet(api, res, pid, gid, seq, allowLive = false) {
  try {
    return api.json(
      res,
      200,
      HistoryDisplays.snapshot(getHistoryDisplayRow(api, pid, gid, seq, allowLive), api.historyDisplays.get(pid, gid))
    );
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.errorCode || e.message, ...(e.errorCode ? { errorCode: e.errorCode } : {}) });
  }
}

/**
 * 处理 PUT/POST /api/profiles/:id/games/:gid/history/translations/:seq 写入或预览公开事件翻译
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件序列号
 * @param {object} body 请求体数据
 * @param {boolean} preview 是否为纯预览
 * @param {boolean} [allowLive=false] 是否允许进行中对局
 * @param {object|null} [context=null] 注入的私有作用域上下文
 */
async function handleProfileHistoryDisplayWrite(api, req, res, pid, gid, seq, body, preview, allowLive = false, context = null) {
  let controller;
  let job;
  let disconnect;
  let timer;
  let abortListener;

  const row = context?.row || (() => getHistoryDisplayRow(api, pid, gid, seq, allowLive));
  const scope = context?.scope || HistoryDisplays.SCOPE;
  const store = context?.store || api.historyDisplays;
  const records = () => (context ? store.get(pid, gid)[scope] || {} : store.get(pid, gid));
  const version = context ? PrivateDisplays.VERSION : HistoryDisplays.VERSION;

  try {
    if (!preview) {
      const out = await api.profiles._serialize(() =>
        store.put({ profileId: pid, gameId: gid, scope, resolveRow: row, request: body })
      );
      const entry = api.games.get(gid);
      if (entry?.ownerProfileId === pid) {
        if (context) {
          if (!entry._privateDisplayRevisions) entry._privateDisplayRevisions = {};
          entry._privateDisplayRevisions[scope] = (entry._privateDisplayRevisions[scope] || 0) + 1;
        } else {
          entry._publicDisplayRevision = (entry._publicDisplayRevision || 0) + 1;
        }
      }
      return api.json(res, 200, out);
    }

    if (body.confirmPaid !== true) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_CONSENT_REQUIRED');
    const before = HistoryDisplays.checkSnapshot(row(), records(), body, scope);
    if (before.sourceText.length > HISTORY_MAX_SOURCE) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_SOURCE_TOO_LONG');
    const cfg = api.aiConfig();
    if (!parseApiKeys(cfg).length || !cfg.model) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_MODEL_REQUIRED');
    if (!api.keyBindingValid()) throw HistoryDisplays.fail(400, 'MODEL_BINDING_INVALID');

    job = scope + ':' + pid + ':' + gid + ':' + seq;
    if (api._historyTranslationJobs.has(job)) throw HistoryDisplays.fail(409, 'HISTORY_DISPLAY_BUSY');
    if (!checkRateAllow(api._rateBuckets, req, 'history-translation', 6, 60000, { includeLoopback: true })) {
      throw HistoryDisplays.fail(429, 'HISTORY_DISPLAY_RATE_LIMITED');
    }
    api._historyTranslationJobs.add(job);
    controller = new AbortController();
    disconnect = () => {
      if (!res.writableEnded) controller.abort(HistoryDisplays.fail(409, 'HISTORY_DISPLAY_CANCELLED'));
    };
    res.on('close', disconnect);
    timer = setTimeout(() => controller.abort(HistoryDisplays.fail(504, 'HISTORY_DISPLAY_TIMEOUT')), HISTORY_PREVIEW_MS);
    const aborted = new Promise((_, reject) => {
      abortListener = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    const translator = context ? api._privateTranslator : api._historyTranslator;
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'translation',
      model: cfg.model,
      inMatch: false,
    });
    const out = await Promise.race([
      translator(cfg, before.sourceText, { signal: controller.signal, accounting: devAcc, ...(context ? { privateScope: scope } : {}) }),
      aborted,
    ]);
    if (controller.signal.aborted) throw controller.signal.reason;
    HistoryDisplays.checkSnapshot(row(), records(), body, scope);
    try {
      HistoryDisplays.validText(out.text);
      if (/```/u.test(out.text)) throw Error('Code fence');
    } catch (_) {
      throw HistoryDisplays.fail(502, 'HISTORY_DISPLAY_OUTPUT_INVALID');
    }
    return api.json(res, 200, { ...before, text: out.text, translatorVersion: version });
  } catch (e) {
    const status = e.errorCode ? api.statusOf(e, 500) : api.statusOf(e, preview ? 502 : 500);
    const errorCode = e.errorCode || (e.code === 'LLM_DEADLINE' ? 'HISTORY_DISPLAY_TIMEOUT' : 'HISTORY_DISPLAY_FAILED');
    return api.json(res, status, { error: errorCode, errorCode });
  } finally {
    clearTimeout(timer);
    if (disconnect) res.off('close', disconnect);
    if (abortListener) controller.signal.removeEventListener('abort', abortListener);
    if (controller) api._historyTranslationJobs.delete(job);
  }
}

/**
 * 构建档案私密历史事件展示层上下文
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件序列号
 * @param {string} token 身份授权令牌
 * @returns {object} 上下文配置
 */
function getPrivateHistoryDisplayContext(api, req, pid, gid, seq, token) {
  const source = api._privateHistorySource(pid, gid, token);
  const scope = source.scope;
  const row = () => {
    if (!api.auth.isManagement(req)) throw HistoryDisplays.fail(403, 'HISTORY_PRIVATE_ACCESS_REQUIRED');
    const curSource = api._privateHistorySource(pid, gid, token);
    if (!HistoryDisplays.seqOk(seq)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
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
 * 处理 GET /api/profiles/:pid/games/:gid/history/private/translations/:seq 获取私密事件翻译快照
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件序列号
 * @param {string} token 授权令牌
 */
function handleProfilePrivateHistoryDisplayGet(api, res, pid, gid, seq, token) {
  try {
    const source = api._privateHistorySource(pid, gid, token);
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
    return api.json(res, api.statusOf(e), { error: e.errorCode || e.message, errorCode: e.errorCode });
  }
}

/**
 * 处理 PUT/POST /api/profiles/:pid/games/:gid/history/private/translations/:seq 写入或预览私密事件翻译
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {string} gid 对局 ID
 * @param {number} seq 事件序列号
 * @param {object} body 请求体数据
 * @param {boolean} preview 是否为纯预览
 */
async function handleProfilePrivateHistoryDisplayWrite(api, req, res, pid, gid, seq, body, preview) {
  try {
    const context = getPrivateHistoryDisplayContext(api, req, pid, gid, seq, body?.token);
    if (body.viewerScope !== context.scope) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    return await handleProfileHistoryDisplayWrite(api, req, res, pid, gid, seq, body, preview, false, context);
  } catch (e) {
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
