/**
 * @file profile-stats-routes.js - 档案历史战绩统计与对局列表分页查询
 * @description 处理 GET /api/profiles/:id/stats 与 GET /api/profiles/:id/games 端点，合并内存与磁盘状态。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROLES } = require('../../../engine/rules/roles');
const { bucketOf, isTerminated } = require('../../../../web/shared/stats-bucket');
const { normalizeLocale } = require('../../../../web/shared/locale-state');
const { GAMES_PAGE_DEFAULT, GAMES_PAGE_MAX } = require('../../constants');

/**
 * 将任意格式的时间解析为可比较的毫秒数值
 *
 * @param {any} raw 原始时间数据（数字、字符串或 Date）
 * @param {number} [fallbackMs=0] 解析失败时的兜底时间戳
 * @returns {number} 毫秒时间戳
 */
function parseTimeValue(raw, fallbackMs = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : fallbackMs;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n)) return n;
    }
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  return fallbackMs;
}

/**
 * 解析并校验非负整数分页参数
 *
 * @param {URLSearchParams|null} query URL 查询参数
 * @param {string} name 参数名称
 * @param {number} def 默认值
 * @param {number} [max] 最大允许值
 * @returns {{ value: number }|{ error: string }} 解析结果
 */
function parsePagingInt(query, name, def, max) {
  const raw = query ? query.get(name) : null;
  if (raw === null || raw === '') return { value: def };
  if (!/^\d+$/.test(raw)) return { error: `${name} 必须是非负整数（收到 ${JSON.stringify(raw)}）` };
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return { error: `${name} 超出可表示范围（收到 ${JSON.stringify(raw)}）` };
  return { value: max === undefined ? n : Math.min(n, max) };
}

/**
 * 校验并提取对局列表筛选查询参数
 *
 * @param {URLSearchParams|null} query URL 查询参数
 * @returns {{ status: string, offset: number, limit: number }|{ error: string }} 校验结果
 */
function parseGamesListQuery(query) {
  const rawStatus = query ? query.get('status') : null;
  const status = rawStatus === null || rawStatus === '' ? 'all' : rawStatus;
  if (!['all', 'unfinished', 'finished'].includes(status)) {
    return { error: `status 只支持 all / unfinished / finished（收到 ${JSON.stringify(rawStatus)}）` };
  }
  const offset = parsePagingInt(query, 'offset', 0);
  if (offset.error) return { error: offset.error };
  const limit = parsePagingInt(query, 'limit', GAMES_PAGE_DEFAULT, GAMES_PAGE_MAX);
  if (limit.error) return { error: limit.error };
  return { status, offset: offset.value, limit: limit.value };
}

/**
 * 收集并合并特定档案的对局列表行（内存优先覆盖磁盘状态）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {object} prof 档案对象
 * @returns {object[]} 按时间倒序排列的公开对局摘要列表
 */
function collectProfileGameRows(api, pid, prof) {
  const byId = new Map();
  const corrupt = [];

  for (const f of api._saveFileNames()) {
    const full = path.join(api.saveDir, f);
    const read = api._readSaveDocStrict(full);
    if (!read.ok) {
      if (!read.missing) corrupt.push(read.error);
      continue;
    }
    const doc = read.doc;
    if (doc.ownerProfileId !== pid) continue;
    const gm = doc.game && typeof doc.game === 'object' && !Array.isArray(doc.game) ? doc.game : {};
    const id = gm.id;
    const key = id === undefined || id === null || id === '' ? `\u0000file:${f}` : String(id);
    let mtimeMs = 0;
    let haveMtime = false;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
      haveMtime = true;
    } catch (_) {}
    const rawSaved = doc.savedAt || null;
    const row = {
      id,
      day: gm.day,
      phase: gm.phase,
      finished: !!gm.finished,
      winner: gm.winner || null,
      mock: !!doc.mock,
      contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
      terminated: isTerminated(gm),
      terminationReason: gm.terminationReason || (isTerminated(gm) ? 'legacy' : null),
      started: !!gm.started,
      inMemory: api.games.has(id),
      resumable: !gm.finished && (!gm.started || !!doc.anchor),
      ownerProfileId: doc.ownerProfileId,
      ownerNickname: doc.ownerNicknameSnapshot || prof.nickname,
      ...(api.ownerEnglishName(doc) ? { ownerEnglishName: api.ownerEnglishName(doc) } : {}),
      savedAt: rawSaved !== null ? rawSaved : haveMtime ? new Date(mtimeMs).toISOString() : null,
    };
    byId.set(key, { row, t: parseTimeValue(rawSaved, haveMtime ? mtimeMs : 0), key, anchor: !!doc.anchor });
  }

  for (const [gid, entry] of api.games) {
    if (!entry || !entry.game || entry.ownerProfileId !== pid) continue;
    const gm = entry.game;
    const base = byId.get(String(gid));
    const t = base ? base.t : parseTimeValue(entry.lastAccess || entry.createdAt || 0, 0);
    const row = Object.assign({}, base ? base.row : {}, {
      id: gid,
      day: gm.day,
      phase: gm.phase,
      contentLocale: normalizeLocale(gm.contentLocale, 'zh-CN'),
      finished: !!gm.finished,
      winner: gm.winner || null,
      terminated: isTerminated(gm),
      terminationReason: gm.terminationReason || (isTerminated(gm) ? 'legacy' : null),
      mock: !!entry.mock,
      started: !!gm.started,
      inMemory: true,
      resumable: !gm.finished && (!!(base && base.anchor) || (!gm.started && !!base)),
      ownerProfileId: pid,
      ownerNickname: (base && base.row.ownerNickname) || entry.ownerNicknameSnapshot || prof.nickname,
      ...(api.ownerEnglishName(entry) ? { ownerEnglishName: api.ownerEnglishName(entry) } : {}),
      savedAt: base ? base.row.savedAt : new Date(t).toISOString(),
    });
    byId.set(String(gid), { row, t, key: String(gid) });
  }

  if (corrupt.length) {
    const detail = corrupt.slice(0, 3).join('；') + (corrupt.length > 3 ? `；…另有 ${corrupt.length - 3} 份损坏存档` : '');
    throw Object.assign(new Error(`存档目录存在损坏数据（${corrupt.length} 份），已拒绝返回可能不完整的对局列表：${detail}`), { code: 500 });
  }
  return [...byId.values()].sort((a, b) => b.t - a.t || b.key.localeCompare(a.key)).map((x) => x.row);
}

/**
 * 处理 GET /api/profiles/:id/stats 查询档案综合胜负统计
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
function handleProfileStats(api, res, pid) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    const rows = [];
    for (const f of fs.readdirSync(api.saveDir)) {
      if (!f.endsWith('.json') || f === 'experiences.json') continue;
      const doc = api._readJson(path.join(api.saveDir, f), null);
      if (!doc || doc.ownerProfileId !== pid || !doc.game) continue;
      const gm = doc.game;
      const human = (gm.players || []).find((p) => p.isHuman) || null;
      const spectate = !(gm.players || []).some((p) => p.isHuman);
      const bucket = bucketOf({ ...gm, mock: !!doc.mock, spectate });
      let faction = null;
      if (human && human.role) {
        if (human.role === 'admirer' && gm.crush && gm.crush[human.seat]) {
          const t = (gm.players || []).find((p) => p.seat === gm.crush[human.seat]);
          if (t && t.role && ROLES[t.role]) faction = ROLES[t.role].category === 'wolf' ? 'wolf' : 'good';
        } else if (ROLES[human.role]) {
          faction = ROLES[human.role].category === 'wolf' ? 'wolf' : 'good';
        }
      }
      rows.push({ id: gm.id, day: gm.day || 0, bucket, faction, winner: gm.winner || null, finished: !!gm.finished });
    }
    const real = rows.filter((r) => r.bucket === 'real' && r.finished);
    const judged = real.filter((r) => r.faction && (r.winner === 'wolf' || r.winner === 'good'));
    const wins = judged.filter((r) => (r.faction === 'wolf') === (r.winner === 'wolf')).length;
    const losses = judged.length - wins;
    const draws = real.length - judged.length;
    return api.json(res, 200, {
      profileId: pid,
      nickname: prof.nickname,
      total: rows.length,
      real: real.length,
      wins,
      losses,
      draws,
      byBucket: {
        real: real.length,
        mock: rows.filter((r) => r.bucket === 'mock').length,
        spectate: rows.filter((r) => r.bucket === 'spectate').length,
        terminated: rows.filter((r) => r.bucket === 'terminated').length,
      },
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

/**
 * 处理 GET /api/profiles/:id/games 分页查询特定档案对局记录
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {URLSearchParams|null} query 查询参数
 */
function handleProfileGames(api, res, pid, query) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    const q = parseGamesListQuery(query);
    if (q.error) return api.json(res, 400, { error: q.error });
    const all = collectProfileGameRows(api, pid, prof);
    const filtered = all.filter((r) => {
      if (q.status === 'finished') return r.finished;
      if (q.status === 'unfinished') return !r.finished;
      return true;
    });
    const paged = filtered.slice(q.offset, q.offset + q.limit);
    return api.json(res, 200, {
      profileId: pid,
      rows: paged,
      total: filtered.length,
      offset: q.offset,
      limit: q.limit,
      hasMore: q.offset + q.limit < filtered.length,
      status: q.status,
    });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

module.exports = {
  parseTimeValue,
  parsePagingInt,
  parseGamesListQuery,
  collectProfileGameRows,
  handleProfileStats,
  handleProfileGames,
};
