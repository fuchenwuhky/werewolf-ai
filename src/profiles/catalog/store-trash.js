/**
 * store-trash.js — 本机玩家档案回收站管理、安全删除与启动自愈对账
 *
 * 负责档案的物理安全删除（将 profile 目录原子移入 trash/ 并生成 restore.json 墓碑），
 * 以及在系统异常中断后执行自愈对账（reconcileTrashDirectory），保证数据绝不静默丢失。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ConflictError, ValidationError, NotFoundError, isValidId } = require('./store-validation');

/**
 * 尽力清掉回收区残壳目录。
 * 约定：删除失败被吞掉（不抛错）——调用方此时正要抛出更有意义的原始错误，清理只是收尾，
 * 不能让它替换掉真正的失败原因；无返回值、无其它副作用。
 * @param {string} dest 回收区归档目录
 */
function removeTrashShell(dest) {
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
}

/**
 * 尝试把已搬进回收区的档案目录原样搬回原位，并清掉回收区残壳。
 * 约定：**不抛错**，失败原因通过返回值交给调用方——因为"回滚干净"与"回滚不干净"要走不同的错误语义
 * （前者向上抛原始的索引写入错误，后者要抛"未完成删除"错误并把数据留在回收区等启动自愈）。
 * 顺序固定：先 rename 回原位，再删回收区残壳；两步都成功才算回滚干净，任一步失败都按"回滚未完成"
 * 上报（与原来单一 try 包住两步的语义一致）。
 * @param {string} dirDest 回收区内的档案目录
 * @param {string} srcDir 档案原位目录
 * @param {string} dest 回收区归档目录
 * @returns {{ok: boolean, error: Error|null}} ok 为真表示已回滚干净；否则 error 是回滚失败原因
 */
function rollbackToSource(dirDest, srcDir, dest) {
  try {
    fs.renameSync(dirDest, srcDir);
    fs.rmSync(dest, { recursive: true, force: true });
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * 把墓碑文件改写为 failed 状态，供启动自愈识别"这次删除没做完"。
 * 约定：写入失败被吞掉（尽力而为）——此时调用方即将抛出"未完成删除"错误，墓碑只是加速自愈的提示，
 * 不能让它替换掉真正的错误；meta 由调用方传入以复用同一份档案快照。
 * @param {string} restoreFile 墓碑文件路径
 * @param {(state: string) => string} meta 由档案快照生成墓碑 JSON 的函数
 */
function markTrashFailed(restoreFile, meta) {
  try { fs.writeFileSync(restoreFile, meta('failed')); } catch (_) {}
}

/**
 * 将已归档档案移入回收区（软删除：数据不销毁，只搬家并留墓碑）。
 * 约定：
 *   · 前置校验：未归档的档案拒绝删除；仍有进行中对局的档案按局数拒绝（ValidationError 承载 400 语义）。
 *   · 步骤顺序固定：建归档目录 → 把档案目录 rename 进回收区 → 写 trashed 墓碑 → 从索引移除该档案。
 *   · 每步失败都尽量回滚：rename 失败清残壳；墓碑写失败搬回原位；索引写失败先搬回原位，
 *     回滚不干净时把墓碑标为 failed、数据留在回收区，抛出的错误里带归档 ID，启动自愈会搬回。
 *   · 可恢复性：只要墓碑与 profile-dir 都在，数据就能被 restoreProfileFromTrash 或启动自愈找回。
 *   · 幂等性：成功后档案已不在索引里，重复删除会因取不到档案而失败，不会产生第二份归档。
 * @param {object} store 存储实例
 * @param {string} id profileId
 * @param {{activeGames?: number}} [opts] 选项：该档案进行中的对局数，默认为 0
 * @returns {Promise<{archiveId: string, dest: string}>} 归档 ID 与回收区归档目录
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
  // 墓碑 JSON 生成器：state 记录删除走到哪一步，profile 保留档案快照供恢复时重建索引
  const meta = (state) => JSON.stringify({ id, state, profile: prof, trashedAt: new Date().toISOString() }, null, 2);

  fs.mkdirSync(dest, { recursive: true });
  try {
    fs.renameSync(srcDir, dirDest);
  } catch (e) {
    removeTrashShell(dest);
    throw e;
  }
  try {
    fs.writeFileSync(restoreFile, meta('trashed'));
  } catch (e) {
    rollbackToSource(dirDest, srcDir, dest);
    throw e;
  }
  const idx = store._readIndex();
  // 从索引里剔除该档案：此刻回收区里的墓碑与目录才是"数据在哪"的事实来源
  idx.profiles = idx.profiles.filter((p) => p.id !== id);
  try {
    await store._writeIndex(idx);
  } catch (e) {
    const rolled = rollbackToSource(dirDest, srcDir, dest);
    if (!rolled.ok) {
      markTrashFailed(restoreFile, meta);
      throw new Error(`删除档案失败且回滚未完成（${rolled.error.message}）；数据仍在回收区 ${archiveId}，启动时会自动搬回`);
    }
    throw e;
  }
  return { archiveId, dest };
}

/**
 * 取墓碑里的档案快照对象。
 * 约定：墓碑缺失、profile 字段缺失或为假值时返回空对象，让上层逐字段取值时不必重复判空；
 * 不做深拷贝、不校验字段类型，取不到的字段由上层各自兜底。
 * @param {object|null} meta 墓碑对象
 * @returns {object} 档案快照（可能为空对象）
 */
function trashMetaProfile(meta) {
  return (meta && meta.profile) || {};
}

/**
 * 判断一个回收归档是否真正可恢复：墓碑必须带 id，且 profile-dir 目录确实存在。
 * 约定：两个条件缺一不可——只有墓碑没有 profile-dir 目录时搬不回去，只有目录没有墓碑时不知道归属；
 * 只读磁盘、不抛错；目录探测失败按不可恢复处理，交给上层决定是否人工处理。
 * @param {string|null} id 墓碑里的 profileId
 * @param {string} p 回收区归档目录
 * @returns {boolean} 可恢复为 true
 */
function isRestorable(id, p) {
  return !!id && fs.existsSync(path.join(p, 'profile-dir'));
}

/**
 * 读取单个回收区目录的墓碑，组装成对外条目。
 * 约定：墓碑缺失或损坏时字段回退为 null／unknown／空串，**不抛错**（列表接口必须能把坏条目也列出来）；
 * restorable 只在墓碑带 id 且 profile-dir 目录确实存在时为真——这是"真正可恢复"的唯一判据，
 * 仅凭墓碑或仅凭目录都不算。只读，不改动回收区。
 * @param {object} store 存储实例
 * @param {string} archiveId 回收归档 ID
 * @returns {{archiveId: string, id: string|null, state: string, trashedAt: string|null, nickname: string|null, englishName: string, restorable: boolean}} 回收条目
 */
function describeTrashEntry(store, archiveId) {
  const p = path.join(store.trashDir(), archiveId);
  const meta = store._readJson(path.join(p, 'restore.json'), null);
  const profile = trashMetaProfile(meta);
  const id = (meta && meta.id) || null;
  return {
    archiveId,
    id,
    state: (meta && meta.state) || 'unknown',
    trashedAt: (meta && meta.trashedAt) || null,
    nickname: profile.nickname || null,
    englishName: profile.englishName || '',
    restorable: isRestorable(id, p),
  };
}

/**
 * 列出回收区里真正可恢复的档案条目。
 * 约定：只列 restorable 为真的条目，坏墓碑／目录缺失的归档**不出现在列表里、也不会被删除**
 * （保持原样待人工处理）；按归档 ID 字符串倒序返回（ID 前缀是时间戳，等价于最新归档在前，
 * 顺序稳定可复现）；回收区不存在时返回空数组，不抛错。
 * @param {object} store 存储实例
 * @returns {Array<object>} 可恢复条目（按归档 ID 倒序）
 */
function listTrashProfiles(store) {
  const trash = store.trashDir();
  if (!fs.existsSync(trash)) return [];
  // 逐个回收目录读墓碑组装条目；读不到墓碑的按不可恢复处理，交给下面的 filter 统一剔除
  return fs.readdirSync(trash).map((archiveId) => describeTrashEntry(store, archiveId))
    // 只保留墓碑带 id 且 profile-dir 确实存在的条目（真正能搬回去的才算可恢复）
    .filter((t) => t.restorable)
    // 倒序：archiveId 前缀是时间戳，字符串倒序即最新归档在前
    .sort((a, b) => String(b.archiveId).localeCompare(String(a.archiveId)));
}

/**
 * 把回收区里的档案目录搬回原位并补全索引。
 * 约定：
 *   · 目标位置已被占用时抛 ConflictError，且**回收区数据保持不动**（绝不覆盖已有数据，可人工处理）；
 *   · rename 成功后读取原位 profile.json，读得到才补索引：索引里已有同 id 就不动，缺才补一条并自增 revision；
 *   · 目录搬回成功而补索引失败时不回滚——数据已在原位，宁可索引缺一条也不能把数据再搬走；
 *   · 有 logger 时记一条 warn 便于事后追溯。返回原位档案对象，读不到时为 null。
 * @param {object} store 存储实例
 * @param {string} id profileId
 * @param {string} srcDir 回收区内的档案目录
 * @param {string} archiveId 回收归档 ID
 * @returns {object|null} 原位的档案对象；读不到为 null
 */
function restoreProfileDirectory(store, id, srcDir, archiveId) {
  const dest = store.profileDir(id);
  if (fs.existsSync(dest)) throw new ConflictError('档案位置已被占用，无法恢复（可能上次恢复未清理）');
  fs.renameSync(srcDir, dest);
  const prof = store._readJson(store.profileFile(id), null);
  if (prof) {
    const idx = store._readIndex();
    // 幂等保护：索引里已有同 id 就不重复插入，避免恢复出重复条目、也不会白白改动 revision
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
 * 从回收区恢复档案（按归档 ID 恢复，供界面上的"还原"按钮调用）。
 * 约定：archiveId 形态非法抛 ValidationError；墓碑缺失、没有 id 或 profile-dir 不存在一律抛
 * NotFoundError（对外统一表现为"回收区没有该档案"，不泄漏回收区内部结构）；真正的搬运与补索引
 * 交给 restoreProfileDirectory，因此冲突与失败语义与它一致。
 * @param {object} store 存储实例
 * @param {string} archiveId 归档 ID
 * @returns {object|null} 恢复后的档案对象（原位读不到 profile.json 时为 null）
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
 * 墓碑缺失时补写一份 trashed 墓碑，把"档案已在回收区"这件事落成证据。
 * 约定：profile 读不到就写 null（自愈只求墓碑可解析，不追求字段齐全）；reconciled 标记便于事后
 * 区分墓碑是删除时写的还是对账补写的；写失败向上抛，由整轮对账的 catch 兜住并保持原样。
 * @param {object} store 存储实例
 * @param {string} metaFile 墓碑文件路径
 * @param {string} src 回收区内的档案目录
 * @param {string} id profileId
 */
function writeReconciledTombstone(store, metaFile, src, id) {
  const prof = store._readJson(path.join(src, 'profile.json'), null);
  fs.writeFileSync(metaFile, JSON.stringify({ id, state: 'trashed', profile: prof, trashedAt: new Date().toISOString(), reconciled: true }, null, 2));
}

/**
 * 补完索引删除：把 id 从索引里剔除，让索引与"档案已在回收区"的现状一致。
 * 约定：索引里本来就没有该 id 时不改 revision、不落盘（因此重复对账不会反复改写索引）；
 * 确有变化才自增 revision 并原子写盘；回收区数据一律不动，仍可恢复。
 * @param {object} store 存储实例
 * @param {string} id profileId
 * @returns {boolean} 是否真的发生了索引变更
 */
function dropFromIndex(store, id) {
  const idx = store._readIndex();
  const before = idx.profiles.length;
  // 索引剔除：把中断前没做完的删除补完；这一步只动索引，回收区里的目录与墓碑原样保留
  idx.profiles = idx.profiles.filter((p) => p.id !== id);
  if (idx.profiles.length === before) return false;
  idx.revision = (idx.revision || 0) + 1;
  store._atomicWriteSync(store.indexPath(), JSON.stringify(idx, null, 2));
  return true;
}

/**
 * 对账单个回收区目录：把"删除未完成"的档案收敛到确定状态。
 * 约定（顺序固定，任何分支都不丢数据）：
 *   · 目录里没有 profile-dir 就直接跳过（已收敛或人工放置的残渣，不猜不删）；
 *   · 墓碑缺失时先补一份 trashed 墓碑，再补完索引删除；
 *   · 墓碑 state 为 failed 表示上次删除回滚失败，直接把档案搬回原位并告警，**不再动索引**；
 *   · 推不出合法 id（墓碑没有 id 且目录名去时间戳前缀后仍非法）时保持原样并告警，等人工处理；
 *   · 单条处理的任何异常都只告警、不向上抛，保证整轮对账继续跑完。
 * @param {object} store 存储实例
 * @param {string} trash 回收区根目录
 * @param {string} archiveId 回收归档 ID
 * @param {(msg: string) => void} warn 告警输出（无 logger 时为空操作）
 */
function reconcileOneTrashEntry(store, trash, archiveId, warn) {
  const dir = path.join(trash, archiveId);
  const src = path.join(dir, 'profile-dir');
  if (!fs.existsSync(src)) return;
  const metaFile = path.join(dir, 'restore.json');
  const meta = store._readJson(metaFile, null);
  // 归属判定：墓碑 id 优先，退回归档 ID 去掉时间戳前缀；两者都推不出合法 id 就不动它
  const id = (meta && meta.id) || String(archiveId).replace(/^\d+-/, '');
  if (!isValidId(id)) {
    warn(`启动对账：回收区 ${archiveId} 无法识别归属，保持原样（需手工处理）`);
    return;
  }
  try {
    if (meta && meta.state === 'failed') {
      restoreProfileDirectory(store, id, src, archiveId);
      warn(`启动对账：回收区 ${archiveId} 上次删除失败，已把档案搬回原位（${id}）`);
      return;
    }
    if (!meta) {
      writeReconciledTombstone(store, metaFile, src, id);
    }
    dropFromIndex(store, id);
    warn(`启动对账：回收区 ${archiveId} 的删除已补完（${id} 数据仍在回收区，可恢复）`);
  } catch (e) {
    warn(`启动对账：${archiveId} 处理失败（${e.message}），保持原样，可手工处理`);
  }
}

/**
 * 启动自愈对账：收敛中断造成的未完成删除与回滚残渣。
 * 约定：
 *   · 回收区不存在或读不出来时直接返回（首次启动没有回收区是正常情况，不是错误）；
 *   · 逐条交给 reconcileOneTrashEntry 处理，单条失败只记 warn 并**保持原样**，不中断整轮对账；
 *   · 幂等：可重复调用，已收敛的条目第二次跑不会产生新的写入；
 *   · 不抛错，因此可在构造存储实例时安全调用（对账失败不该让服务起不来）。
 * @param {object} store 存储实例
 */
function reconcileTrashDirectory(store) {
  const trash = store.trashDir();
  if (!fs.existsSync(trash)) return;
  let entries = [];
  try { entries = fs.readdirSync(trash); } catch (_) { return; }
  // 统一告警出口：没有 logger 时静默跳过，绝不因日志失败中断对账
  const warn = (msg) => { if (store.logger) store.logger.warn('profiles', msg); };
  // 逐条对账：每条互不影响，失败只告警
  for (const archiveId of entries) reconcileOneTrashEntry(store, trash, archiveId, warn);
}

module.exports = {
  trashProfile,
  listTrashProfiles,
  restoreProfileDirectory,
  restoreProfileFromTrash,
  reconcileTrashDirectory,
};
