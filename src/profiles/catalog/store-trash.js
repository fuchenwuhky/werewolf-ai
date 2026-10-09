/**
 * store-trash.js — 本机玩家档案回收站管理、安全删除与启动自愈对账
 *
 * 负责档案的物理安全删除（将 profile 目录原子移入 trash/ 并生成 restore.json 墓碑），
 * 以及在系统异常中断后执行自愈对账（_reconcileTrash），保证数据绝不静默丢失。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ConflictError, ValidationError, NotFoundError, isValidId } = require('./store-validation');

/**
 * 将已归档档案移入回收区
 * @param {object} store - 存储实例
 * @param {string} id - profileId
 * @param {object} [opts] - 选项
 * @returns {Promise<{archiveId: string, dest: string}>}
 */
async function trashProfile(store, id, { activeGames = 0 } = {}) {
  const prof = store.get(id);
  if (!prof.archivedAt) throw new ValidationError('只能删除已归档的档案');
  if (activeGames > 0) throw new ValidationError(`该档案仍有 ${activeGames} 局进行中，不能删除`);
  const archiveId = `${Date.now()}-${id}`;
  const dest = path.join(store.trashDir(), archiveId);
  const srcDir = store.profileDir(id);
  const dirDest = path.join(dest, 'profile-dir');
  const restoreFile = path.join(dest, 'restore.json');
  const meta = (state) => JSON.stringify({ id, state, profile: prof, trashedAt: new Date().toISOString() }, null, 2);

  fs.mkdirSync(dest, { recursive: true });
  try {
    fs.renameSync(srcDir, dirDest);
  } catch (e) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
    throw e;
  }
  try {
    fs.writeFileSync(restoreFile, meta('trashed'));
  } catch (e) {
    try {
      fs.renameSync(dirDest, srcDir);
      fs.rmSync(dest, { recursive: true, force: true });
    } catch (_) {}
    throw e;
  }
  const idx = store._readIndex();
  idx.profiles = idx.profiles.filter((p) => p.id !== id);
  try {
    await store._writeIndex(idx);
  } catch (e) {
    try {
      fs.renameSync(dirDest, srcDir);
      fs.rmSync(dest, { recursive: true, force: true });
    } catch (e2) {
      try { fs.writeFileSync(restoreFile, meta('failed')); } catch (_) {}
      throw new Error(`删除档案失败且回滚未完成（${e2.message}）；数据仍在回收区 ${archiveId}，启动时会自动搬回`);
    }
    throw e;
  }
  return { archiveId, dest };
}

/**
 * 列出回收区里真正可恢复的档案条目
 * @param {object} store - 存储实例
 * @returns {Array<object>}
 */
function listTrashProfiles(store) {
  const trash = store.trashDir();
  if (!fs.existsSync(trash)) return [];
  return fs.readdirSync(trash).map((archiveId) => {
    const p = path.join(trash, archiveId);
    const meta = store._readJson(path.join(p, 'restore.json'), null);
    return {
      archiveId,
      id: (meta && meta.id) || null,
      state: (meta && meta.state) || 'unknown',
      trashedAt: (meta && meta.trashedAt) || null,
      nickname: (meta && meta.profile && meta.profile.nickname) || null,
      englishName: (meta && meta.profile && meta.profile.englishName) || '',
      restorable: !!(meta && meta.id) && fs.existsSync(path.join(p, 'profile-dir')),
    };
  }).filter((t) => t.restorable)
    .sort((a, b) => String(b.archiveId).localeCompare(String(a.archiveId)));
}

/**
 * 把回收区里的档案目录搬回原位并补全索引
 * @param {object} store - 存储实例
 * @param {string} id - profileId
 * @param {string} srcDir - 来源目录
 * @param {string} archiveId - 回收归档 ID
 * @returns {object|null}
 */
function restoreProfileDirectory(store, id, srcDir, archiveId) {
  const dest = store.profileDir(id);
  if (fs.existsSync(dest)) throw new ConflictError('档案位置已被占用，无法恢复（可能上次恢复未清理）');
  fs.renameSync(srcDir, dest);
  const prof = store._readJson(store.profileFile(id), null);
  if (prof) {
    const idx = store._readIndex();
    if (!idx.profiles.some((p) => p.id === prof.id)) {
      idx.profiles.push({
        id: prof.id,
        nickname: prof.nickname,
        avatarId: prof.avatarId,
        archivedAt: prof.archivedAt || null,
        updatedAt: prof.updatedAt,
        lastUsedAt: prof.lastUsedAt || prof.createdAt || null,
      });
      idx.revision = (idx.revision || 0) + 1;
      store._atomicWriteSync(store.indexPath(), JSON.stringify(idx, null, 2));
    }
    if (store.logger) store.logger.warn('profiles', `已从回收区恢复档案 ${id}（${archiveId}）`);
  }
  return prof;
}

/**
 * 从回收区恢复档案
 * @param {object} store - 存储实例
 * @param {string} archiveId - 归档 ID
 * @returns {object} 恢复的档案
 */
function restoreProfileFromTrash(store, archiveId) {
  if (!/^[0-9A-Za-z-]+$/.test(String(archiveId))) throw new ValidationError('非法 archiveId');
  const meta = store._readJson(path.join(store.trashDir(), String(archiveId), 'restore.json'), null);
  if (!meta || !meta.id) throw new NotFoundError('回收区没有该档案');
  const src = path.join(store.trashDir(), String(archiveId), 'profile-dir');
  if (!fs.existsSync(src)) throw new NotFoundError('回收区没有该档案');
  return restoreProfileDirectory(store, meta.id, src, archiveId);
}

/**
 * 启动自愈对账：收敛中断造成的未完成删除与回滚残渣
 * @param {object} store - 存储实例
 */
function reconcileTrashDirectory(store) {
  const trash = store.trashDir();
  if (!fs.existsSync(trash)) return;
  let entries = [];
  try { entries = fs.readdirSync(trash); } catch (_) { return; }
  const warn = (msg) => { if (store.logger) store.logger.warn('profiles', msg); };
  for (const archiveId of entries) {
    const dir = path.join(trash, archiveId);
    const src = path.join(dir, 'profile-dir');
    if (!fs.existsSync(src)) continue;
    const metaFile = path.join(dir, 'restore.json');
    const meta = store._readJson(metaFile, null);
    const id = (meta && meta.id) || String(archiveId).replace(/^\d+-/, '');
    if (!isValidId(id)) {
      warn(`启动对账：回收区 ${archiveId} 无法识别归属，保持原样（需手工处理）`);
      continue;
    }
    try {
      if (meta && meta.state === 'failed') {
        restoreProfileDirectory(store, id, src, archiveId);
        warn(`启动对账：回收区 ${archiveId} 上次删除失败，已把档案搬回原位（${id}）`);
        continue;
      }
      if (!meta) {
        const prof = store._readJson(path.join(src, 'profile.json'), null);
        fs.writeFileSync(metaFile, JSON.stringify({ id, state: 'trashed', profile: prof, trashedAt: new Date().toISOString(), reconciled: true }, null, 2));
      }
      const idx = store._readIndex();
      const before = idx.profiles.length;
      idx.profiles = idx.profiles.filter((p) => p.id !== id);
      if (idx.profiles.length !== before) {
        idx.revision = (idx.revision || 0) + 1;
        store._atomicWriteSync(store.indexPath(), JSON.stringify(idx, null, 2));
      }
      warn(`启动对账：回收区 ${archiveId} 的删除已补完（${id} 数据仍在回收区，可恢复）`);
    } catch (e) {
      warn(`启动对账：${archiveId} 处理失败（${e.message}），保持原样，可手工处理`);
    }
  }
}

module.exports = {
  trashProfile,
  listTrashProfiles,
  restoreProfileDirectory,
  restoreProfileFromTrash,
  reconcileTrashDirectory,
};
