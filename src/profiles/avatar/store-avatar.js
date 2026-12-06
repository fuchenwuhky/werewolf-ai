/**
 * store-avatar.js — 本机玩家档案自定义头像落盘、校验与安全回滚
 *
 * 负责头像二进制安全写入：先写临时文件 -> 读回重校验 SHA-256 -> 原子替换 -> 更新 profile.json 元数据。
 * 任一步骤故障均保证内存与磁盘回滚至原有一致状态。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { tmpPathFor } = require('../../platform/persistence/tmp-files');
const { ConflictError, ValidationError, NotFoundError, readFileOrNull, avatarUrlOf } = require('../catalog/store-validation');
const {
  AVATAR_MIME, AVATAR_VERSION, prepareAvatar, validateAvatarBuffer,
} = require('./avatar');

/**
 * 校验档案 revision 乐观锁
 * @param {object} prof - 档案对象
 * @param {number|undefined} expectedRevision - 期望版本
 */
function checkProfileRevision(prof, expectedRevision) {
  if (typeof expectedRevision === 'number' && expectedRevision !== prof.revision) {
    throw new ConflictError(`另一窗口已更新该档案（当前 revision ${prof.revision}）`);
  }
}

/**
 * 将头像文件安全回滚至旧字节
 * @param {object} store - 存储实例
 * @param {string} file - 头像目标路径
 * @param {Buffer|null} oldBytes - 原有字节
 */
async function rollbackAvatarFile(store, file, oldBytes) {
  try {
    if (oldBytes === null) {
      await fs.promises.unlink(file);
      return;
    }
    const tmp = tmpPathFor(file);
    await fs.promises.writeFile(tmp, oldBytes);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    if (store.logger) {
      store.logger.warn('profiles', `头像回滚失败（${path.relative(store.root, file)}）：${e.message}；元数据未更新，GET 会按哈希核对失败并回落内置头像`);
    }
  }
}

/**
 * 保存自定义头像
 * @param {object} store - 存储实例
 * @param {string} id - profileId
 * @param {Buffer} buffer - 图像数据
 * @param {object} [opts] - 选项
 * @returns {Promise<{profile: object, avatarUrl: string}>}
 */
async function saveCustomAvatar(store, id, buffer, { expectedRevision } = {}) {
  const file = store.avatarFile(id);
  const prof = store.get(id);
  if (prof.archivedAt) throw new ValidationError('已归档档案需先恢复才能编辑');
  checkProfileRevision(prof, expectedRevision);
  const prepared = prepareAvatar(buffer);
  const oldBytes = readFileOrNull(file);
  const tmp = tmpPathFor(file);
  let replaced = false;
  try {
    await fs.promises.writeFile(tmp, prepared.data);
    const onDisk = await fs.promises.readFile(tmp);
    let verified;
    try {
      verified = validateAvatarBuffer(onDisk);
    } catch (e) {
      throw new Error(`头像落盘校验失败：临时文件读回后结构不合法（${e.message}）`);
    }
    if (verified.sha256 !== prepared.sha256) {
      throw new Error('头像落盘校验失败：临时文件读回的字节与校验通过的字节不一致（SHA-256 不符）');
    }
    await fs.promises.rename(tmp, file);
    replaced = true;
    prof.customAvatar = {
      version: AVATAR_VERSION,
      mime: AVATAR_MIME,
      bytes: prepared.bytes,
      sha256: prepared.sha256,
      updatedAt: new Date().toISOString(),
    };
    prof.revision += 1;
    prof.updatedAt = prof.customAvatar.updatedAt;
    await store._atomicWrite(store.profileFile(id), JSON.stringify(prof, null, 2));
  } catch (e) {
    if (replaced) await rollbackAvatarFile(store, file, oldBytes);
    else {
      try { await fs.promises.unlink(tmp); } catch (_) {}
    }
    throw e;
  }
  if (store.logger) {
    store.logger.info('profiles', `自定义头像已更新（${id}，${prepared.bytes} 字节，sha256 ${prepared.sha256.slice(0, 12)}…）`);
  }
  return { profile: prof, avatarUrl: avatarUrlOf(prof) };
}

/**
 * 清除自定义头像并切回内置
 * @param {object} store - 存储实例
 * @param {string} id - profileId
 * @param {object} [opts] - 选项
 * @returns {Promise<{profile: object, avatarUrl: null}>}
 */
async function clearCustomAvatar(store, id, { expectedRevision } = {}) {
  const file = store.avatarFile(id);
  const prof = store.get(id);
  if (prof.archivedAt) throw new ValidationError('已归档档案需先恢复才能编辑');
  checkProfileRevision(prof, expectedRevision);
  if (!prof.customAvatar) return { profile: prof, avatarUrl: null };
  delete prof.customAvatar;
  prof.revision += 1;
  prof.updatedAt = new Date().toISOString();
  await store._atomicWrite(store.profileFile(id), JSON.stringify(prof, null, 2));
  try {
    await fs.promises.unlink(file);
  } catch (e) {
    if (e && e.code !== 'ENOENT' && store.logger) {
      store.logger.warn('profiles', `自定义头像文件清理失败（可恢复：${path.relative(store.root, file)}）：${e.message}`);
    }
  }
  return { profile: prof, avatarUrl: null };
}

/**
 * 读取头像文件字节；文件不存在转成 404，其余 IO 故障原样抛出。
 *
 * @param {object} store 存储实例
 * @param {string} id profileId
 * @returns {Buffer} 文件内容
 * @throws {NotFoundError} 文件缺失
 */
function readAvatarBytes(store, id) {
  try {
    return fs.readFileSync(store.avatarFile(id));
  } catch (e) {
    // 文件缺失＝这个头像不存在（404）；权限/IO 等真实故障必须原样上抛，不能一律当"没有"
    if (e && e.code === 'ENOENT') throw new NotFoundError('自定义头像文件缺失');
    throw e;
  }
}

/**
 * 校验头像字节并核对它与档案元数据的一致性。
 *
 * 两道都过才返回：① 字节本身是合法头像（解码失败＝文件损坏，500）；
 * ② 字节摘要与档案里记录的一致（不一致说明磁盘与元数据不同步，同样 500）。
 * 两者都是"服务端数据坏了"，不是用户输入问题，所以用 500 而不是 400。
 *
 * @param {Buffer} data 文件内容
 * @param {object} ca 档案里的 customAvatar 元数据
 * @returns {object} 校验结果（含 sha256／bytes）
 */
function checkAvatarBytes(data, ca) {
  let checked;
  try {
    checked = validateAvatarBuffer(data);
  } catch (e) {
    throw Object.assign(new Error(`自定义头像文件损坏：${e.message}`), { code: 500 });
  }
  if (checked.sha256 !== ca.sha256) {
    throw Object.assign(new Error(
      `自定义头像与档案元数据不一致（文件 ${checked.sha256.slice(0, 12)}… ≠ 档案记录 ${ca.sha256.slice(0, 12)}…）`
    ), { code: 500 });
  }
  return checked;
}

/**
 * 读取自定义头像二进制数据。
 *
 * `expectedSha` 用于"带内容哈希的 URL"：与当前头像不一致即 404（旧链接应当失效，
 * 而不是拿到新头像 —— 否则缓存与页面会张冠李戴）。
 *
 * @param {object} store 存储实例
 * @param {string} id profileId
 * @param {{expectedSha?: string|null}} [opts] 期望的内容摘要（URL 里带的那份）
 * @returns {{data: Buffer, mime: string, sha256: string, bytes: number, etag: string}} 头像数据与响应头信息
 */
function readCustomAvatar(store, id, { expectedSha = null } = {}) {
  const prof = store.get(id);
  const ca = prof.customAvatar;
  if (!ca || !ca.sha256) throw new NotFoundError('该档案没有自定义头像');
  if (expectedSha && expectedSha !== ca.sha256) throw new NotFoundError('该头像版本已过期（URL 内容哈希与当前头像不一致）');
  const data = readAvatarBytes(store, id);
  const checked = checkAvatarBytes(data, ca);
  return { data, mime: AVATAR_MIME, sha256: checked.sha256, bytes: checked.bytes, etag: `"${checked.sha256}"` };
}

module.exports = {
  checkProfileRevision,
  rollbackAvatarFile,
  saveCustomAvatar,
  clearCustomAvatar,
  readCustomAvatar,
};
