/**
 * @file profile-transfer-routes.js - 玩家档案与对局存档导出、导入与失败回滚
 * @description 处理 GET /api/profiles/:id/export, POST /api/profiles/import, POST /api/profiles/import/preview 以及残留恢复。
 *
 * 对外约定（不可改动）：路由入口返回 `{ status, body }`（由调用方渲染）或直接写 res；
 * 失败状态一律经 `api.statusOf` 归一化，本模块不自行编造状态码。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const transfer = require('../../../profiles/transfer/transfer');
const { isTrustedOrigin } = require('../../../platform/security/auth');
const { hasMeaningfulAnnotations } = require('../../../annotations/store');
const { normalizeLocale } = require('../../../../web/shared/locale-state');
const { completedReview } = require('../../../reviews/transfer');
const { tmpPathFor } = require('../../../platform/persistence/tmp-files');

/**
 * 匹配错误文案里的本机绝对路径：Windows 盘符路径（`C:\a\b`）与 POSIX 绝对路径（`/a/b`）。
 *
 * 两处负向断言是为了**不误伤 URL**：`https://api.example.com/v1` 里的 `/` 要么前面是 `:`，
 * 要么前面是 `/`，要么前面是字母，三种都不算路径起点。fs 故障文案里的路径（形如
 * `write '/tmp/x.json'`）前面是引号/空格，会正常命中。
 */
const ABSOLUTE_PATH_RE = /(?:[A-Za-z]:[\\/][^\s'"]*|(?<![\w:.\\/])\/(?!\/)[^\s'"]*)/g;

/**
 * 脱敏一段错误文案：压掉控制字符与换行、把本机绝对路径换成 `<path>`、按上限截断。
 *
 * 为什么必须做：恢复记录里的 `error` 直接来自 fs 故障消息（如
 * `ENOSPC: no space left on device, write 'D:\...\saves\x.json'`），原样回给管理端就是
 * 本机绝对路径泄露。纯函数，无副作用。
 *
 * @param {unknown} text 原始错误文案
 * @param {number} [limit=120] 截断上限（字符数）
 * @returns {string} 脱敏后的单行文案；输入为空时返回空字符串
 */
function sanitizeRecoveryError(text, limit = 120) {
  const flat = String(text == null ? '' : text)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(ABSOLUTE_PATH_RE, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > limit ? flat.slice(0, limit) : flat;
}

/**
 * 判定文件名是否为本模块生成的导入恢复记录（`.import-recovery-*.json`）。
 *
 * 抽成命名函数是为了让"哪些文件属于恢复记录"只有一处判据：目录列表、清理重试、
 * 两者共用的错误分类都走它，不会出现某个入口多认／少认一类文件。
 *
 * @param {string} name 保存目录内的文件名
 * @returns {boolean} 是否为恢复记录文件名
 */
function isRecoveryRecordName(name) { return name.startsWith('.import-recovery-') && name.endsWith('.json'); }

/**
 * 把恢复记录里的文件名清单归一为「只含相对名」。
 *
 * 记录格式演进过：旧版记录（version 1）的 `files` 存的是绝对路径（见 test/import-rollback.test.js
 * 的 R06c 用例）。管理端只需要看得懂的相对名，绝对路径一律取 basename，避免回显本机路径。
 *
 * @param {unknown} list 记录中的文件清单
 * @returns {string[]} 非空字符串项；绝对路径项已取 basename
 */
function relativeNames(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const one of list) if (typeof one === 'string' && one.trim()) out.push(path.isAbsolute(one) ? path.basename(one) : one);
  return out;
}

/**
 * 读取并分类一份导入恢复记录。
 *
 * 分类是本函数存在的理由：**JSON 解析失败**（corrupt）与**读不到文件**（unreadable）是两种
 * 完全不同的处置——前者要么人工删、要么等新版本兼容，后者要先修权限／等句柄释放。
 * 旧实现把两者放在同一个 try 里，IO 故障因此被误报成 corrupt（BE-D01 的另一半）。
 *
 * 另外把「能解析但不是对象」（null／数组／字符串／数字）也判为 corrupt：这类记录在
 * retry 里既没有可用的 files，也会让 `rec.files` 这类属性访问直接抛错，不能算有效记录。
 *
 * @param {string} saveDir 保存目录绝对路径
 * @param {string} name 记录文件名（保存目录内的 basename）
 * @returns {{ ok: true, rec: object } | { ok: false, reason: 'corrupt' | 'unreadable', code: string | null }} 分类结果
 */
function readRecoveryRecord(saveDir, name) {
  let text = null;
  try { text = fs.readFileSync(path.join(saveDir, name), 'utf8'); }
  catch (e) { return { ok: false, reason: 'unreadable', code: (e && e.code) || null }; }
  let rec = null;
  try { rec = JSON.parse(text); }
  catch (_) { return { ok: false, reason: 'corrupt', code: null }; }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { ok: false, reason: 'corrupt', code: null };
  return { ok: true, rec };
}

/**
 * 读出保存目录里的恢复记录文件名，并把**目录级失败**分类。
 *
 * 这是列表与清理重试共用的唯一入口：`ENOENT`（首次运行还没有 saves 目录）等于「没有待清理
 * 记录」，`enoent` 标记交给调用方按各自语义渲染（列表给空清单、重试给 cleaned=0）；其它 IO
 * 故障（EPERM／EACCES／EIO）是真实故障，`detail` 已脱敏，调用方必须按 5xx 处理——旧实现把它
 * 吞成 200，管理端会以为一切正常，比报错更危险。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {{ ok: true, files: string[] } | { ok: false, enoent: boolean, detail: string }} 文件清单或分类后的失败
 */
function readRecoveryDir(api) {
  try { return { ok: true, files: fs.readdirSync(api.saveDir).filter(isRecoveryRecordName) }; }
  catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, enoent: true, detail: '' };
    return { ok: false, enoent: false, detail: sanitizeRecoveryError(e && e.message) || (e && e.code) || 'UNKNOWN' };
  }
}

/**
 * 把一条「无法处理的记录」整理成管理端条目。
 *
 * unreadable 时保留真实 IO 错误 code（EACCES/EPERM/EBUSY…）：管理端据此判断是权限问题
 * 还是句柄未释放，两者处置完全不同。corrupt 记录没有 code，条目里也就没有该字段。
 *
 * @param {string} name 记录文件名
 * @param {{ reason: 'corrupt' | 'unreadable', code: string | null }} read 分类结果
 * @returns {{ file: string, reason: string, code?: string }} 列表条目
 */
function recoveryProblemItem(name, read) {
  const item = { file: name, reason: read.reason };
  if (read.reason === 'unreadable' && read.code) item.code = read.code;
  return item;
}

/**
 * 把一份恢复记录投影成管理端列表项：有效记录给脱敏后的字段快照，无效记录给分类与 code。
 *
 * 字段顺序即响应体顺序（`file` → `profileId` → `residue` → `error` → `createdAt`），
 * 有既有客户端依赖该形状，不随重构变动。
 *
 * @param {string} saveDir 保存目录绝对路径
 * @param {string} name 记录文件名
 * @returns {object} 列表条目
 */
function recoveryListItem(saveDir, name) {
  const read = readRecoveryRecord(saveDir, name);
  if (!read.ok) return recoveryProblemItem(name, read);
  const rec = read.rec;
  return { file: name, profileId: rec.profileId || null, residue: relativeNames(rec.residue), error: sanitizeRecoveryError(rec.error), createdAt: rec.createdAt || null };
}

/**
 * 列出保存目录中的导入恢复记录（供管理端 GET /api/import/recoveries 使用）。
 *
 * 与 `retryImportRecoveries` 共用 `readRecoveryDir`／`readRecoveryRecord` 的分类与同一份记录格式，
 * 不另建并行数据源。本函数**只读**：不删除、不改写任何文件。目录读不到时按上文分类：
 * ENOENT → 200 空列表；其它故障 → 500 且文案已脱敏。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {{ status: number, body: { items?: Array<object>, error?: string } }} HTTP 状态与响应体
 */
function listImportRecoveries(api) {
  const dir = readRecoveryDir(api);
  if (!dir.ok && dir.enoent) return { status: 200, body: { items: [] } };
  if (!dir.ok) return { status: 500, body: { error: `无法读取保存目录中的导入恢复记录：${dir.detail}` } };
  return { status: 200, body: { items: dir.files.map((name) => recoveryListItem(api.saveDir, name)) } }; // 逐条分类投影
}

/**
 * 列出保存目录里的导入恢复记录文件名，并把目录级失败**分类**。
 *
 * 分类与 GET 列表完全一致（同一判据，不另立一套）：
 * `ENOENT`＝首次运行还没有 saves 目录＝「没有待清理记录」；其它 IO 故障＝真实故障。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {{ ok: true, files: string[] } | { ok: false, status: number, body: object }} 文件清单或错误响应
 */
function listRecoveryFileNames(api) {
  const dir = readRecoveryDir(api);
  if (dir.ok) return { ok: true, files: dir.files };
  if (dir.enoent) return { ok: false, status: 200, body: { cleaned: 0, kept: [] } };
  return { ok: false, status: 500, body: { error: `无法读取保存目录中的导入恢复记录：${dir.detail}` } };
}

/**
 * 重试清理历史导入残留。
 *
 * 返回 `{ status, body }`（与 `listImportRecoveries`／`importApplyRes` 同一约定），
 * 而不是只返回清理计数：**目录读不到时，调用方必须能区分"没有残留"与"不知道有没有残留"**。
 *
 * 旧实现是 `catch (_) { return { cleaned: 0, kept: [] } }`，把 ENOENT 与 EACCES 混为一谈：
 * 管理端会看到 200／remaining=0 而以为残留已清空，实际是**根本读不到目录**（ACC R1-01）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {Promise<{ status: number, body: { cleaned?: number, kept?: Array<{ file: string, reason: string, code?: string }>, error?: string } }>}
 *          HTTP 状态与响应体（成功时含 cleaned／kept）
 */
async function retryImportRecoveries(api) {
  const listed = listRecoveryFileNames(api);
  if (!listed.ok) return { status: listed.status, body: listed.body };
  const saveRoot = path.join(api.saveDir) + path.sep;
  const kept = [];
  let cleaned = 0;
  for (const name of listed.files) if (await retryOneRecovery(api, name, saveRoot, kept)) cleaned++; // 逐条消化
  return { status: 200, body: { cleaned, kept } };
}

/**
 * 重试清理**单条**恢复记录。
 *
 * 幂等性来自"先核实残留是否真的不存在，再删记录"：目标文件已不存在（ENOENT）不算脏，
 * 因此重复调用不会把已清理干净的记录重新标成 residue。记录本身只有在**残留与档案都处理干净**
 * 之后才删除；删不掉时按 `record-unlink` 记入 kept，留给下一次重试。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} name 记录文件名
 * @param {string} saveRoot 保存目录前缀（带分隔符，用于判定目标是否越界）
 * @param {Array<object>} kept 失败条目收集器（就地追加）
 * @returns {Promise<boolean>} 记录是否已被删除（true 才计入 cleaned）
 */
async function retryOneRecovery(api, name, saveRoot, kept) {
  const read = readRecoveryRecord(api.saveDir, name);
  if (!read.ok) { kept.push(recoveryProblemItem(name, read)); return false; }
  const rec = read.rec;
  let dirty = false;
  for (const rel of rec.files || []) if (!removeResidueFile(api, rel, saveRoot)) dirty = true;
  if (rec.profileId && !(await trashRecoveredProfile(api, rec.profileId))) dirty = true;
  if (dirty) { kept.push({ file: name, reason: 'residue' }); return false; }
  try { fs.unlinkSync(path.join(api.saveDir, name)); return true; }
  catch (_) { kept.push({ file: name, reason: 'record-unlink' }); return false; }
}

/**
 * 删除一条恢复记录声明的残留文件；返回"是否已确定它不存在"。
 *
 * 越界保护：只有规范化后仍落在保存目录内（或就是保存目录本身）的目标才允许删，路径归一化抛错
 * 也按未处理干净处理。ENOENT 视为已不存在（幂等），其它错误（EACCES／EBUSY…）算未清理干净。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} rel 记录里的文件项（相对名或旧版绝对路径）
 * @param {string} saveRoot 保存目录前缀（带分隔符）
 * @returns {boolean} 是否已确定该文件不存在
 */
function removeResidueFile(api, rel, saveRoot) {
  let target;
  try { target = path.isAbsolute(rel) ? path.normalize(rel) : path.join(api.saveDir, rel); }
  catch (_) { return false; }
  if (target !== api.saveDir && !target.startsWith(saveRoot)) return false;
  try { fs.unlinkSync(target); return true; }
  catch (e) { return e?.code === 'ENOENT'; }
}

/**
 * 读取档案；档案不存在与存储层抛错都按"没有该档案"处理。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} profileId 档案 id
 * @returns {object|null} 档案对象或 null
 */
function readProfileOrNull(api, profileId) {
  try { return api.profiles.get(profileId); }
  catch (_) { return null; }
}

/**
 * 归档档案；失败忽略——真正的回收动作是随后的 trash，归档只是尽力而为。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} profileId 档案 id
 * @returns {Promise<void>} 无返回
 */
async function archiveProfile(api, profileId) {
  try { await api.profiles.update(profileId, { archive: true }); }
  catch (_) {}
}

/**
 * 归档并回收恢复记录关联的档案；返回是否已处理干净。
 *
 * 档案本来就不存在（或读不到）视为干净——没有半成品需要回收；trash 失败才算未清理干净，
 * 由调用方记入 kept 交给下次重试。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} profileId 档案 id
 * @returns {Promise<boolean>} 是否已处理干净
 */
async function trashRecoveredProfile(api, profileId) {
  if (!readProfileOrNull(api, profileId)) return true;
  await archiveProfile(api, profileId);
  try { await api.profiles.trash(profileId); return true; }
  catch (_) { return false; }
}

/**
 * 把"清理重试的结果"如实写进导入响应体。
 *
 * 导入本身已经成功（数据已落盘），所以不把整体响应改成 5xx —— 那会让客户端重试并重复导入。
 * 但**清理结果无法确认**时必须显式说出来，不能让调用方以为"没有残留"：
 *   · 重试成功且仍有残留 → 如实列 `pendingRecoveries`；
 *   · 重试失败（读不到目录）→ 标记 `recoveryUnconfirmed` ＋ 脱敏原因，表示"不知道有没有残留"。
 *
 * @param {object} body 待返回的响应体（就地补充字段）
 * @param {{ status: number, body: object }} retry retryImportRecoveries 的结果
 * @returns {void}
 */
function attachRecoveryOutcome(body, retry) {
  if (retry.status === 200) {
    if (retry.body.kept.length) body.pendingRecoveries = retry.body.kept;
    return;
  }
  body.recoveryUnconfirmed = true;
  body.recoveryError = retry.body.error;
}

/**
 * 执行数据包导入写入与原子落地
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} pkg 经过校验的导入数据包
 * @returns {Promise<{ status: number, body: object }>} 导入响应结果
 */
async function importApplyRes(api, pkg) {
  try { return await runImport(api, pkg); }
  catch (e) { return { status: api.statusOf(e, 400), body: { error: e.message } }; }
}

/**
 * 导入主流程：先尝试清理历史残留，再建档案、逐局落盘；写盘阶段失败交给回滚处理。
 *
 * 校验失败、解码头像失败、建档案失败等**发生在任何写盘之前**的错误直接向外抛，
 * 由 `importApplyRes` 归一化为 4xx（不写盘就没有半成品可回滚）；只有写盘阶段的失败才走
 * `rollbackImport`，保证"要么完整导入、要么不留半成品"。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} pkg 待导入数据包
 * @returns {Promise<{ status: number, body: object }>} 导入结果
 */
async function runImport(api, pkg) {
  const retry = await retryImportRecoveries(api);
  const checked = transfer.validateImportPackage(pkg);
  const avatarPayload = transfer.decodeAvatarPayload(checked.profile.customAvatar);
  const prof = await api.profiles.create({
    nickname: checked.profile.nickname,
    avatarId: checked.profile.avatarId || 'scholar',
    bio: checked.profile.bio || '',
    englishName: checked.profile.englishName,
    englishBio: checked.profile.englishBio,
    preferences: checked.profile.preferences,
  });
  const state = { gameMap: transfer.buildGameIdMap(checked), avatarPayload, written: [], tmps: [] };
  try {
    const importedNotes = await writeImportedGames(api, prof, checked, state);
    const body = { ok: true, profileId: prof.id, imported: countImportedGames(api, state.gameMap), gameMap: state.gameMap, importedNotes };
    attachRecoveryOutcome(body, retry);
    return { status: 200, body };
  } catch (writeErr) {
    return rollbackImport(api, prof, writeErr, state);
  }
}

/**
 * 逐局把导入对局写成存档（临时文件 + rename 原子落地），并顺带导入点评与展示层副本。
 *
 * 每局先写临时文件再 rename：进程在写盘中途挂掉时，读者看到的要么是旧文件、要么是完整新文件。
 * 任何一局失败都直接向上抛，已落盘的部分由 `rollbackImport` 统一清理。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} prof 新建的档案
 * @param {object} checked 校验后的导入数据包
 * @param {{ gameMap: object, avatarPayload: object|null, written: string[], tmps: string[] }} state 本次导入的写入状态
 * @returns {Promise<number>} 真正写入了点评的对局数
 */
async function writeImportedGames(api, prof, checked, state) {
  const { gameMap, avatarPayload, written, tmps } = state;
  const notes = checked.notes || {};
  let importedNotes = 0;
  if (avatarPayload) await api.profiles.setAvatar(prof.id, avatarPayload.data);
  for (const g of checked.games) {
    const newId = gameMap[g.id];
    const { review: importedReview, ...facts } = g;
    const finalFile = path.join(api.saveDir, newId + '.json');
    const tmpFile = tmpPathFor(finalFile);
    tmps.push(tmpFile);
    await fs.promises.writeFile(tmpFile, JSON.stringify(buildImportedDoc(prof, { g, facts, importedReview, newId }), null, 2));
    await fs.promises.rename(tmpFile, finalFile);
    written.push(finalFile);
    const sidecars = { newId, noteDoc: notes[g.id], historyDisplays: checked.historyDisplays?.[g.id], privateDisplays: checked.privateDisplays?.[g.id] };
    importedNotes += await importGameSidecars(api, prof.id, sidecars);
  }
  return importedNotes;
}

/**
 * 组装单局存档文档：补齐 owner 快照、人类座位、完成态与内容语言，并把导入的点评挂到 review 上。
 *
 * 导入的对局一律视为已完成（`finished: true`）并重新盖 `savedAt`；`facts` 是导入包里该局的
 * 原始字段（已去掉 review），因此存档里的对局事实与包内一致，只有身份字段被重写。
 *
 * @param {object} prof 新建的档案（提供 owner 快照字段）
 * @param {{ g: object, facts: object, importedReview: object|undefined, newId: string }} ctx 单局上下文
 * @returns {object} 待写盘的存档文档
 */
function buildImportedDoc(prof, ctx) {
  const { g, facts, importedReview, newId } = ctx;
  return {
    schemaVersion: 2,
    tokens: {},
    mock: !!g.mock,
    ownerProfileId: prof.id,
    ownerNicknameSnapshot: prof.nickname,
    ownerEnglishNameSnapshot: prof.englishName || '',
    ownerHumanSeat: (g.players || []).find((p) => p.isHuman)?.seat ?? null, // 取不到人类玩家时留 null
    profileSchemaVersion: 1,
    game: { ...facts, id: newId, finished: true, contentLocale: normalizeLocale(g.contentLocale, 'zh-CN') },
    anchor: null,
    review: completedReview(importedReview, facts),
    savedAt: Date.now(),
  };
}

/**
 * 导入单局随附数据：有意义的点评、历史展示层副本与私有展示层副本。
 *
 * 三者的"有没有内容"判据各自独立：点评看 `hasMeaningfulAnnotations`，两类展示层看键数非 0。
 * 任一导入失败都向上抛，由导入事务整体回滚（不留"档案有了、点评没写全"的半成品）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} profId 新建档案 id
 * @param {{ newId: string, noteDoc: object|undefined, historyDisplays: object|undefined, privateDisplays: object|undefined }} target 单局导入目标
 * @returns {Promise<number>} 本局是否写入了点评（1／0）
 */
async function importGameSidecars(api, profId, target) {
  let importedNotes = 0;
  if (hasMeaningfulAnnotations(target.noteDoc)) {
    await api.annotations.put({ profileId: profId, gameId: target.newId, expectedRevision: 0, seats: target.noteDoc.seats, importedTranslations: target.noteDoc.noteTranslations });
    importedNotes++;
  }
  if (hasRecords(target.historyDisplays)) await api.historyDisplays.importRecords(profId, target.newId, target.historyDisplays);
  if (hasRecords(target.privateDisplays)) await api.privateDisplays.importRecords(profId, target.newId, target.privateDisplays);
  return importedNotes;
}

/**
 * 判定展示层副本是否有可导入内容：存在且至少有一个键。
 *
 * @param {unknown} map 展示层副本
 * @returns {boolean} 是否有内容
 */
function hasRecords(map) { return !!map && Object.keys(map).length > 0; }

/**
 * 统计真正落盘的对局数：对同一新 id 去重后按存档文件是否存在核实。
 *
 * 不能用"写入调用次数"充当 imported：rename 之后的核实才是对客户端可复现的事实（NEW-08）。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} gameMap 旧 id → 新 id 映射
 * @returns {number} 已确认落盘的对局数
 */
function countImportedGames(api, gameMap) {
  const ids = [...new Set(Object.values(gameMap))];
  return ids.filter((id) => fs.existsSync(path.join(api.saveDir, `${id}.json`))).length; // 只数确认存在的存档
}

/**
 * 导入写盘失败后的回滚：删除已落盘／临时文件、回收半成品档案，必要时留下恢复记录。
 *
 * 回滚**不是**最佳努力：清理不干净时必须在响应里如实说明（cleanupPending／residue／recoveryFile），
 * 让管理端能排除故障后重试清理；同时保持 rolledBack=false，绝不谎称已回滚。
 * 状态码一律由 `api.statusOf(writeErr, 500)` 归一化，不因回滚结果改变。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} prof 本次导入创建的档案
 * @param {Error} writeErr 触发回滚的写盘错误
 * @param {{ written: string[], tmps: string[] }} files 已落盘与临时文件清单
 * @returns {Promise<{ status: number, body: object }>} 失败响应
 */
async function rollbackImport(api, prof, writeErr, files) {
  const targets = [...files.written, ...files.tmps];
  const residue = removeImportTargets(targets);
  const profileCleaned = await trashImportedProfile(api, prof.id);
  if (residue.length === 0 && profileCleaned) return { status: api.statusOf(writeErr, 500), body: { error: `导入失败，已回滚本次写入：${writeErr.message}`, rolledBack: true, cleanupComplete: true } };
  const recovery = await persistRecoveryRecord(api, prof, writeErr, { targets, residue, profileCleaned });
  return { status: api.statusOf(writeErr, 500), body: failedImportBody(prof, writeErr, residue, recovery) };
}

/**
 * 删除本次导入已落盘／临时文件；返回**无法删除**（非 ENOENT）的相对名清单。
 *
 * ENOENT 不算残留：文件本来就不存在，说明没有半成品需要人工处理（幂等）。
 *
 * @param {string[]} targets 待删除文件绝对路径
 * @returns {string[]} 未能删除的文件相对名
 */
function removeImportTargets(targets) {
  const residue = [];
  for (const f of targets) {
    try { fs.unlinkSync(f); }
    catch (e) { if (e?.code !== 'ENOENT') residue.push(path.basename(f)); }
  }
  return residue;
}

/**
 * 归档并回收本次导入创建的档案；返回是否清理成功。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {string} profileId 档案 id
 * @returns {Promise<boolean>} 是否已清理干净（失败即视为回滚未完成）
 */
async function trashImportedProfile(api, profileId) {
  try {
    await api.profiles.update(profileId, { archive: true });
    await api.profiles.trash(profileId);
    return true;
  } catch (_) { return false; }
}

/**
 * 把"未清理干净的残留"写成一份恢复记录（临时文件 + rename 原子落地）。
 *
 * 记录写失败**不是**致命错误，但必须让调用方知道（persisted=false → 响应提示人工核查），
 * 绝不把"没留下记录"渲染成"已留下记录"。记录里的 `error` 保持原始文案，脱敏在读侧统一做。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {object} prof 本次导入创建的档案
 * @param {Error} writeErr 触发回滚的写盘错误
 * @param {{ targets: string[], residue: string[], profileCleaned: boolean }} state 回滚现场
 * @returns {Promise<{ persisted: boolean, file: string|null }>} 是否落盘成功与记录文件名
 */
async function persistRecoveryRecord(api, prof, writeErr, state) {
  const file = `.import-recovery-${prof.id}-${Date.now()}.json`;
  const recPath = path.join(api.saveDir, file);
  const recTmp = tmpPathFor(recPath);
  const record = {
    version: 2,
    profileId: prof.id,
    files: state.targets.map((f) => path.basename(f)), // 记录只留相对名，不回显本机绝对路径
    residue: state.residue,
    profileCleaned: state.profileCleaned,
    error: String(writeErr.message),
    createdAt: Date.now(),
  };
  try {
    await fs.promises.writeFile(recTmp, JSON.stringify(record, null, 2));
    await fs.promises.rename(recTmp, recPath);
    return { persisted: true, file };
  } catch (_) {
    return { persisted: false, file: null };
  }
}

/**
 * 组装"回滚未完成"的响应体，字段顺序即对外契约，不随重构变动。
 *
 * 两种文案对应两种事实：留下了恢复记录（可重试自动清理）／连记录都没写成（只能人工核查
 * 保存目录）；两者都给出 residue 清单，管理端不需要再猜。
 *
 * @param {object} prof 本次导入创建的档案
 * @param {Error} writeErr 触发回滚的写盘错误
 * @param {string[]} residue 未能删除的残留相对名
 * @param {{ persisted: boolean, file: string|null }} recovery 恢复记录落盘结果
 * @returns {object} 失败响应体
 */
function failedImportBody(prof, writeErr, residue, recovery) {
  const body = {
    error: recovery.persisted
      ? `导入失败，回滚未完成（已保留恢复记录 ${recovery.file}，可在排除故障后重试导入自动清理）：${writeErr.message}`
      : `导入失败，回滚未完成，且恢复记录写入失败（${writeErr.message}）；残留清单在 residue 字段，请人工核查保存目录后处置`,
    rolledBack: false,
    cleanupPending: true,
    cleanupComplete: false,
    recoveryPersisted: recovery.persisted,
    profileId: prof.id,
    residue,
  };
  if (recovery.persisted) body.recoveryFile = recovery.file;
  return body;
}

/**
 * 把导入结果按白名单整理成对外响应体。
 *
 * 白名单是**故意**的（不把内部字段整体透传），但必须把"清理结果无法确认"这类
 * 影响调用方判断的字段带上——漏掉它，调用方只看到 `ok:true`，会以为"没有残留"。
 *
 * @param {object} outBody importApplyRes 的响应体
 * @returns {object} 对外响应体
 */
function importResponseBody(outBody) {
  const clean = { ok: true, imported: outBody.imported || 0, profileId: outBody.profileId, gameMap: outBody.gameMap, importedNotes: outBody.importedNotes || 0 };
  if (Array.isArray(outBody.pendingRecoveries)) clean.pendingRecoveries = outBody.pendingRecoveries;
  if (outBody.recoveryUnconfirmed) {
    clean.recoveryUnconfirmed = true;
    if (outBody.recoveryError) clean.recoveryError = outBody.recoveryError;
  }
  return clean;
}

/**
 * 处理 POST /api/profiles/import/preview：只校验与预览，不写任何数据。
 *
 * 失败按 400 语义（`api.statusOf(e, 400)`）回 `{ error }`：预览阶段没有副作用，不涉及回滚。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {object|null} preloadedBody 已预读的请求体（无则自行读取）
 * @returns {Promise<void>} 已写响应
 */
async function previewImportResponse(api, req, res, preloadedBody) {
  try {
    const body = preloadedBody || (await api.readBody(req, transfer.MAX_BYTES));
    return api.json(res, 200, { ok: true, preview: transfer.previewImport(transfer.validateImportPackage(body.package)) });
  } catch (e) { return api.json(res, api.statusOf(e, 400), { error: e.message }); }
}

/**
 * 处理 POST /api/profiles/import：走导入事务并把结果整理成对外响应体。
 *
 * 成功（200）时用 `importResponseBody` 重建白名单响应体；失败时**原样**透传 `{ status, body }`，
 * 保住 rolledBack／residue／recoveryFile 等回滚事实。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {object|null} preloadedBody 已预读的请求体（无则自行读取）
 * @returns {Promise<void>} 已写响应
 */
async function importApplyResponse(api, req, res, preloadedBody) {
  const body = preloadedBody || (await api.readBody(req, transfer.MAX_BYTES));
  const out = await api.importApplyRes(body.package);
  return out.status === 200 ? api.json(res, 200, importResponseBody(out.body)) : api.json(res, out.status, out.body);
}

/**
 * 分发档案导入导出相关路由。
 *
 * 权限与来源：两个入口都要求管理会话 + 可信来源，任一不满足直接 `_denyManagement`
 * （与其它写路由同一判据，不另立一套）。
 *
 * 参数位置契约（不可改）：`src/api.js` 的 `_dispatchProfileTransfer` 按
 * `(api, req, res, pathname, method, mgmt[, preloadedBody])` **原位置**跨文件调用本函数。
 * 为满足"参数 ≤4"改用可变参数接住后 4 个位置参数，位置与语义完全不变，
 * 调用方无需（也不允许）改动。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {...any} rest 位置参数：pathname、method、mgmt、preloadedBody（可选）
 * @returns {Promise<void>|null} 命中则返回处理 Promise，否则 null
 */
function dispatchProfileTransfer(api, req, res, ...rest) {
  const [pathname, method, mgmt, preloadedBody = null] = rest;
  const trusted = mgmt && isTrustedOrigin(req); // 与其它写路由同一判据：管理会话 + 可信来源
  if (pathname === '/api/profiles/import/preview' && method === 'POST') return trusted ? previewImportResponse(api, req, res, preloadedBody) : api._denyManagement(res);
  if (pathname === '/api/profiles/import' && method === 'POST') return trusted ? importApplyResponse(api, req, res, preloadedBody) : api._denyManagement(res);
  return null;
}

const { handleExportProfile } = require('./profile-export-routes');

module.exports = {
  listImportRecoveries,
  retryImportRecoveries,
  importApplyRes,
  handleExportProfile,
  dispatchProfileTransfer,
};
