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
      resolveReview: (doc, events) => {
        const live = api.games.get(doc.game.id);
        if (
          live &&
          (live.ownerProfileId !== pid ||
            (live.review?.status === 'done' && reviewSourceHash(live.game) !== reviewSourceHash(doc.game, events)))
        ) {
          throw reviewFailure(409, 'REVIEW_SOURCE_CHANGED');
        }
        const job = readReviewJob(api, pid, doc.game, events);
        if (job?.status === 'done') return ReviewDisplays.apply(job.review, api.reviewDisplays.get(pid, doc.game.id));
        const review = live?.review?.status === 'done' ? live.review : doc.review;
        return review?.status === 'done' ? ReviewDisplays.apply(review, api.reviewDisplays.get(pid, doc.game.id)) : review;
      },
    });

    let avatar = null;
    if (prof.customAvatar) {
      try {
        avatar = api.profiles.readAvatar(pid);
      } catch (e) {
        return api.json(res, 500, { error: `导出失败：${e.message}` });
      }
    }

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

    const pkg = transfer.buildExportPackage({ profile: prof, games, notes, historyDisplays, privateDisplays, hostLabel: '本机导出', avatar });
    const body = JSON.stringify(pkg, null, 2);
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
