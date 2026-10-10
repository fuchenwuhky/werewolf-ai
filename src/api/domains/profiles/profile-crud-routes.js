/**
 * @file profile-crud-routes.js - 玩家档案基础增删改查、归档与回收站管理
 * @description 处理 GET/POST /api/profiles, PATCH/DELETE /api/profiles/:id, /api/profiles/trash/* 等端点。
 */
'use strict';

const path = require('path');
const { ValidationError, avatarUrlOf } = require('../../../profiles/catalog/store');

/**
 * 重新指向默认档案（当原默认档案被归档或删除时触发）
 *
 * 约定：只在"失效 id 恰好就是当前默认档案"时才重指向，否则原样返回；
 * 重指向的候选只取未归档档案，并按最近使用时间取最新的一份；没有任何可用档案时置为 null。
 * 迁移尚未就绪时也继续执行 —— 后面按当前可见的档案列表重指向，不让归档/删除操作失败。
 * 落盘失败只告警：内存里已经生效，用户的正式操作不应因为标记写不进去而失败。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} invalidId 失效的原档案 ID
 * @returns {Promise<string|null>} 重指向后的默认档案 ID
 */
async function repointDefaultProfile(api, invalidId) {
  if (!invalidId || api.defaultProfileId !== invalidId) return api.defaultProfileId;
  try {
    await api._profileMigrationReady;
  } catch (_) { /* 迁移未就绪不阻断重指向：下面按当前可见的档案列表挑新默认档案 */ }
  const usable = api.profiles
    .list({ includeArchived: false })
    // 按 lastUsedAt 倒序：时间戳是 ISO 字符串，字典序即时间序，最近用过的档案排最前
    .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));
  const next = usable.length ? usable[0].id : null;
  api.defaultProfileId = next;
  try {
    if (api.profileMigration && typeof api.profileMigration.setDefaultId === 'function') {
      api.profileMigration.setDefaultId(next);
    }
  } catch (e) {
    // 失败回调：只告警不抛出 —— 内存里已生效，不能让"标记写不进去"拖垮用户的归档/删除
    api.logger.warn('profiles', `重指向默认档案标记落盘失败（已在内存生效为 ${next}）：${e.message}`);
  }
  return next;
}

/**
 * 汇总内存中属于该档案的对局实体的"进行中"标记
 *
 * 约定：只认"实体完整（entry 与 entry.game 都在）且归属档案匹配"的记录；其余一律跳过，
 * 不因为一条坏记录影响整轮统计。键统一取字符串化的对局 id，与磁盘扫描的键口径一致，便于去重。
 * "进行中"只看内存态：`running` 为真，或"已开局且未终局" —— 等待真人操作时 running 会是假，
 * 但对局并未结束，仍占用该档案。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @returns {Map<string, boolean>} 对局 id → 是否进行中
 */
function collectInMemoryActivity(api, pid) {
  const inMem = new Map();
  // 逐条内存对局：实体不完整或不属于该档案的一律跳过
  for (const [gid, entry] of api.games) {
    if (!entry || !entry.game || entry.ownerProfileId !== pid) continue;
    inMem.set(String(gid), !!entry.running || (!!entry.game.started && !entry.game.finished));
  }
  return inMem;
}

/**
 * 从一份可解析的存档文档里取出"归属档案 + 对局键 + 是否未结束"
 *
 * 约定：`game` 不是普通对象时按空对象处理（字段损坏不抛错，归属交给调用方判定）；
 * 对局 id 缺失（undefined／null／空串）时用文件名占位生成键，避免多份无 id 存档互相覆盖，
 * 占位键带 \u0000 前缀，保证不会与任何真实对局 id 撞车。
 * `active` 只在"已开局且未标记终局"时为真 —— 未开局与已终局都不算占用档案。
 *
 * @param {object} doc 存档文档（已确认可解析为对象）
 * @param {string} fileName 存档文件名（无对局 id 时用于兜底生成键）
 * @returns {{ ownerProfileId: *, key: string, active: boolean }} 归属档案、稳定对局键与是否未结束
 */
function saveDocActivity(doc, fileName) {
  const gm = doc.game && typeof doc.game === 'object' && !Array.isArray(doc.game) ? doc.game : {};
  const id = gm.id;
  // 没有可用对局 id 的存档用文件名占位，避免多份坏存档挤在同一个键上
  const key = id === undefined || id === null || id === '' ? `\u0000file:${fileName}` : String(id);
  return { ownerProfileId: doc.ownerProfileId, key, active: gm.started === true && gm.finished !== true };
}

/**
 * 扫描存档目录，收集"磁盘上属于该档案且尚未结束"的对局键与读不出的存档
 *
 * 约定：读不出的存档分两类 —— 文件不存在或是目录（missing，按"没有这份存档"处理，不报损坏），
 * 以及内容读不出/不是合法 JSON（记入 corrupt 列表并带上可读原因，供调用方保守拒绝）。
 * 能读出的按"归属档案匹配 + 未在内存里出现 + 未结束"三条筛选；内存里已有的对局以内存态为准。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @param {Map<string, boolean>} inMem 内存态活动表（用于按键去重）
 * @returns {{ activeKeys: Set<string>, corrupt: string[] }} 磁盘侧进行中键与损坏存档原因
 */
function scanSaveDirActivity(api, pid, inMem) {
  const activeKeys = new Set();
  const corrupt = [];
  // 逐份存档：读不出的单独记原因；能读出的按归属、内存去重与进行中状态筛选
  for (const f of api._saveFileNames()) {
    const read = api._readSaveDocStrict(path.join(api.saveDir, f));
    if (!read.ok) {
      if (!read.missing) corrupt.push(read.error);
      continue;
    }
    const info = saveDocActivity(read.doc, f);
    if (info.ownerProfileId !== pid || inMem.has(info.key) || !info.active) continue;
    activeKeys.add(info.key);
  }
  return { activeKeys, corrupt };
}

/**
 * 统计特定档案在内存和磁盘中的进行中对局数
 *
 * 约定（归档／删除前的占用判定，一律保守）：
 *   · "进行中" = 内存里 running 或"已开局未终局"，或磁盘上"已开局未终局"；
 *   · 同一对局既在内存又在磁盘时只算一局（以内存键去重，内存状态比磁盘新）；
 *   · 读不出的存档登记进 corrupt 而**不是**静默忽略 —— 调用方据此保守拒绝归档/删除，
 *     绝不把"看不出来有没有未结束对局"当成"没有"。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} pid 档案 UUID
 * @returns {{ active: number, corrupt: string[] }} active 为进行中局数，corrupt 为损坏存档原因
 */
function countActiveGames(api, pid) {
  const inMem = collectInMemoryActivity(api, pid);
  const { activeKeys, corrupt } = scanSaveDirActivity(api, pid, inMem);
  // 内存里的进行中对局最后并入：磁盘循环里已按同一键去重，这里只补内存独有的那些
  for (const [gid, active] of inMem) if (active) activeKeys.add(gid);
  return { active: activeKeys.size, corrupt };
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
 * 约定（档案身份只认 UUID，路径里的 id 就是唯一身份）：
 *   · `archive: true` 时先做占用检查：还有未结束的对局、或存档目录里有读不出的存档，都拒绝归档
 *     （报 400，理由是"不会替你终止对局"与"无法确认没有未结束对局"，绝不静默丢归属）；
 *   · 占用检查与更新在**同一串行队列**里完成，避免与并发的建局/删除互相穿插；
 *   · 归档成功后若该档案原本是默认档案，则重指向另一个可用档案；
 *   · 失败统一按 statusOf（缺省 400）作答，响应体形状为 { error, code }。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 * @param {object} body 更新字段
 */
async function handleUpdateProfile(api, res, pid, body) {
  try {
    // 占用检查与更新必须在同一串行队列里完成，避免与并发的建局/删除互相穿插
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
    // 失败回调：校验/并发/存储错误统一按 statusOf（缺省 400）作答，并原样带出错误码
    return api.json(res, api.statusOf(e, 400), { error: e.message, code: e.code });
  }
}

/**
 * 处理 DELETE /api/profiles/:id 将已归档档案移入回收站
 *
 * 约定（软删除，可恢复）：
 *   · 只有"已归档"的档案才能进回收站，未归档一律 409 提示先归档 —— 避免误删活跃档案；
 *   · 档案不在完整列表（含已归档）里就是真的不存在，回 404，不泄漏回收区内部结构；
 *   · 进回收站前再做一次占用检查：没有进行中对局、但存档目录里有读不出的存档时保守拒绝，
 *     理由是"无法确认没有未结束对局"，宁可让用户人工处理也不丢存档归属；
 *   · 成功时回 { ok: true, archiveId }，并重指向默认档案；失败按 statusOf 作答、只带 error。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pid 档案 UUID
 */
async function handleTrashProfile(api, res, pid) {
  try {
    const scan = countActiveGames(api, pid);
    // 存在性判定覆盖已归档档案：不在完整列表里就是真的不存在，按 404 处理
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
    // 失败回调：占用检查/存储错误统一按 statusOf（缺省 400）作答，只带 error 不带 code
    return api.json(res, api.statusOf(e, 400), { error: e.message });
  }
}

/**
 * 构造"从回收站恢复成功"响应里的 profile 摘要
 *
 * 约定：这是 HTTP 契约的固定字段与顺序，前端按此解析，只能增不能改；
 * 所有可选字段都做同值缺省（`|| ''`／`|| null`／缺失时回落到 updatedAt），
 * `preferences` 缺失时回落到默认偏好对象；`avatarUrl` 由档案对象推导。
 * 本函数是**只读投影**：不改档案、不落盘、不抛业务错误。
 *
 * @param {object} prof 恢复后的档案对象
 * @returns {object} 恢复响应里的 profile 字段
 */
function restoredProfileSummary(prof) {
  return {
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
}

/**
 * 处理 POST /api/profiles/trash/:id/restore 从回收站恢复档案
 *
 * 约定（软删除的可恢复性）：
 *   · `archiveId` 先做形态校验（只允许字母数字与短横线），非法一律 400「非法 archiveId」，
 *     绝不把路径片段直接交给文件系统；
 *   · 搬回档案与取消归档（archivedAt 置空）在**同一串行队列**里完成，
 *     因此恢复出来的档案当场可用，不需要用户再补一次 PATCH；
 *   · 回收区没有该归档（墓碑缺失／档案目录不存在）由存储层抛 NOT_FOUND，这里按 statusOf 作答；
 *   · 目录已搬回但档案文件读不出来时回 404「回收区数据已搬回，但档案文件缺失」——
 *     如实说明"数据动过但档案不在"，而不是假装成功；
 *   · 成功回 { ok, profile, unarchived }，unarchived 表示这次是否顺带取消了归档。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} archiveId 回收站封存 ID
 */
async function handleRestoreProfile(api, res, archiveId) {
  try {
    const raw = String(archiveId == null ? '' : archiveId);
    if (!/^[0-9A-Za-z-]+$/.test(raw)) return api.json(res, 400, { error: '非法 archiveId' });
    // 搬回档案与取消归档必须在同一串行队列里完成，避免与并发的归档/删除互相穿插
    const restored = await api.profiles._serialize(async () => {
      const prof = api.profiles.restoreFromTrash(raw);
      if (!prof || !prof.archivedAt) return { prof, unarchived: false };
      const live = await api.profiles._updateInner(prof.id, { restore: true });
      return { prof: live, unarchived: true };
    });
    const prof = restored.prof;
    if (!prof) return api.json(res, 404, { error: '回收区数据已搬回，但档案文件缺失，无法恢复' });
    return api.json(res, 200, { ok: true, profile: restoredProfileSummary(prof), unarchived: restored.unarchived });
  } catch (e) {
    // 失败回调：归档不存在/位置冲突/存储错误统一按 statusOf（缺省 400）作答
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
    // 失败回调：心跳要求强一致（raise: true），失败按 statusOf（缺省 500）如实上报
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
