/**
 * src/api/routes/game-crud-routes.js
 *
 * 对局与全局统计路由模块：
 *  - GET /api/games: 获取本地所有存档的元信息摘要（状态、板子人数、更新时间等）
 *  - GET /api/stats: 获取跨局汇总统计数据（胜率、天数分布、板子分布、经验池规模）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeLocale } = require('../../../../../web/shared/locale-state');

/**
 * 获取跨局统计汇总
 * 聚合 saves 目录下的全部历史存档，统计总场次、胜场分布、平均生存天数及经验池条目
 *
 * @param {import('../api').Api} api Api 实例引用
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleStats(api, res) {
  try {
    const agg = {
      games: 0,
      finished: 0,
      goodWins: 0,
      wolfWins: 0,
      avgDays: 0,
      boards: {},
      experiences: api.experience.stats(),
    };
    let daysSum = 0;
    const files = fs.readdirSync(api.saveDir).filter((f) => f.endsWith('.json') && f !== 'experiences.json');
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(api.saveDir, f), 'utf8'));
        const g = j.game || j;
        agg.games++;
        if (g.finished) {
          agg.finished++;
          if (g.winner === 'good') agg.goodWins++;
          else if (g.winner === 'wolf') agg.wolfWins++;
          else if (g.winner === 'draw') agg.draws = (agg.draws || 0) + 1;
          daysSum += g.day || 0;
        }
        if (g.started && g.board) {
          const size = Object.values(g.board).reduce((a, b) => a + b, 0);
          agg.boards[`${size}人`] = (agg.boards[`${size}人`] || 0) + 1;
        }
      } catch (_) {
        // 静默忽略单个损坏存档
      }
    }
    agg.avgDays = agg.finished ? Math.round((daysSum / agg.finished) * 10) / 10 : 0;
    return api.json(res, 200, agg);
  } catch (e) {
    return api.json(res, 200, { games: 0, experiences: {} });
  }
}

/**
 * 获取本地对局存档列表
 * 返回所有已持久化的对局元信息，包括玩家归属、胜负状态、可恢复标记等
 *
 * @param {import('../api').Api} api Api 实例引用
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleListSaves(api, res) {
  try {
    const files = fs.readdirSync(api.saveDir).filter((f) => f.endsWith('.json') && f !== 'experiences.json');
    const rows = files.map((f) => {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(api.saveDir, f), 'utf8'));
        const g = j.game || j; // 兼容新旧存档格式
        return {
          id: g.id,
          day: g.day,
          phase: g.phase,
          finished: g.finished,
          started: !!g.started,
          inMemory: api.games.has(g.id),
          winner: g.winner,
          winReason: g.winReason,
          contentLocale: normalizeLocale(g.contentLocale, 'zh-CN'),
          terminated: g.terminated,
          terminationReason: g.terminationReason,
          paused: g.paused || null,
          ownerProfileId: j.ownerProfileId || null,
          ownerNickname: j.ownerNicknameSnapshot || null,
          ownerEnglishName: api.ownerEnglishName(j),
          mock: !!j.mock,
          resumable: !!(!g.finished && (!g.started || j.anchor) && (!api.games.has(g.id) || !!g.paused)),
          seats: g.players ? g.players.length : 0,
          date: fs.statSync(path.join(api.saveDir, f)).mtime,
        };
      } catch (_) {
        return null;
      }
    }).filter(Boolean).sort((a, b) => new Date(b.date) - new Date(a.date));
    return api.json(res, 200, { rows });
  } catch (e) {
    return api.json(res, 200, { rows: [] });
  }
}

module.exports = {
  handleStats,
  handleListSaves,
};
