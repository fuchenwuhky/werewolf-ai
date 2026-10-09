/**
 * @file translation-routes.js - 批量对局事件历史翻译路由
 * @description 处理 POST /api/translations/batch, GET/POST /api/translations/batch/:id 等批量翻译生命周期端点。
 */
'use strict';

const crypto = require('crypto');
const { isTrustedOrigin } = require('../../../platform/security/auth');
const { isValidId } = require('../../../profiles/catalog/store');
const { accountingForDevice } = require('../../../ai/accounting/device/device-ledger');
const HistoryDisplays = require('../../../profiles/display/history-displays');
const PrivateDisplays = require('../../../profiles/display/private-displays');
const { denyManagement } = require('../configuration/system-routes');

/**
 * 收集待翻译的任务队列
 *
 * @param {object[]} events 待处理的事件列表
 * @param {boolean} isPrivate 是否属于私有视角
 * @param {string} scope 视角作用域
 * @param {object} existingRecords 已存在的翻译记录
 * @returns {object[]} 待翻译的任务项列表
 */
function collectTranslationTasks(events, isPrivate, scope, existingRecords) {
  const tasks = [];
  for (const e of events) {
    if (!e || !e.seq) continue;
    const seq = Number(e.seq);
    const row = isPrivate
      ? PrivateDisplays.projectPrivateDisplayRow(e, null, true, scope)
      : HistoryDisplays.applyDisplay(
          {
            seq,
            text: e.text || e.content || '',
            presentation: { sourceHash: e.sourceHash || '', sourceEventHash: e.sourceEventHash || '' },
          },
          existingRecords,
          scope
        );
    const display = HistoryDisplays.snapshot(row, existingRecords, scope);
    if (display.status === 'missing' || display.status === 'stale') {
      tasks.push({
        id: String(seq),
        seq,
        text: row.sourceText || row.text,
        sourceHash: display.sourceHash,
        sourceEventHash: display.sourceEventHash,
        expectedRevision: display.translation?.revision || 0,
        scope,
        isPrivate,
      });
    }
  }
  return tasks;
}

/**
 * 处理 POST /api/translations/batch 启动批量翻译任务
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} [body={}] 请求体负载
 */
async function handleBatchTranslationStart(api, req, res, body = {}) {
  try {
    const pid = body.profileId;
    const gid = body.gameId;
    const scope = body.scope || 'owner-public-display';
    const maxRequests = Math.max(1, Math.min(Number(body.maxRequests) || 10, 50));
    if (!isValidId(pid)) return api.json(res, 400, { error: 'Invalid profileId' });
    const profile = api.profiles.get(pid);
    if (!profile || profile.archivedAt) return api.json(res, 404, { error: 'Profile not found' });

    const isPrivate = scope !== 'owner-public-display';
    let events = [];
    const entry = api.games.get(gid);
    if (entry && entry.game) {
      events = isPrivate
        ? entry.game.visibleEvents(scope, 0)
        : entry.game.events.filter((e) => HistoryDisplays.isPublicHistoryEvent(e));
    } else {
      const archived = api.profiles.getGame(pid, gid);
      if (archived && archived.events) {
        events = isPrivate
          ? archived.events.filter((e) => PrivateDisplays.isPrivateDisplayEvent(e, scope))
          : archived.events.filter((e) => HistoryDisplays.isPublicHistoryEvent(e));
      }
    }

    const existingRecords = isPrivate
      ? api.privateDisplays.get(pid, gid)[scope] || {}
      : api.historyDisplays.get(pid, gid);

    const tasks = collectTranslationTasks(events, isPrivate, scope, existingRecords);
    const jobId = crypto.randomUUID();
    const cfg = api.aiConfig();

    void api.batchTranslation.runJob({
      jobId,
      tasks,
      maxRequests,
      translator: async (task, { signal }) => {
        const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
          category: 'translation',
          model: cfg.model,
          inMatch: false,
        });
        const translator = task.isPrivate ? api._privateTranslator : api._historyTranslator;
        const out = await translator(cfg, task.text, {
          signal,
          accounting: devAcc,
          ...(task.isPrivate ? { privateScope: task.scope } : {}),
        });
        const record = {
          seq: task.seq,
          targetLocale: 'en-US',
          viewerScope: task.isPrivate ? task.scope : 'owner-public-display',
          sourceHash: task.sourceHash,
          sourceEventHash: task.sourceEventHash,
          text: out.text,
          revision: (task.expectedRevision || 0) + 1,
          editedByUser: true,
          translatorVersion: out.translatorVersion,
          updatedAt: new Date().toISOString(),
        };
        if (task.isPrivate) {
          api.privateDisplays.put(pid, gid, task.scope, { [task.seq]: record });
        } else {
          api.historyDisplays.put(pid, gid, { [task.seq]: record });
        }
        return { seq: task.seq, text: out.text };
      },
    });

    return api.json(res, 202, {
      ok: true,
      jobId,
      total: tasks.length,
      maxRequests,
    });
  } catch (err) {
    return api.json(res, 500, { error: err.message });
  }
}

/**
 * 分发批量翻译任务相关路由
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 路径名
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>|null} 若命中则返回响应 Promise，否则返回 null
 */
async function dispatchTranslationRoutes(api, req, res, pathname, mgmt) {
  const method = req.method;
  const match = pathname.match(/^\/api\/translations\/batch(?:\/([a-zA-Z0-9_-]+)(?:\/(cancel))?)?$/);
  if (!match) return null;
  if (!mgmt || (method !== 'GET' && !isTrustedOrigin(req))) return denyManagement(api, res);

  const [, jobId, cancel] = match;
  if (!jobId && method === 'POST') {
    return handleBatchTranslationStart(api, req, res, await api.readBody(req));
  }
  if (jobId && cancel && method === 'POST') {
    const ok = api.batchTranslation.cancel(jobId);
    return api.json(res, 200, { ok, jobId, cancelled: ok });
  }
  if (jobId && !cancel && method === 'GET') {
    const job = api.batchTranslation.getJob(jobId);
    if (!job) return api.json(res, 404, { error: 'Job not found' });
    return api.json(res, 200, { ok: true, job });
  }
  return api.json(res, 405, { error: 'Method not allowed' });
}

module.exports = {
  dispatchTranslationRoutes,
  handleBatchTranslationStart,
};
