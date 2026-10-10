/**
 * transfer.js — 档案导入导出（整改方案 PROF-04，§3.5）
 *
 * 原则：
 *   · 导出为版本化 JSON：manifest + 档案 + 笔记 + 允许导出的**已结束**局；
 *     不含密钥、playerToken/godToken、管理 Cookie、锚点、决策 journal。
 *   · 导入前预览（不写盘）；导入时重映射 profileId/gameId，冲突自动改名；
 *     任何校验失败都不部分写入。
 *   · 默认上限 20 MiB，超限拒绝（可分包，不静默截断）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AVATAR_MIME, sha256Hex, decodeAvatarPayload } = require('../avatar/avatar');
const { captureRuleset, LEGACY_RULESET } = require('../../engine/rules/ruleset');
const { mergeRules, DEFAULT_RULES, LEGACY_RULES } = require('../../engine/rules/rules');
const { normalizeLocale } = require('../../../web/shared/locale-state');
const NoteTranslation = require('../../annotations/note-translations');
const DisplayText = require('../display/display-text');
const HistoryDisplays = require('../display/history-displays');
const PrivateDisplays = require('../display/private-displays');
const { completedReview } = require('../../reviews/transfer');

const MAX_BYTES = 20 * 1024 * 1024;
const EXPORT_VERSION = 5; // v5 adds completed reviews, never review tasks; accepts v1/v2/v3/v4.

/** 生成一个全新的随机 UUID：导出包 packageId 与导入重映射后的对局 id 都用它，每次调用必得新值。 */
function newId() { return crypto.randomUUID(); }

/**
 * 从存档目录收集可导出的已结束对局（不含密钥/令牌/锚点/journal）。
 * 事件流来源（审核 P1-3）：终局存档 game.events 全量保留；旧存档（game 元数据被剥过 events）
 * 回落到 anchor.events（锚点只拍在昼/夜边界，可能缺最后一段——已是存档里能拿到的最全一份）。
 *
 * 约定：只收集归属 ownerProfileId 且已结束的对局；目录不存在时返回空数组（不是错误）；
 * 非 JSON 文件与 experiences.json 一律跳过；strict 语义由调用方决定（导出路由开启）。
 *
 * @param {string} savesDir 存档目录绝对路径
 * @param {string} ownerProfileId 档案 id：只导出归属该档案的对局
 * @param {{strict?: boolean, resolveReview?: Function}} [options] strict 为真时坏存档抛 500 而不是静默少报；resolveReview 由导出路由注入，用于核对评价来源
 * @returns {Array<object>} 可导出的对局记录（字段白名单见 buildExportGame）
 */
function collectExportableGames(savesDir, ownerProfileId, { strict = false, resolveReview } = {}) {
  const out = [];
  if (!fs.existsSync(savesDir)) return out;
  for (const f of fs.readdirSync(savesDir)) {
    if (!f.endsWith('.json') || f === 'experiences.json') continue;
    const game = exportableGameFromFile(savesDir, f, ownerProfileId, { strict, resolveReview });
    if (game) out.push(game);
  }
  return out;
}

/**
 * 处理单个存档文件，产出可导出的对局记录或"跳过该局"的结论。
 * 流程固定为：解析 → 归属与终局过滤 → 语言标记 → 事件流 → 记录白名单 → 评价挂载；
 * 任一环节判定不该导出就返回 null（调用方跳过），strict 语义下的拒绝会直接抛出而不静默少报。
 *
 * @param {string} savesDir 存档目录
 * @param {string} file 存档文件名
 * @param {string} ownerProfileId 档案 id
 * @param {{strict?: boolean, resolveReview?: Function}} opts 透传自 collectExportableGames
 * @returns {object|null} 可导出的对局记录；不属于本档案/未结束/被 strict 拒绝时为 null
 */
function exportableGameFromFile(savesDir, file, ownerProfileId, opts) {
  const doc = parseSaveDoc(savesDir, file, opts.strict);
  if (!doc) return null;
  if (doc.ownerProfileId !== ownerProfileId || !doc.game || !doc.game.finished) return null;
  const contentLocale = saveContentLocale(doc, file, opts.strict);
  if (!contentLocale) return null;
  const events = pickExportEvents(doc);
  const game = buildExportGame(doc, contentLocale, events);
  attachCompletedReview(game, { doc, events, contentLocale, resolveReview: opts.resolveReview });
  return game;
}

/**
 * 读取并解析单个存档 JSON。
 * §6/§7 约定：损坏数据必须给出明确结论——strict（导出路由开启）时抛 code 500 让整次导出失败，
 * 非 strict 时返回 null 由调用方跳过该局；两种情形都不把"读不懂"伪装成"没有这一局"。
 * 之所以不能在这里一律 continue：同一份数据会出现"列表路由拒绝、导出成功且少报"，
 * 用户看到导出成功后归档/删除档案，这一局就再无出口（静默丢数据）。
 *
 * @param {string} savesDir 存档目录
 * @param {string} file 存档文件名
 * @param {boolean} strict 是否把坏存档视为导出失败
 * @returns {object|null} 解析出的存档文档；非 strict 且解析失败时为 null
 */
function parseSaveDoc(savesDir, file, strict) {
  try {
    return JSON.parse(fs.readFileSync(path.join(savesDir, file), 'utf8'));
  } catch (e) {
    if (strict) {
      throw Object.assign(new Error(
        `存档 ${file} 不是合法 JSON，导出的对局可能不完整，已拒绝生成看似完整的包：${e.message}`
      ), { code: 500 });
    }
    return null;
  }
}

/**
 * 取存档对局的内容语言标记：历史存档没有该字段时补默认 'zh-CN'，否则必须能被 normalizeLocale 接受。
 * 不受支持时 strict 抛 code 500，非 strict 返回 null 让调用方跳过——绝不带着错误的语言标记导出。
 *
 * @param {object} doc 存档文档
 * @param {string} file 存档文件名（用于错误信息定位）
 * @param {boolean} strict 是否把不受支持的语言标记视为导出失败
 * @returns {string|null} 规范化后的语言标记；不受支持且非 strict 时为 null
 */
function saveContentLocale(doc, file, strict) {
  const contentLocale = doc.game.contentLocale === undefined ? 'zh-CN' : normalizeLocale(doc.game.contentLocale);
  if (contentLocale) return contentLocale;
  if (strict) throw Object.assign(new Error(`存档 ${file} 的 contentLocale 不受支持，已拒绝导出错误的语言标记`), { code: 500 });
  return null;
}

/**
 * 选可导出的事件流：优先终局存档自带的 game.events；旧存档（game 元数据被剥过 events）
 * 回落到 anchor.events——锚点只拍在昼/夜边界，可能缺最后一段，但已是存档里能拿到的最全一份。
 * 两处都没有时给空数组：导出包允许没有事件，不因此拒绝整局。
 *
 * @param {object} doc 存档文档
 * @returns {Array<object>} 事件数组
 */
function pickExportEvents(doc) {
  if (Array.isArray(doc.game.events) && doc.game.events.length) return doc.game.events;
  if (doc.anchor && Array.isArray(doc.anchor.events)) return doc.anchor.events;
  return [];
}

/**
 * 组装可导出的对局记录（字段白名单）。约定：只带展示与复盘需要的字段，
 * 不含密钥、playerToken/godToken、管理 Cookie、锚点与决策 journal；
 * 缺失值按既有导出格式补默认（day 0、winner null、winReason 空串、players/board/rules 回退），
 * crush 只在存档确实记录过时才带，避免凭空造出关系数据。
 *
 * @param {object} doc 存档文档
 * @param {string} contentLocale 已规范化的内容语言标记
 * @param {Array<object>} events 已选定的事件流
 * @returns {object} 对局记录
 */
function buildExportGame(doc, contentLocale, events) {
  return {
    id: doc.game.id,
    contentLocale,
    finished: !!doc.game.finished,
    day: doc.game.day || 0,
    winner: doc.game.winner || null,
    winReason: doc.game.winReason || '',
    mock: !!doc.mock,
    savedAt: doc.savedAt || null,
    players: doc.game.players || [],
    events,
    board: doc.game.board || null,
    rules: doc.game.rules || null,
    ...(doc.game.crush !== undefined ? { crush: doc.game.crush } : {}),
    rulesetId: doc.game.rulesetId, rulesetVersion: doc.game.rulesetVersion,
    boardId: doc.game.boardId, boardVersion: doc.game.boardVersion, rulesDigest: doc.game.rulesDigest,
    terminated: doc.game.terminated, terminationReason: doc.game.terminationReason,
  };
}

/**
 * 把"已完成"的评价挂到导出对局上：进行中的评价任务不可搬运（其任务身份/重试权限/凭据不过设备），
 * 只有 status === 'done' 的不可变结果随包走；结果经 completedReview 校验，不合规按 code 500
 * 让整次导出失败——绝不导出半个评价或伪造一份可读的评价。
 *
 * @param {object} game 待导出的对局记录（就地补充 review 字段）
 * @param {{doc: object, events: Array<object>, contentLocale: string, resolveReview?: Function}} ctx 评价来源上下文
 * @returns {void}
 */
function attachCompletedReview(game, ctx) {
  const review = ctx.resolveReview ? ctx.resolveReview(ctx.doc, ctx.events) : ctx.doc.review;
  if (review?.status === 'done') {
    game.review = completedReview({ ...review, contentLocale: review.contentLocale || ctx.contentLocale }, game, 500);
  }
}

/**
 * 生成导出包（对象）。notes: {gameId: annotationDoc}
 *
 * M1 §4.4：档案带自定义头像时，包内 `profile.customAvatar` = { mime, sha256, dataBase64 }。
 *  · `avatar` 由调用方（api.profileExport）用 ProfileStore.readAvatar **读盘并核对过**后传入；
 *  · 这里仍**重新计算哈希**并与档案元数据对账（要求原文："导出前重新计算文件哈希并与元数据核对"）——
 *    文件丢失/损坏/被换过时抛错让整次导出失败，绝不静默导出一份"看起来完整"的包；
 *  · 只放这三个字段：不含原始文件名、EXIF（服务端落盘前已剥离，见 avatar.js）、本机绝对路径。
 *
 * manifest.counts 与包内容同源：games/notes 取实参长度，reviews 只数已完成的评价结果。
 *
 * @param {{profile: object, games: Array<object>, notes?: object, historyDisplays?: object, privateDisplays?: object, hostLabel?: string, avatar?: {data?: Buffer}|null}} input 导出输入
 * @returns {{manifest: object, profile: object, games: Array<object>, notes: object, historyDisplays: object, privateDisplays: object}} 导出包
 */
function buildExportPackage({ profile, games, notes = {}, historyDisplays = {}, privateDisplays = {}, hostLabel = '', avatar = null }) {
  const manifest = {
    exportVersion: EXPORT_VERSION,
    packageId: newId(),
    createdAt: new Date().toISOString(),
    source: hostLabel,
    counts: {
      games: games.length,
      notes: Object.keys(notes).length,
      // 只统计已完成的评价结果：进行中的评价任务不可搬运（与 previewImport 同一判据）
      reviews: games.filter(g => g.review?.status === 'done').length,
    },
  };
  const outProfile = buildExportedProfile(profile);
  attachExportedAvatar(outProfile, profile, avatar);
  return { manifest, profile: outProfile, games, notes, historyDisplays, privateDisplays };
}

/**
 * 组装导出档案的可移植字段：昵称/头像 id/简介/偏好/创建时间，英文名与英文简介只在档案里存在时才写。
 * 英文文本经显示层规范化后写出，避免把展示层原文直接搬进包；缺省值保持既有导出格式（简介空串、偏好空对象）。
 *
 * @param {object} profile 档案记录
 * @returns {object} 导出用档案对象（customAvatar 由 attachExportedAvatar 按校验结果补充）
 */
function buildExportedProfile(profile) {
  const outProfile = {
    nickname: profile.nickname,
    avatarId: profile.avatarId,
    bio: profile.bio || '',
    preferences: profile.preferences || {},
    createdAt: profile.createdAt || null,
  };
  if (profile.englishName !== undefined) outProfile.englishName = DisplayText.englishName(profile.englishName);
  if (profile.englishBio !== undefined) outProfile.englishBio = DisplayText.normalizeEnglishBio(profile.englishBio);
  return outProfile;
}

/**
 * 校验并附带自定义头像：档案没记录自定义头像时直接跳过；记录了就必须重算文件哈希并与元数据对账，
 * 读不到文件或哈希不一致都抛 code 500 让整次导出失败（不静默导出缺头像的包）。
 *
 * @param {object} outProfile 导出用档案对象（就地补充 customAvatar）
 * @param {object} profile 档案记录（customAvatar 元数据来源）
 * @param {{data?: Buffer}|null} avatar 调用方读盘后的头像文件内容
 * @returns {void}
 */
function attachExportedAvatar(outProfile, profile, avatar) {
  const ca = profile.customAvatar || null;
  if (!ca) return;
  const data = avatar && Buffer.isBuffer(avatar.data) ? avatar.data : null;
  if (!data) {
    throw Object.assign(new Error('导出失败：档案记录了自定义头像，但没有读到头像文件（文件丢失或不可读）'), { code: 500 });
  }
  const digest = sha256Hex(data);
  if (digest !== ca.sha256) {
    throw Object.assign(new Error(
      `导出失败：自定义头像哈希与档案元数据不一致（文件 ${digest.slice(0, 12)}… ≠ 记录 ${String(ca.sha256).slice(0, 12)}…），文件可能已被替换或损坏`
    ), { code: 500 });
  }
  outProfile.customAvatar = { mime: AVATAR_MIME, sha256: digest, dataBase64: data.toString('base64') };
}

/**
 * 校验并规范化导入包。失败抛 ValidationError 语义（code 400，体积超限 413）；成功返回同一个包对象。
 * 审核 P2-4：**写入前完整校验所有记录**——任何一局/一份笔记不合法都整体拒绝，
 * 绝不允许"第一局合法第二局坏"留下半份数据。
 * NEW-08 附带：**对局 id 必须两两不同**——重复 id 在 buildGameIdMap 后会映射到同一个新 id，
 * 后写的静默覆盖先写的（接口还报 200），属于"能判定的丢数据"故与坏记录同等对待。
 *
 * 校验顺序即契约，且与既有实现逐项一致（先报的错保持先报，不因拆分而改变）：
 *   ① 包级：对象类型 → 体积上限 → 导出版本 → 档案昵称/英文文本 → 偏好 → 自定义头像完整校验；
 *   ② 对局级：对象与 id 格式 → id 唯一 → 语言标记 → 评价（版本门槛）→ 必须已结束 →
 *      players → crush → events → board/rules → 字符串字段 → terminated → 规则摘要 → 规则快照可还原；
 *   ③ 记录级：笔记 → 历史展示 → 私密展示，三者都只能挂在本包已声明的对局 id 上。
 *
 * @param {object} pkg 待校验的导入包
 * @param {{maxBytes?: number}} [options] 体积上限（字节），默认 MAX_BYTES
 * @returns {object} 校验通过的同一个包对象（不改写任何字段）
 */
function validateImportPackage(pkg, { maxBytes = MAX_BYTES } = {}) {
  validatePackageSize(pkg, maxBytes);
  validateManifestAndProfile(pkg);
  validateProfileExtras(pkg);
  const seenGameIds = validateGameList(pkg);
  const version = Number(pkg.manifest.exportVersion);
  validateNotes(pkg, seenGameIds, version);
  validateHistoryDisplays(pkg, seenGameIds);
  validatePrivateDisplays(pkg, seenGameIds);
  return pkg;
}

/**
 * 校验包对象本身与体积上限。§7「保持 20MiB 上限」：路由层在读请求体时就按 transfer.MAX_BYTES 截断
 * （api.js:963 / api.js:991 都显式传了 MAX_BYTES），所以这里是**第二道**、而不是唯一一道；
 * 两处同用 MAX_BYTES，不存在"两处判据漂移"的风险，且上限能被单元测试直接钉住。
 * 无法序列化（循环引用等）时跳过体积判据而不是误判超限；超限抛 code 413，非对象抛 code 400。
 *
 * @param {object} pkg 导入包
 * @param {number} maxBytes 允许的最大序列化字节数
 * @returns {void}
 */
function validatePackageSize(pkg, maxBytes) {
  if (!pkg || typeof pkg !== 'object') throw Object.assign(new Error('导入包不是合法 JSON 对象'), { code: 400 });
  let approxBytes;
  try { approxBytes = Buffer.byteLength(JSON.stringify(pkg)); } catch (_) { approxBytes = NaN; }
  if (Number.isFinite(approxBytes) && Number(maxBytes) > 0 && approxBytes > Number(maxBytes)) {
    throw Object.assign(new Error(
      `导入包超过上限（${Math.round(Number(maxBytes) / 1048576)} MiB，实际约 ${(approxBytes / 1048576).toFixed(2)} MiB）`
    ), { code: 413 });
  }
}

/**
 * 校验导出版本与档案基本字段：版本只接受 1/2/3/4 与本模块当前的 EXPORT_VERSION；
 * 昵称必须是非空字符串；英文名/英文简介存在时经显示层规范化（不合法即抛，code 400）。
 *
 * @param {object} pkg 导入包
 * @returns {void}
 */
function validateManifestAndProfile(pkg) {
  if (!pkg.manifest || ![1, 2, 3, 4, EXPORT_VERSION].includes(Number(pkg.manifest.exportVersion))) {
    throw Object.assign(new Error('不支持的导出版本'), { code: 400 });
  }
  if (!pkg.profile || typeof pkg.profile.nickname !== 'string' || !pkg.profile.nickname.trim()) {
    throw Object.assign(new Error('导入包缺少档案昵称'), { code: 400 });
  }
  if (pkg.profile.englishName !== undefined) DisplayText.englishName(pkg.profile.englishName);
  if (pkg.profile.englishBio !== undefined) DisplayText.normalizeEnglishBio(pkg.profile.englishBio);
}

/**
 * 校验偏好与自定义头像。M1 §4.4：自定义头像必须在这里**完整校验**
 * （Base64 规范性 → 字节上限 → PNG 结构 → 尺寸 → 哈希），因为整个导入的承诺是"校验失败不写盘"；
 * 写在导入循环里校验就等于已经建了档案、已经落了盘。preferences 存在时必须是纯对象。
 *
 * @param {object} pkg 导入包
 * @returns {void}
 */
function validateProfileExtras(pkg) {
  if (pkg.profile.preferences !== undefined && (typeof pkg.profile.preferences !== 'object' || pkg.profile.preferences === null || Array.isArray(pkg.profile.preferences))) {
    throw Object.assign(new Error('导入包 preferences 必须是对象'), { code: 400 });
  }
  decodeAvatarPayload(pkg.profile.customAvatar);
}

/**
 * 逐局校验并返回本包声明的对局 id 集合（供笔记与展示记录核对归属）。
 *
 * 顺序即契约：先对象与 id 格式（后续报错才能安全引用 g.id），再判 id 唯一，然后才逐项校验内容。
 * 重复 gameId 必须在这里就拒绝：buildGameIdMap 按 id 建表，两局同 id 会映射到**同一个新 id**，
 * 后写的那局静默覆盖先写的（用户看到 200 + "1 局已归入新档案"，实际丢了一局）。
 * 逐项内容校验按"语言标记 → 评价 → 已结束 → players → crush → events → board/rules →
 * 字符串字段 → terminated → 规则摘要 → 规则快照可还原"的固定次序执行。
 *
 * @param {object} pkg 导入包
 * @param {object} pkg.manifest 包的 manifest（提供 exportVersion 门槛）
 * @param {Array<object>} pkg.games 对局列表
 * @returns {Set<string>} 已校验通过的对局 id 集合
 */
function validateGameList(pkg) {
  if (!Array.isArray(pkg.games)) throw Object.assign(new Error('导入包缺少对局列表'), { code: 400 });
  const version = Number(pkg.manifest.exportVersion);
  const seenGameIds = new Set();
  for (const g of pkg.games) {
    if (!g || typeof g !== 'object') throw Object.assign(new Error('导入包含非法对局记录'), { code: 400 });
    if (typeof g.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(g.id)) {
      throw Object.assign(new Error(`导入包含非法对局 id：${String(g.id).slice(0, 20)}`), { code: 400 });
    }
    if (seenGameIds.has(g.id)) {
      throw Object.assign(new Error(`导入包内对局 id 重复：${g.id}（重复 id 重映射后会互相覆盖，导致静默丢局）`), { code: 400 });
    }
    seenGameIds.add(g.id);
    validateGameLocaleAndReview(g, version);
    validateGamePlayers(g);
    validateGameCrush(g);
    validateGameContainers(g);
    validateGameStringFields(g);
    validateGameFlags(g);
    validateGameRuleset(g);
  }
  return seenGameIds;
}

/**
 * 校验语言标记、评价与终局状态：contentLocale 存在时必须是受支持的语言；
 * 带 review 的包要求 exportVersion ≥ 5（v5 起才带已完成评价）且评价本身能通过 completedReview 校验；
 * 未结束的对局一律拒绝——导入只接受可归档的终局记录，不允许把进行中的局搬进新档案。
 *
 * @param {object} g 对局记录
 * @param {number} version 包导出版本（决定评价的校验门槛）
 * @returns {void}
 */
function validateGameLocaleAndReview(g, version) {
  if (g.contentLocale !== undefined && !normalizeLocale(g.contentLocale)) {
    throw Object.assign(new Error(`对局 ${g.id} 的 contentLocale 不受支持`), { code: 400 });
  }
  if (g.review != null) {
    if (version < 5) throw Object.assign(new Error('REVIEW_TRANSFER_INVALID'), { code: 400 });
    completedReview(g.review, g);
  }
  if (!g.finished) throw Object.assign(new Error('导入包包含未结束对局（不允许）'), { code: 400 });
}

/**
 * 校验 players：存在时必须是数组，且每个条目都是非数组对象。
 * 记录级类型校验必须在写入前做完——坏类型会在写入循环里半路抛错，留下半份导入。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGamePlayers(g) {
  if (g.players !== undefined && !Array.isArray(g.players)) {
    throw Object.assign(new Error(`对局 ${g.id} 的 players 必须是数组`), { code: 400 });
  }
  for (const p of g.players || []) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      throw Object.assign(new Error(`对局 ${g.id} 的 players 含非对象条目`), { code: 400 });
    }
  }
}

/**
 * 校验 crush：存在时必须是对象，且每条都引用本局真实座位（键为 1-3 位座位号字符串，值也必须是本局座位）。
 * 任一条目不合法即整体拒绝——否则会留下指向不存在玩家的关系数据。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGameCrush(g) {
  if (g.crush === undefined) return;
  if (!g.crush || typeof g.crush !== 'object' || Array.isArray(g.crush)) {
    throw Object.assign(new Error(`对局 ${g.id} 的 crush 必须引用本局座位`), { code: 400 });
  }
  const players = g.players || [];
  // 逐条核对 crush 条目：只要有一条非法就整体拒绝（判据见 crushEntryInvalid）
  const invalid = Object.entries(g.crush).some(([seat, target]) => crushEntryInvalid(seat, target, players));
  if (invalid) throw Object.assign(new Error(`对局 ${g.id} 的 crush 必须引用本局座位`), { code: 400 });
}

/**
 * 判断单条 crush 是否非法：键必须是 1-3 位座位号字符串，值必须是整数，
 * 且键与目标都要能在本局座位上找到（本局不存在的人不能被 crush 指向）。
 *
 * @param {string} seat crush 的键（座位号字符串）
 * @param {number} target crush 的值（目标座位号）
 * @param {Array<object>} players 本局玩家列表
 * @returns {boolean} true 表示该条目非法（应拒绝整包）
 */
function crushEntryInvalid(seat, target, players) {
  if (!/^[1-9][0-9]{0,2}$/.test(seat)) return true;
  if (!Number.isInteger(target)) return true;
  // 键必须对得上本局某个真实座位
  if (!players.some(p => p.seat === Number(seat))) return true;
  // 目标座位同样必须存在：crush 不能指向本局不存在的人
  return !players.some(p => p.seat === target);
}

/**
 * 校验容器型字段：events 存在时必须是数组；board/rules 存在且非 null 时必须是对象（不能是数组）。
 * 事件流内容本身由引擎侧消费，这里只保证类型可控、不会在写入循环里半路抛错。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGameContainers(g) {
  if (g.events !== undefined && !Array.isArray(g.events)) {
    throw Object.assign(new Error(`对局 ${g.id} 的 events 必须是数组`), { code: 400 });
  }
  for (const field of ['board', 'rules']) {
    if (g[field] !== undefined && g[field] !== null && (typeof g[field] !== 'object' || Array.isArray(g[field]))) {
      throw Object.assign(new Error(`对局 ${g.id} 的 ${field} 必须是对象`), { code: 400 });
    }
  }
}

/**
 * 校验字符串字段：winner/winReason/rulesetId/rulesetVersion/boardId/boardVersion/rulesDigest/
 * terminationReason 存在且非 null 时必须是字符串（版本化字段缺省表示历史包，不做补默认）。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGameStringFields(g) {
  for (const field of ['winner', 'winReason', 'rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest', 'terminationReason']) {
    if (g[field] !== undefined && g[field] !== null && typeof g[field] !== 'string') {
      throw Object.assign(new Error(`对局 ${g.id} 的 ${field} 必须是字符串`), { code: 400 });
    }
  }
}

/**
 * 校验布尔标记与规则摘要格式：terminated 存在时必须是布尔值；
 * rulesDigest 存在且非 null 时必须是 64 位小写十六进制（sha256），避免把坏摘要带进存档。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGameFlags(g) {
  if (g.terminated !== undefined && typeof g.terminated !== 'boolean') {
    throw Object.assign(new Error(`对局 ${g.id} 的 terminated 必须是布尔值`), { code: 400 });
  }
  if (g.rulesDigest !== undefined && g.rulesDigest !== null && !/^[a-f0-9]{64}$/.test(g.rulesDigest)) {
    throw Object.assign(new Error(`对局 ${g.id} 的规则摘要格式不合法`), { code: 400 });
  }
}

/**
 * 校验版本化对局的规则快照可还原。带 rulesetId/rulesetVersion/boardVersion/rulesDigest 任一字段的包，
 * 必须在**写入任何档案/存档之前**证明规则快照能重建（captureRuleset 用存档自带的 board/rules 重算摘要）；
 * 失败一律 code 400 并附上引擎侧原因。未版本化的历史导出保留旧兼容路径，不做这一步。
 *
 * @param {object} g 对局记录
 * @returns {void}
 */
function validateGameRuleset(g) {
  // 版本化包必须先证明可还原再落盘；未版本化的历史导出走旧兼容路径
  const versioned = ['rulesetId', 'rulesetVersion', 'boardVersion', 'rulesDigest'].some(k => g[k] !== undefined);
  if (!versioned) return;
  try {
    if (!g.board || !g.rules) throw new Error('版本化对局缺少板型或规则');
    const legacy = g.rulesetId === LEGACY_RULESET.id;
    captureRuleset(g.board, mergeRules(g.rules, legacy ? LEGACY_RULES : DEFAULT_RULES), { saved: g, legacy });
  } catch (e) {
    throw Object.assign(new Error(`对局 ${g.id} 的规则快照无效：${e.message}`), { code: 400 });
  }
}

/**
 * 校验笔记映射：必须是对象；逐份笔记先校验结构（对象 + seats 类型），
 * 再校验笔记翻译（要求 exportVersion ≥ 2 且该笔记挂在本包已声明的对局 id 上）。
 * 笔记不能挂在包外对局上——否则导入后会成为永远取不到的孤儿记录。
 *
 * @param {object} pkg 导入包
 * @param {Set<string>} seenGameIds 已声明的对局 id
 * @param {number} version 包导出版本
 * @returns {void}
 */
function validateNotes(pkg, seenGameIds, version) {
  if (pkg.notes === undefined) return;
  if (typeof pkg.notes !== 'object' || pkg.notes === null || Array.isArray(pkg.notes)) {
    throw Object.assign(new Error('导入包 notes 必须是对象'), { code: 400 });
  }
  for (const [gid, doc] of Object.entries(pkg.notes)) {
    validateNoteShape(gid, doc);
    validateNoteTranslations(gid, doc, seenGameIds, version);
  }
}

/**
 * 校验单份笔记的结构：必须是对象，seats 存在时必须是对象（不能是数组或 null）。
 *
 * @param {string} gid 笔记所属对局 id
 * @param {object} doc 笔记文档
 * @returns {void}
 */
function validateNoteShape(gid, doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw Object.assign(new Error(`笔记 ${gid} 必须是对象`), { code: 400 });
  }
  if (doc.seats !== undefined && (typeof doc.seats !== 'object' || doc.seats === null || Array.isArray(doc.seats))) {
    throw Object.assign(new Error(`笔记 ${gid} 的 seats 必须是对象`), { code: 400 });
  }
}

/**
 * 校验笔记翻译：没有该字段时直接放行；存在时要求包版本 ≥ 2 且笔记挂在本包对局上，
 * 内容经 NoteTranslation.normalizeMap 规范化，不合法按 NOTE_TRANSLATION_RECORD_INVALID（code 400）拒绝。
 *
 * @param {string} gid 笔记所属对局 id
 * @param {object} doc 笔记文档
 * @param {Set<string>} seenGameIds 已声明的对局 id
 * @param {number} version 包导出版本
 * @returns {void}
 */
function validateNoteTranslations(gid, doc, seenGameIds, version) {
  if (doc.noteTranslations === undefined) return;
  if (version < 2 || !seenGameIds.has(gid)) throw NoteTranslation.fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
  NoteTranslation.normalizeMap(doc.noteTranslations);
}

/**
 * 取"按对局 id 索引的展示映射"信封（historyDisplays/privateDisplays）。字段缺省返回 null（该通道无内容）；
 * 版本低于门槛或类型不是对象一律按记录非法拒绝——两条展示通道共用同一错误码，判据只有这一处。
 *
 * @param {object} pkg 导入包
 * @param {string} field 字段名（historyDisplays 或 privateDisplays）
 * @param {number} minVersion 该字段要求的最低导出版本
 * @returns {object|null} 展示映射；字段缺省时为 null
 */
function displayMapOf(pkg, field, minVersion) {
  if (pkg[field] === undefined) return null;
  if (Number(pkg.manifest.exportVersion) < minVersion || !pkg[field] || Array.isArray(pkg[field]) || typeof pkg[field] !== 'object') {
    throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  }
  return pkg[field];
}

/**
 * 校验历史展示：每条记录必须挂在本包已声明的对局 id 上；陈旧（对不上当前事件）的展示哈希
 * 允许保留供复核，但不能挂到私密、缺失或有歧义的事件上——由 validateSourceMap 判定。
 *
 * @param {object} pkg 导入包
 * @param {Set<string>} seenGameIds 已声明的对局 id
 * @returns {void}
 */
function validateHistoryDisplays(pkg, seenGameIds) {
  const map = displayMapOf(pkg, 'historyDisplays', 3);
  if (!map) return;
  for (const [gid, raw] of Object.entries(map)) {
    if (!seenGameIds.has(gid)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
    const records = HistoryDisplays.normalizeMap(raw);
    // 定位同 id 的对局：历史展示只能挂到包内真实存在的那一局上
    const game = pkg.games.find(g => g.id === gid);
    HistoryDisplays.validateSourceMap(records, game.events);
  }
}

/**
 * 校验私密展示：每条记录必须挂在本包已声明的对局 id 上，且作用域与来源哈希必须同时与该局的
 * 事件、玩家对得上——私密展示会带出隐藏信息，校验比历史展示多一层玩家维度。
 *
 * @param {object} pkg 导入包
 * @param {Set<string>} seenGameIds 已声明的对局 id
 * @returns {void}
 */
function validatePrivateDisplays(pkg, seenGameIds) {
  const map = displayMapOf(pkg, 'privateDisplays', 4);
  if (!map) return;
  for (const [gid, raw] of Object.entries(map)) {
    if (!seenGameIds.has(gid)) throw HistoryDisplays.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
    const scopes = PrivateDisplays.normalizeScopes(raw);
    // 定位同 id 的对局：私密展示同样只能挂到包内真实存在的那一局上
    const game = pkg.games.find(g => g.id === gid);
    PrivateDisplays.validateSourceMap(scopes, game.events, game.players);
  }
}

/**
 * 生成导入预览（不写盘）：只回显用户落地前需要确认的信息——昵称/英文名、对局数、笔记数、
 * 版本 ≥ 5 时的已完成评价数，以及"这个包带不带自定义头像"（否则导入后头像凭空出现）。
 * 计数口径与导出包 manifest.counts 一致：进行中的评价任务不算。
 *
 * @param {object} pkg 已通过 validateImportPackage 的包
 * @returns {{nickname: string, games: number, finishedOnly: boolean, notes: number, avatar: boolean, englishName?: string, reviews?: number}} 预览对象
 */
function previewImport(pkg) {
  return {
    nickname: pkg.profile.nickname,
    ...(pkg.profile.englishName ? { englishName: pkg.profile.englishName } : {}),
    games: pkg.games.length,
    finishedOnly: true,
    notes: Object.keys(pkg.notes || {}).length,
    // 只统计已完成的评价结果：进行中的评价任务不可搬运（与导出包同一判据）
    ...(Number(pkg.manifest.exportVersion) >= 5 ? { reviews: pkg.games.filter(g => g.review?.status === 'done').length } : {}),
    // M1 §4.4：预览要能让用户看清"这个包带自定义头像"，否则导入后头像凭空出现
    avatar: !!(pkg.profile && pkg.profile.customAvatar),
  };
}

/**
 * 为导入包生成 ID 重映射表（旧 gameId → 新 gameId，避免与现有存档冲突）。
 * 约定：每个 id 各取一次全新的随机 UUID，同一包内不同 id 不会映射到同一个新 id；
 * 只有字符串 id 入表（非法 id 与重复 id 已在 validateImportPackage 阶段被拒）。
 *
 * @param {object} pkg 导入包
 * @returns {Object<string, string>} 旧 id → 新 id 的映射
 */
function buildGameIdMap(pkg) {
  const map = {};
  for (const g of pkg.games) {
    if (!g || typeof g.id !== 'string') continue;
    map[g.id] = newId();
  }
  return map;
}

module.exports = { EXPORT_VERSION, MAX_BYTES, collectExportableGames, buildExportPackage, validateImportPackage, previewImport, buildGameIdMap, decodeAvatarPayload };
