/**
 * store.js — 本机玩家档案存储（整改方案 DATA-01）
 *
 * 设计要点：
 *   · 零运行时依赖：JSON + 临时文件→原子替换；
 *   · 按资源排队写（同一文件不并发写）；
 *   · revision 乐观并发：PATCH 带 expectedRevision，过期写抛 409 语义错误；
 *   · profileId 为 UUID，路径拼接前先白名单校验，拒绝路径穿越；
 *   · 归档代替删除；物理回收在 trash/，最后一份可用档案不可归档。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { STALE_TMP_MS, tmpPathFor, cleanupStaleTmp } = require('../../platform/persistence/tmp-files');
const { normalizePrefs, DEFAULT_PREFS } = require('../../../web/shared/locale-state');
const DisplayText = require('../display/display-text');
const { AVATAR_FILE } = require('../avatar/avatar');
const {
  SCHEMA_VERSION, MAX_NICKNAME, MAX_BIO, AVATARS,
  ConflictError, ValidationError, NotFoundError,
  newId, isValidId, cpLen, cleanNickname, cleanBio, cleanAvatar, avatarUrlOf,
} = require('./store-validation');
const {
  checkProfileRevision, rollbackAvatarFile, saveCustomAvatar, clearCustomAvatar, readCustomAvatar,
} = require('../avatar/store-avatar');
const {
  trashProfile, listTrashProfiles, restoreProfileDirectory, restoreProfileFromTrash, reconcileTrashDirectory,
} = require('./store-trash');

/**
 * 玩家档案持久化存储服务
 */
class ProfileStore {
  /**
   * @param {object} [opts]
   * @param {string} opts.dataDir - 数据根目录
   * @param {object|null} [opts.logger] - 日志记录器
   */
  constructor({ dataDir, logger = null } = {}) {
    if (!dataDir) throw new Error('ProfileStore 需要 dataDir');
    this.root = path.join(dataDir, 'profiles');
    this.logger = logger;
    this._queues = new Map();
    this._mutex = Promise.resolve();
    fs.mkdirSync(this.root, { recursive: true });
    this._cleanupStaleTmp();
    this._reconcileTrash();
  }

  _cleanupStaleTmp({ maxAgeMs = STALE_TMP_MS } = {}) {
    const dirs = [this.root];
    const trashName = path.basename(this.trashDir());
    try {
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === trashName) continue;
        const dir = path.join(this.root, entry.name);
        dirs.push(dir);
        const anno = path.join(dir, 'annotations');
        if (fs.existsSync(anno)) dirs.push(anno);
        const history = path.join(dir, 'history-displays');
        if (fs.existsSync(history)) dirs.push(history);
      }
    } catch (_) {}
    const removed = [];
    for (const dir of dirs) {
      for (const name of cleanupStaleTmp(dir, { maxAgeMs })) {
        removed.push(path.relative(this.root, path.join(dir, name)));
      }
    }
    if (removed.length && this.logger) {
      this.logger.info('profiles', `清理残留临时文件 ${removed.length} 个（${removed.join('、')}）`);
    }
    return removed.length;
  }

  indexPath() { return path.join(this.root, 'index.json'); }
  profileDir(id) {
    if (!isValidId(id)) throw new ValidationError('非法 profileId');
    return path.join(this.root, id);
  }
  profileFile(id) { return path.join(this.profileDir(id), 'profile.json'); }
  trashDir() { return path.join(this.root, 'trash'); }

  async _atomicWrite(file, data) {
    const prev = this._queues.get(file) || Promise.resolve();
    const job = prev.catch(() => {}).then(async () => {
      const tmp = tmpPathFor(file);
      await fs.promises.writeFile(tmp, data, 'utf8');
      await fs.promises.rename(tmp, file);
    });
    this._queues.set(file, job);
    await job;
    if (this._queues.get(file) === job) this._queues.delete(file);
  }

  _atomicWriteSync(file, data) {
    const tmp = tmpPathFor(file);
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, file);
  }

  _serialize(fn) {
    const prev = this._mutex;
    this._mutex = prev.then(fn, fn);
    return this._mutex;
  }

  _readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return fallback; }
  }

  _readIndex() {
    const idx = this._readJson(this.indexPath(), { schemaVersion: SCHEMA_VERSION, revision: 0, profiles: [] });
    if (!Array.isArray(idx.profiles)) idx.profiles = [];
    return idx;
  }

  async _writeIndex(idx) {
    idx.revision = (idx.revision || 0) + 1;
    await this._atomicWrite(this.indexPath(), JSON.stringify(idx, null, 2));
  }

  list({ includeArchived = true } = {}) {
    const idx = this._readIndex();
    const out = [];
    for (const p of idx.profiles) {
      const prof = this._readJson(this.profileFile(p.id), null);
      if (!prof) continue;
      if (!includeArchived && prof.archivedAt) continue;
      out.push({
        id: prof.id, nickname: prof.nickname, avatarId: prof.avatarId, bio: prof.bio,
        englishName: prof.englishName || '', englishBio: prof.englishBio || null,
        customAvatar: prof.customAvatar || null,
        avatarUrl: avatarUrlOf(prof),
        preferences: prof.preferences || { fontScale: 1, layout: 'reading', reducedMotion: false },
        createdAt: prof.createdAt, updatedAt: prof.updatedAt, revision: prof.revision,
        archivedAt: prof.archivedAt || null,
        lastUsedAt: prof.lastUsedAt || prof.createdAt || prof.updatedAt,
      });
    }
    return out;
  }

  get(id) {
    const prof = this._readJson(this.profileFile(id), null);
    if (!prof) throw new NotFoundError(`档案不存在：${id}`);
    return prof;
  }

  async create(opts = {}) {
    return this._serialize(() => this._createInner(opts));
  }

  async _createInner({ nickname, avatarId, bio = '', preferences, englishName, englishBio, englishBioSource } = {}) {
    const now = new Date().toISOString();
    const prof = {
      schemaVersion: SCHEMA_VERSION,
      id: newId(),
      nickname: cleanNickname(nickname),
      avatarId: cleanAvatar(avatarId),
      bio: cleanBio(bio),
      preferences: { ...DEFAULT_PREFS },
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
      archivedAt: null,
      revision: 1,
    };
    if (englishName !== undefined) prof.englishName = DisplayText.englishName(englishName);
    if (englishBioSource !== undefined && typeof englishBioSource !== 'string') throw new ValidationError('Invalid englishBioSource');
    if (englishBio !== undefined) {
      prof.englishBio = typeof englishBio === 'string'
        ? DisplayText.makeEnglishBio(englishBio, englishBioSource === undefined ? prof.bio : cleanBio(englishBioSource))
        : DisplayText.normalizeEnglishBio(englishBio);
    }
    if (preferences && typeof preferences === 'object' && !Array.isArray(preferences)) {
      prof.preferences = normalizePrefs(preferences, prof.preferences);
    }
    const idx = this._readIndex();
    idx.profiles.push({ id: prof.id, nickname: prof.nickname, avatarId: prof.avatarId, archivedAt: null, updatedAt: prof.updatedAt });
    fs.mkdirSync(this.profileDir(prof.id), { recursive: true });
    await this._atomicWrite(this.profileFile(prof.id), JSON.stringify(prof, null, 2));
    await this._writeIndex(idx);
    return prof;
  }

  async update(id, patch = {}) {
    return this._serialize(() => this._updateInner(id, patch));
  }

  async _updateInner(id, patch = {}) {
    const prof = this.get(id);
    if (prof.archivedAt && !patch.restore) throw new ValidationError('已归档档案需先恢复才能编辑');
    if (typeof patch.expectedRevision === 'number' && patch.expectedRevision !== prof.revision) {
      throw new ConflictError(`另一窗口已更新该档案（当前 revision ${prof.revision}）`);
    }
    if (patch.nickname !== undefined) prof.nickname = cleanNickname(patch.nickname);
    if (patch.avatarId !== undefined) prof.avatarId = cleanAvatar(patch.avatarId);
    if (patch.bio !== undefined) prof.bio = cleanBio(patch.bio);
    if (patch.englishName !== undefined) prof.englishName = DisplayText.englishName(patch.englishName);
    if (patch.englishBio !== undefined) {
      if (patch.englishBioSource !== undefined && typeof patch.englishBioSource !== 'string') throw new ValidationError('Invalid englishBioSource');
      prof.englishBio = DisplayText.makeEnglishBio(patch.englishBio,
        patch.englishBioSource === undefined ? prof.bio : cleanBio(patch.englishBioSource), prof.englishBio);
    }
    if (patch.preferences && typeof patch.preferences === 'object' && !Array.isArray(patch.preferences)) {
      prof.preferences = normalizePrefs(patch.preferences, prof.preferences);
    }
    const now = new Date().toISOString();
    if (patch.archive) {
      const usable = this.list({ includeArchived: false }).filter((p) => p.id !== id).length;
      if (!usable) throw new ValidationError('最后一份可用档案不可归档');
      prof.archivedAt = now;
    }
    if (patch.restore) prof.archivedAt = null;
    prof.revision += 1;
    prof.updatedAt = now;
    await this._atomicWrite(this.profileFile(id), JSON.stringify(prof, null, 2));
    const idx = this._readIndex();
    const row = idx.profiles.find((p) => p.id === id);
    if (row) {
      row.nickname = prof.nickname;
      row.avatarId = prof.avatarId;
      row.archivedAt = prof.archivedAt || null;
      row.updatedAt = now;
    }
    await this._writeIndex(idx);
    return prof;
  }

  avatarFile(id) { return path.join(this.profileDir(id), AVATAR_FILE); }
  async setAvatar(id, buffer, opts = {}) { return this._serialize(() => saveCustomAvatar(this, id, buffer, opts)); }
  async clearAvatar(id, opts = {}) { return this._serialize(() => clearCustomAvatar(this, id, opts)); }
  readAvatar(id, opts = {}) { return readCustomAvatar(this, id, opts); }
  _checkRevision(prof, expectedRevision) { checkProfileRevision(prof, expectedRevision); }
  async _rollbackAvatarFile(file, oldBytes) { return rollbackAvatarFile(this, file, oldBytes); }

  async trash(id, opts = {}) { return this._serialize(() => trashProfile(this, id, opts)); }
  listTrash() { return listTrashProfiles(this); }
  restoreFromTrash(archiveId) { return restoreProfileFromTrash(this, archiveId); }
  _restoreDir(id, srcDir, archiveId) { return restoreProfileDirectory(this, id, srcDir, archiveId); }
  _reconcileTrash() { reconcileTrashDirectory(this); }

  async touch(id) { return this._serialize(() => this._touchInner(id)); }
  async _touchInner(id) {
    const prof = this.get(id);
    if (prof.archivedAt) return prof;
    prof.lastUsedAt = new Date().toISOString();
    await this._atomicWrite(this.profileFile(id), JSON.stringify(prof, null, 2));
    return prof;
  }
}

module.exports = {
  ProfileStore, ValidationError, ConflictError, NotFoundError, AVATARS, MAX_NICKNAME, MAX_BIO, cpLen, SCHEMA_VERSION,
  newId, isValidId, avatarUrlOf,
};
