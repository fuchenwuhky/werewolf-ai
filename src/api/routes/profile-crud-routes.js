/**
 * @file profile-crud-routes.js - 玩家档案基础增删改查、归档与回收站管理
 * @description 处理 GET/POST /api/profiles, PATCH/DELETE /api/profiles/:id, /api/profiles/trash/* 等端点。
 */
'use strict';

const path = require('path');
const { ValidationError, avatarUrlOf } = require('../../profiles/store');
const { checkRateAllow } = require('../common/rate-limiter');

/**
 * 重新指向默认档案（当原默认档案被归档或删除时触发）
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} invalidId 失效的原档案 ID
 * @returns {Promise<string|null>} 重指向后的默认档案 ID
 */
async function repointDefaultProfile(api, invalidId) {
  if (!invalidId || api.defaultProfileId !== invalidId) return api.defaultProfileId;
  try {
    await api._profileMigrationReady;
  } catch (_) {}
  const usable = api.profiles
    .list({ includeArchived: false })
    .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));
  const next = usable.length ? usable[0].id : null;
  api.defaultProfileId = next;
  try {
    if (api.profileMigration && typeof api.profileMigration.setDefaultId === 'function') {
      api.profileMigration.setDefaultId(next);
    }
  } catch (e) {
    api.logger.warn('profiles', `重指向默认档案标记落盘失败（已在内存生效为 ${next}）：${e.message}`);
  }
  return next;
}

/**
 * 统计特定档案在内存和磁盘中的进行中对局数
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @returns {{ active: number, corrupt: string[] }} active 为进行中局数，corrupt 为损坏存档原因
 */
function countActiveGames(api, pid) {
  const activeIds = new Set();
  const corrupt = [];
  const inMem = new Map();

  for (const [gid, entry] of api.games) {
    if (!entry || !entry.game || entry.ownerProfileId !== pid) continue;
    inMem.set(String(gid), !!entry.running || (!!entry.game.started && !entry.game.finished));
  }

  for (const f of api._saveFileNames()) {
    const read = api._readSaveDocStrict(path.join(api.saveDir, f));
    if (!read.ok) {
      if (!read.missing) corrupt.push(read.error);
      continue;
    }
    const doc = read.doc;
    if (doc.ownerProfileId !== pid) continue;
    const gm = doc.game && typeof doc.game === 'object' && !Array.isArray(doc.game) ? doc.game : {};
    const id = gm.id;
    const key = id === undefined || id === null || id === '' ? `\u0000file:${f}` : String(id);
    if (inMem.has(key)) continue;
    if (gm.started !== true || gm.finished === true) continue;
    activeIds.add(key);
  }

  for (const [gid, active] of inMem) if (active) activeIds.add(gid);
  return { active: activeIds.size, corrupt };
}

/**
 * 处理 GET /api/profiles 获取档案列表
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleListProfiles(api, res) {
  return api.json(res, 200, {
    profiles: api.profiles.list({ includeArchived: true }),
    defaultProfileId: api.defaultProfileId,
  });
}

/**
 * 处理 GET /api/profiles/trash 获取回收站档案列表
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 */
function handleListTrash(api, res) {
  return api.json(res, 200, {
    items: api.profiles.listTrash(),
    defaultProfileId: api.defaultProfileId,
  });
}

/**
 * 处理 GET /api/profiles/:id 获取单个档案
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
function handleGetProfile(api, res, pid) {
  const prof = api.profiles.get(pid);
  if (!prof) return api.json(res, 404, { error: '档案不存在' });
  return api.json(res, 200, { profile: prof });
}

/**
 * 处理 POST /api/profiles 创建新档案
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {object} body 请求体（含 nickname, avatarId, bio 等）
 */
async function handleCreateProfile(api, res, body) {
  const prof = await api.profiles.create(body);
  return api.json(res, 200, { profile: prof });
}

/**
 * 处理 PATCH /api/profiles/:id 更新档案信息
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {object} body 更新字段
 */
async function handleUpdateProfile(api, res, pid, body) {
  try {
    const prof = await api.profiles._serialize(async () => {
      if (body && body.archive) {
        const scan = countActiveGames(api, pid);
        if (scan.active > 0) {
          throw new ValidationError(`该档案还有 ${scan.active} 局未结束的对局，不能归档或删除（不会替你终止它们：请先回到该档案结束或显式终止对局）`);
        }
        if (scan.corrupt.length) {
          throw new ValidationError(
            `存档目录有 ${scan.corrupt.length} 份读不出的存档（${scan.corrupt.join('；')}），`
            + '无法确认其中没有该档案尚未结束的对局；为避免归档后这些对局失去归属，已保守拒绝归档。'
          );
        }
      }
      return api.profiles._updateInner(pid, body);
    });
    if (prof.archivedAt) await repointDefaultProfile(api, pid);
    return api.json(res, 200, { profile: prof });
  } catch (e) {
    return api.json(res, api.statusOf(e, 400), { error: e.message, code: e.code });
  }
}

/**
 * 处理 DELETE /api/profiles/:id 将已归档档案移入回收站
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
async function handleTrashProfile(api, res, pid) {
  try {
    const scan = countActiveGames(api, pid);
    if (!api.profiles.list({ includeArchived: true }).some((p) => p.id === pid)) {
      return api.json(res, 404, { error: '档案不存在' });
    }
    const prof = api.profiles.get(pid);
    if (!prof.archivedAt) return api.json(res, 409, { error: '请先归档再删除' });
    if (scan.active === 0 && scan.corrupt.length) {
      throw new ValidationError(
        `存档目录有 ${scan.corrupt.length} 份读不出的存档（${scan.corrupt.join('；')}），`
        + '无法确认其中没有该档案尚未结束的对局；为避免误删档案导致存档丢失归属，已保守拒绝删除。'
      );
    }
    const info = await api.profiles.trash(pid, { activeGames: scan.active });
    await repointDefaultProfile(api, pid);
    return api.json(res, 200, { ok: true, archiveId: info.archiveId });
  } catch (e) {
    return api.json(res, api.statusOf(e, 400), { error: e.message });
  }
}

/**
 * 处理 POST /api/profiles/trash/:id/restore 从回收站恢复档案
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} archiveId 回收站封存 ID
 */
async function handleRestoreProfile(api, res, archiveId) {
  try {
    const raw = String(archiveId == null ? '' : archiveId);
    if (!/^[0-9A-Za-z-]+$/.test(raw)) return api.json(res, 400, { error: '非法 archiveId' });
    const restored = await api.profiles._serialize(async () => {
      const prof = api.profiles.restoreFromTrash(raw);
      if (!prof || !prof.archivedAt) return { prof, unarchived: false };
      const live = await api.profiles._updateInner(prof.id, { restore: true });
      return { prof: live, unarchived: true };
    });
    const prof = restored.prof;
    if (!prof) return api.json(res, 404, { error: '回收区数据已搬回，但档案文件缺失，无法恢复' });
    const summary = {
      id: prof.id,
      nickname: prof.nickname,
      avatarId: prof.avatarId,
      bio: prof.bio,
      englishName: prof.englishName || '',
      englishBio: prof.englishBio || null,
      customAvatar: prof.customAvatar || null,
      avatarUrl: avatarUrlOf(prof),
      preferences: prof.preferences || { fontScale: 1, layout: 'reading', reducedMotion: false },
      createdAt: prof.createdAt,
      updatedAt: prof.updatedAt,
      revision: prof.revision,
      archivedAt: prof.archivedAt || null,
      lastUsedAt: prof.lastUsedAt || prof.updatedAt,
    };
    return api.json(res, 200, { ok: true, profile: summary, unarchived: restored.unarchived });
  } catch (e) {
    return api.json(res, api.statusOf(e, 400), { error: e.message });
  }
}

/**
 * 处理 POST /api/profiles/:id/touch 刷新档案最后活跃时间
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
async function handleTouchProfile(api, res, pid) {
  try {
    const prof = api.profiles.get(pid);
    if (prof.archivedAt) return api.json(res, 404, { error: '该档案已归档' });
    await api._touchProfileUsage(pid, { raise: true });
    const after = api.profiles.get(pid);
    return api.json(res, 200, { ok: true, profileId: pid, lastUsedAt: after.lastUsedAt, revision: after.revision });
  } catch (e) {
    return api.json(res, api.statusOf(e, 500), { error: e.message });
  }
}

module.exports = {
  repointDefaultProfile,
  countActiveGames,
  handleListProfiles,
  handleListTrash,
  handleGetProfile,
  handleCreateProfile,
  handleUpdateProfile,
  handleTrashProfile,
  handleRestoreProfile,
  handleTouchProfile,
};
