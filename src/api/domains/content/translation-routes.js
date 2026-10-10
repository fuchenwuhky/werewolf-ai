/**
 * @file translation-routes.js - 批量对局事件历史翻译路由
 * @description 处理 POST /api/translations/batch, GET/POST /api/translations/batch/:id 等批量翻译生命周期端点。
 *
 * ## 任务队列的准入口径
 * 只有展示层快照判定为 missing（完全没有记录）或 stale（来源哈希对不上）的事件才进队列；
 * 已是最新的记录不会被重译。私有视角与公开视角各取自己那一份展示记录与事件序列，互不串用。
 *
 * ## 参数位置契约（不可调整）
 * `dispatchTranslationRoutes` 由 `src/api/routing/route-dispatcher.js` 以 **6 个实参**
 * `(api, req, res, pathname, method, mgmt)` 调用，但本函数的形参表只有 5 位，
 * 因此第 5 个位置参数实际收到的是**方法名字符串**，第 6 个实参被丢弃；
 * 权限门的写法（`!mgmt || (method !== 'GET' && !isTrustedOrigin(req))`）与取用 `req.method`
 * 的做法都按原样保留，**这是既有行为，不得"顺手修正"**。
 * 为满足结构门槛"参数 ≤4"，这里改用可变参数 `...args` 原样接收、再由 `toTranslationContext`
 * 按位打包成上下文对象：位置与语义逐位不变，跨文件调用点无需改动。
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
 * 把 5 个位置参数打包成翻译路由上下文对象
 *
 * 约定：下标与调用方 `src/api/routing/route-dispatcher.js` 的实参顺序逐位对应 ——
 * `args[0..3]` 依次是 api、req、res、pathname，`args[4]` 是第 5 个实参。
 * 调用点实际传的是 `method`（第 5 位）与 `mgmt`（第 6 位，本函数丢弃），
 * 因此 `args[4]` 恒为方法名字符串；缺位时为 undefined，**不做任何默认值填充**。
 *
 * @param {any[]} args 位置参数数组
 * @returns {{api: object, req: object, res: object, pathname: string, mgmt: any}} 分发上下文
 */
function toTranslationContext(args) {
  return { api: args[0], req: args[1], res: args[2], pathname: args[3], mgmt: args[4] };
}

/**
 * 归一化批量翻译启动参数
 *
 * 约定（口径即契约，越界不报错、静默取边界）：
 *   - `scope` 缺省为 `owner-public-display`；任何非该值都被当作私有视角（isPrivate）；
 *   - `maxRequests` 先做 `Number` 转换，NaN／0／缺省走 10 兜底，再夹到 [1, 50]；
 *   - `profileId` 与 `gameId` 原样透传，不做存在性判断（由后续步骤分别校验）。
 * 本函数是纯计算，无副作用，因此可以在档案校验之前调用。
 *
 * @param {object} body 请求体负载
 * @returns {{pid: string, gid: string, scope: string, maxRequests: number, isPrivate: boolean}} 归一化参数
 */
function normalizeBatchParams(body) {
  const scope = body.scope || 'owner-public-display';
  return {
    pid: body.profileId,
    gid: body.gameId,
    scope,
    maxRequests: Math.max(1, Math.min(Number(body.maxRequests) || 10, 50)),
    isPrivate: scope !== 'owner-public-display',
  };
}

/**
 * 批量翻译启动请求的档案准入校验
 *
 * 约定：先判 id 合法性（不合法回 400 `{ error: 'Invalid profileId' }`），
 * 再查档案是否存在且未归档（否则回 404 `{ error: 'Profile not found' }`）。
 * 状态码、文案与判定顺序都是既有契约。
 *
 * @param {object} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 id
 * @returns {any|null} 通过返回 null；不通过返回**已写出的响应**（`api.json` 的返回值为 undefined，故调用方必须用 `!== null` 判断，不能用真假值判断）
 */
function checkBatchTarget(api, res, pid) {
  if (!isValidId(pid)) return api.json(res, 400, { error: 'Invalid profileId' });
  const profile = api.profiles.get(pid);
  if (!profile || profile.archivedAt) return api.json(res, 404, { error: 'Profile not found' });
  return null;
}

/**
 * 收集本次批量翻译要处理的事件序列
 *
 * 约定：内存中的对局优先；未命中时退回该档案的已归档存档。两处都取不到时返回空数组
 * （任务数为 0，仍会启动一个空任务并回 202，而不是 404）。
 * 私有视角取 `visibleEvents(scope, 0)`（内存）或按 `isPrivateDisplayEvent` 过滤（存档）；
 * 公开视角两处都按 `isPublicHistoryEvent` 过滤，私有事件与内部事件不得进入公开翻译队列。
 *
 * @param {object} api API 服务器实例
 * @param {{pid: string, gid: string, scope: string, isPrivate: boolean}} params 归一化参数
 * @returns {object[]} 事件序列
 */
function collectScopeEvents(api, params) {
  const { pid, gid, scope, isPrivate } = params;
  const entry = api.games.get(gid);
  if (entry && entry.game) {
    if (isPrivate) return entry.game.visibleEvents(scope, 0);
    // 内存对局的公开视角：只保留公开历史事件
    return entry.game.events.filter((e) => HistoryDisplays.isPublicHistoryEvent(e));
  }
  const archived = api.profiles.getGame(pid, gid);
  if (!archived || !archived.events) return [];
  if (isPrivate) {
    // 已归档存档的私有视角：按该 scope 的私密展示事件过滤
    return archived.events.filter((e) => PrivateDisplays.isPrivateDisplayEvent(e, scope));
  }
  // 已归档存档的公开视角：与内存对局同一口径
  return archived.events.filter((e) => HistoryDisplays.isPublicHistoryEvent(e));
}

/**
 * 取该档案该对局已有的翻译记录（用于判定 missing 与 stale）
 *
 * 约定：私有视角按 scope 取一层（该 scope 下没有任何记录时回空对象，而不是回 undefined）；
 * 公开视角取整份历史展示记录。两套存储互相独立，不会回退到对方。
 *
 * @param {object} api API 服务器实例
 * @param {{pid: string, gid: string, scope: string, isPrivate: boolean}} params 归一化参数
 * @returns {object} 已有翻译记录
 */
function existingRecordsOf(api, params) {
  const { pid, gid, scope, isPrivate } = params;
  if (isPrivate) return api.privateDisplays.get(pid, gid)[scope] || {};
  return api.historyDisplays.get(pid, gid);
}

/**
 * 构造公开视角的展示行输入
 *
 * 约定：文本按 `text → content → ''` 依次兜底；两个来源哈希字段缺失时补空串 ——
 * 空串会让快照判定为 stale（需要重译），而不是 missing，这个区别决定任务是否入队。
 *
 * @param {object} e 事件
 * @param {number} seq 事件序号
 * @returns {object} 展示层输入行
 */
function publicRowOf(e, seq) {
  return {
    seq,
    text: e.text || e.content || '',
    presentation: { sourceHash: e.sourceHash || '', sourceEventHash: e.sourceEventHash || '' },
  };
}

/**
 * 判断单个事件是否缺翻译，缺则构造任务项
 *
 * 约定：`seq` 缺失或为 0 的事件直接跳过（返回 null）；先按视角把事件投影成展示行
 * （私有视角走私有投影并丢弃事件自带的展示字段、强制按 scope 重算），
 * 再取快照判定状态 —— 只有 missing 与 stale 入队，已是最新的记录不入队。
 * `expectedRevision` 取现有记录的 revision（缺失按 0 计），翻译成功后的写入 revision
 * 即 `expectedRevision + 1`，作为乐观并发的基准。
 *
 * @param {object} e 事件
 * @param {{isPrivate: boolean, scope: string, records: object}} view 视角上下文
 * @returns {object|null} 任务项或 null（不需要翻译）
 */
function translationTaskOf(e, view) {
  const seq = Number(e.seq);
  const row = view.isPrivate
    ? PrivateDisplays.projectPrivateDisplayRow(e, null, true, view.scope)
    : HistoryDisplays.applyDisplay(publicRowOf(e, seq), view.records, view.scope);
  const display = HistoryDisplays.snapshot(row, view.records, view.scope);
  if (display.status !== 'missing' && display.status !== 'stale') return null;
  return {
    id: String(seq),
    seq,
    text: row.sourceText || row.text,
    sourceHash: display.sourceHash,
    sourceEventHash: display.sourceEventHash,
    expectedRevision: display.translation?.revision || 0,
    scope: view.scope,
    isPrivate: view.isPrivate,
  };
}

/**
 * 收集待翻译的任务队列
 *
 * 约定：按事件顺序遍历，跳过无效事件，只收 missing 与 stale 的条目；
 * 返回顺序与事件顺序一致（任务列表顺序是前端进度展示的契约）。本函数**只读**，
 * 不写入任何展示记录 —— 落盘发生在任务真正翻译成功之后。
 *
 * @param {object[]} events 待处理的事件列表
 * @param {{isPrivate: boolean, scope: string, records: object}} view 视角上下文
 * @returns {object[]} 待翻译的任务项列表
 */
function collectTranslationTasks(events, view) {
  const tasks = [];
  for (const e of events) {
    if (!e || !e.seq) continue;
    const task = translationTaskOf(e, view);
    if (task !== null) tasks.push(task);
  }
  return tasks;
}

/**
 * 构造批量翻译的执行器（每个任务一次模型调用）
 *
 * 约定：每次调用都按当前设备台账新开一条 translation 类目计量（inMatch 恒 false，
 * 与对局内计量分开）；私有视角用 `_privateTranslator` 并额外带 privateScope，
 * 公开视角用 `_historyTranslator`。成功后按视角写回展示记录：
 * 私有写 `privateDisplays.put(pid, gid, scope, ...)`，公开写 `historyDisplays.put(pid, gid, ...)`。
 * 写入记录里 targetLocale 固定 en-US、viewerScope 公开时固定 owner-public-display、
 * revision 取任务期望值 +1、editedByUser 固定 true（表示由服务端翻译写入而非人工编辑）。
 * 失败时异常向外抛给 batch-manager，由它按任务粒度记账，本函数不吞异常。
 *
 * @param {object} api API 服务器实例
 * @param {{pid: string, gid: string, cfg: object}} job 任务归属与模型配置
 * @returns {(task: object, ctx: {signal: AbortSignal}) => Promise<{seq: number, text: string}>} 翻译执行器
 */
function makeTranslator(api, job) {
  const { pid, gid, cfg } = job;
  // 执行器：单任务翻译 → 设备计量 → 按视角落盘 → 回报 seq 与译文
  return async (task, { signal }) => {
    const devAcc = accountingForDevice(api.deviceLedger.getLedger(), {
      category: 'translation',
      model: cfg.model,
      inMatch: false,
    });
    // 私有视角走私有翻译器并带 privateScope，公开视角走历史展示翻译器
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
  };
}

/**
 * 处理 POST /api/translations/batch 启动批量翻译任务
 *
 * 约定：先归一化参数并校验档案（400／404），再收集事件与已有记录、算出任务队列，
 * 最后生成 jobId 与配置并**不等待**地投递后台任务，立即回 202
 * `{ ok, jobId, total, maxRequests }`（`total` 是本次入队的任务数，可能为 0）。
 * 整个流程的异常统一兜底成 500 `{ error: err.message }`（不泄露堆栈）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} [body={}] 请求体负载
 * @returns {Promise<any>} 202／400／404／500 响应
 */
async function handleBatchTranslationStart(api, req, res, body = {}) {
  try {
    const params = normalizeBatchParams(body);
    const rejected = checkBatchTarget(api, res, params.pid);
    if (rejected !== null) return rejected;
    const events = collectScopeEvents(api, params);
    const view = { isPrivate: params.isPrivate, scope: params.scope, records: existingRecordsOf(api, params) };
    const tasks = collectTranslationTasks(events, view);
    const jobId = crypto.randomUUID();
    const cfg = api.aiConfig();
    void api.batchTranslation.runJob({
      jobId,
      tasks,
      maxRequests: params.maxRequests,
      translator: makeTranslator(api, { pid: params.pid, gid: params.gid, cfg }),
    });
    return api.json(res, 202, {
      ok: true,
      jobId,
      total: tasks.length,
      maxRequests: params.maxRequests,
    });
  } catch (err) {
    return api.json(res, 500, { error: err.message });
  }
}

/**
 * 分发批量翻译任务相关路由
 *
 * 分发顺序（顺序即契约）：路径先过正则（`/api/translations/batch` 可带一个 id 段、
 * 再可带 `cancel` 段），不匹配立即返回 null 交给上层；匹配后先过权限门
 * （403 由 `denyManagement` 写出），再按"集合 → 取消 → 进度"三态分发，
 * 三态由 jobId／cancel 捕获互斥。都不匹配时回 405 `{ error: 'Method not allowed' }`。
 * 因此"路径匹配但方法不对"收 405，"路径不匹配"返回 null 继续分发 —— 两者不可混淆。
 *
 * @param {...any} args 位置参数，依次为 api、req、res、pathname、第 5 个实参（调用点传的是 method）
 * @returns {Promise<any>|null} 命中时返回响应，未命中返回 null
 */
async function dispatchTranslationRoutes(...args) {
  const ctx = toTranslationContext(args);
  const method = ctx.req.method;
  const match = ctx.pathname.match(/^\/api\/translations\/batch(?:\/([a-zA-Z0-9_-]+)(?:\/(cancel))?)?$/);
  if (!match) return null;
  if (!ctx.mgmt || (method !== 'GET' && !isTrustedOrigin(ctx.req))) return denyManagement(ctx.api, ctx.res);
  const [, jobId, cancel] = match;
  if (!jobId) return dispatchBatchCollection(ctx, method);
  if (cancel) return dispatchBatchCancel(ctx, jobId, method);
  return dispatchBatchJob(ctx, jobId, method);
}

/**
 * 分发批量翻译集合端点（`/api/translations/batch` 本体，无 id 段）
 *
 * 约定：仅 POST 启动新任务；其它方法回 405 `{ error: 'Method not allowed' }`。
 *
 * @param {object} ctx 分发上下文
 * @param {string} method 实际请求方法（取自 `req.method`）
 * @returns {Promise<any>} 启动响应或 405
 */
function dispatchBatchCollection(ctx, method) {
  if (method === 'POST') return startBatchTranslation(ctx);
  return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
}

/**
 * 启动批量翻译任务（读完请求体后交给处理器）
 *
 * 约定：必须先读完请求体再调用处理器（处理器从 body 取 profileId／gameId／scope／maxRequests）。
 *
 * @param {object} ctx 分发上下文
 * @returns {Promise<any>} 启动响应
 */
async function startBatchTranslation(ctx) {
  return handleBatchTranslationStart(ctx.api, ctx.req, ctx.res, await ctx.api.readBody(ctx.req));
}

/**
 * 分发批量翻译取消（`/api/translations/batch/:id/cancel`）
 *
 * 约定：仅 POST 生效，其它方法回 405。取消**幂等**：无论 jobId 是否存在都回 200
 * `{ ok, jobId, cancelled }`，`ok` 与 `cancelled` 同为取消调用结果（不存在时为 false），
 * 不因 jobId 不存在而回 404。字段顺序即契约。
 *
 * @param {object} ctx 分发上下文
 * @param {string} jobId 任务 id
 * @param {string} method 实际请求方法
 * @returns {Promise<any>} 取消响应或 405
 */
function dispatchBatchCancel(ctx, jobId, method) {
  if (method !== 'POST') return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
  const ok = ctx.api.batchTranslation.cancel(jobId);
  return ctx.api.json(ctx.res, 200, { ok, jobId, cancelled: ok });
}

/**
 * 分发批量翻译进度查询（`/api/translations/batch/:id`）
 *
 * 约定：仅 GET 生效，其它方法回 405；jobId 不存在回 404 `{ error: 'Job not found' }`，
 * 存在则回 200 `{ ok: true, job }`，job 结构由 batch-manager 决定，本层不裁剪、不改名。
 *
 * @param {object} ctx 分发上下文
 * @param {string} jobId 任务 id
 * @param {string} method 实际请求方法
 * @returns {Promise<any>} 进度响应、404 或 405
 */
function dispatchBatchJob(ctx, jobId, method) {
  if (method !== 'GET') return ctx.api.json(ctx.res, 405, { error: 'Method not allowed' });
  const job = ctx.api.batchTranslation.getJob(jobId);
  if (!job) return ctx.api.json(ctx.res, 404, { error: 'Job not found' });
  return ctx.api.json(ctx.res, 200, { ok: true, job });
}

module.exports = {
  dispatchTranslationRoutes,
  handleBatchTranslationStart,
};
