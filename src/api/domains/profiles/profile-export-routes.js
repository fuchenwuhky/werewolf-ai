/**
 * @file profile-export-routes.js - 玩家档案与历史对局完整数据包导出
 * @description 处理 GET /api/profiles/:id/export，严格包含档案、头像、对局、有效笔记及展示层映射。
 */
'use strict';

const transfer = require('../../../profiles/transfer/transfer');
const { hasMeaningfulAnnotations } = require('../../../annotations/store');
const HistoryDisplays = require('../../../profiles/display/history-displays');
const PrivateDisplays = require('../../../profiles/display/private-displays');
const ReviewDisplays = require('../../../reviews/display-copy');
const { sourceHash: reviewSourceHash, fail: reviewFailure } = require('../../../reviews/jobs');
const { readReviewJob } = require('../games/review/game-review-routes');

/**
 * 判定"内存里正在跑的那一局"与磁盘存档是否已经不一致。
 *
 * 两种不一致都按 409 拒绝导出（`REVIEW_SOURCE_CHANGED`）：
 *   · 内存对局不属于本档案（`ownerProfileId` 不同）——把别人的局导进这个包里是错的；
 *   · 内存对局已完成点评，但它的原文摘要与磁盘存档算出来的摘要不同 —— 说明存档在点评之后被改过，
 *     此时导出会把"点评"和"它没点评过的那份存档"配在一起，读者会看到对不上的复盘。
 *
 * 为什么要拦：导出包是给人存档／迁移用的，宁可拒绝也不要给出一份自相矛盾的数据。
 *
 * @param {object|undefined} live 内存中的对局（可能不存在）
 * @param {string} pid 档案 UUID
 * @param {object} doc 磁盘存档文档
 * @param {Array} events 该局的可见事件
 * @returns {void}
 * @throws {Error} 不一致时抛 409
 */
function assertLiveReviewMatches(live, pid, doc, events) {
  if (!live) return;
  const foreignOwner = live.ownerProfileId !== pid;
  const staleReview = live.review?.status === 'done' && reviewSourceHash(live.game) !== reviewSourceHash(doc.game, events);
  if (foreignOwner || staleReview) throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
}

/**
 * 为某一局解析出要随包带走的"点评"（按优先级取最新可用的一份）。
 *
 * 优先级：磁盘上的点评任务记录 → 内存对局的点评 → 存档里的点评。
 * 取到"已完成"的点评后统一经展示层投影（`ReviewDisplays.apply`），保证导出的是展示口径而不是内部结构。
 *
 * @param {object} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} doc 磁盘存档文档
 * @param {Array} events 该局的可见事件
 * @returns {object|undefined} 投影后的点评，或原样返回未完成的记录
 */
function resolveReviewForExport(api, pid, doc, events) {
  const live = api.games.get(doc.game.id);
  assertLiveReviewMatches(live, pid, doc, events);
  const job = readReviewJob(api, pid, doc.game, events);
  if (job?.status === 'done') return ReviewDisplays.apply(job.review, api.reviewDisplays.get(pid, doc.game.id));
  const review = live?.review?.status === 'done' ? live.review : doc.review;
  return review?.status === 'done' ? ReviewDisplays.apply(review, api.reviewDisplays.get(pid, doc.game.id)) : review;
}

/**
 * 收集每局要随包带走的附属数据：标注、历史展示映射、私密展示映射。
 *
 * 三种都遵循"有意义才带"：标注要有实质内容（`hasMeaningfulAnnotations`），
 * 展示映射要非空。展示映射在入包前**必须校验来源**（`validateSourceMap`）——
 * 它把展示文本与事件来源绑定，校验不过说明映射已经与事件对不上，此时以 500 拒绝导出
 * 而不是带出去一份错位的展示数据。
 *
 * @param {object} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {Array} games 可导出的对局列表
 * @returns {{notes: object, historyDisplays: object, privateDisplays: object}} 三份附属数据
 */
function collectExportAttachments(api, pid, games) {
  const notes = {};
  const historyDisplays = {};
  const privateDisplays = {};
  for (const g of games) {
    const doc = api.annotations.get(pid, g.id, { strict: true });
    if (doc && hasMeaningfulAnnotations(doc)) notes[g.id] = doc;
    const records = api.historyDisplays.get(pid, g.id);
    if (records && Object.keys(records).length) {
      HistoryDisplays.validateSourceMap(records, g.events, 500);
      historyDisplays[g.id] = records;
    }
    const scopes = api.privateDisplays.get(pid, g.id);
    if (scopes && Object.keys(scopes).length) {
      PrivateDisplays.validateSourceMap(scopes, g.events, g.players, 500);
      privateDisplays[g.id] = scopes;
    }
  }
  return { notes, historyDisplays, privateDisplays };
}

/**
 * 读取头像二进制；失败时返回错误信息而不是抛出（由调用方决定状态码）。
 *
 * 头像读不出来会让整个导出失败（500）：缺头像的包在导入端会被判为不完整，
 * 与其给一个"看起来能用"的残包，不如明确失败。
 *
 * @param {object} api API 服务器实例
 * @param {object} prof 档案
 * @param {string} pid 档案 UUID
 * @returns {{avatar: object|null, error: string|null}} 头像或错误信息
 */
function readExportAvatar(api, prof, pid) {
  if (!prof.customAvatar) return { avatar: null, error: null };
  try {
    return { avatar: api.profiles.readAvatar(pid), error: null };
  } catch (e) {
    return { avatar: null, error: `导出失败：${e.message}` };
  }
}

/**
 * 处理 GET /api/profiles/:id/export 导出档案与对局包
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
function handleExportProfile(api, res, pid) {
  try {
    const prof = api.profiles.get(pid);
    const games = transfer.collectExportableGames(api.saveDir, pid, {
      strict: true,
      // 逐局解析要带走的点评：先核对内存对局与存档是否一致，再按优先级取最新可用的一份
      resolveReview: (doc, events) => resolveReviewForExport(api, pid, doc, events),
    });

    const { avatar, error } = readExportAvatar(api, prof, pid);
    if (error) return api.json(res, 500, { error });

    const { notes, historyDisplays, privateDisplays } = collectExportAttachments(api, pid, games);
    const pkg = transfer.buildExportPackage({ profile: prof, games, notes, historyDisplays, privateDisplays, hostLabel: '本机导出', avatar });
    const body = JSON.stringify(pkg, null, 2);
    // 包体上限在序列化之后才判：只有真实字节数才能反映下载体积
    if (Buffer.byteLength(body) > transfer.MAX_BYTES) {
      return api.json(res, 413, { error: `导出包超过上限（${Math.round(transfer.MAX_BYTES / 1048576)} MiB），请减少可导出对局后重试` });
    }
    const fname = `ww-profile-${prof.id}-${new Date().toISOString().slice(0, 10)}.json`;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`,
      'Cache-Control': 'no-store',
    });
    return void res.end(body);
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

module.exports = {
  handleExportProfile,
};
