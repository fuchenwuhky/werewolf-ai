/**
 * @file profile-transfer-routes.js - 玩家档案与对局存档导出、导入与失败回滚
 * @description 处理 GET /api/profiles/:id/export, POST /api/profiles/import, POST /api/profiles/import/preview 以及残留恢复。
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
  for (const one of list) {
    if (typeof one !== 'string' || !one.trim()) continue;
    out.push(path.isAbsolute(one) ? path.basename(one) : one);
  }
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
  try {
    text = fs.readFileSync(path.join(saveDir, name), 'utf8');
  } catch (e) {
    return { ok: false, reason: 'unreadable', code: (e && e.code) || null };
  }
  let rec = null;
  try {
    rec = JSON.parse(text);
  } catch (_) {
    return { ok: false, reason: 'corrupt', code: null };
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { ok: false, reason: 'corrupt', code: null };
  return { ok: true, rec };
}

/**
 * 列出保存目录中的导入恢复记录（供管理端 GET /api/import/recoveries 使用）。
 *
 * 与 `retryImportRecoveries` 共用 `readRecoveryRecord` 的分类与同一份记录格式，
 * 不另建并行数据源。本函数**只读**：不删除、不改写任何文件。
 *
 * 目录级失败要区分对待：`ENOENT`（首次运行还没有 saves 目录）等于「没有待清理记录」，
 * 返回 200 空列表；其它 IO 故障（EPERM／EACCES 等）是真实故障，必须 5xx —— 旧实现把它
 * 吞成 200 `{items:[]}`，管理端会以为一切正常，比报错更危险。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {{ status: number, body: { items?: Array<object>, error?: string } }} HTTP 状态与响应体
 */
function listImportRecoveries(api) {
  let files = [];
  try {
    files = fs.readdirSync(api.saveDir).filter((f) => f.startsWith('.import-recovery-') && f.endsWith('.json'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 200, body: { items: [] } };
    const detail = sanitizeRecoveryError(e && e.message) || (e && e.code) || 'UNKNOWN';
    return { status: 500, body: { error: `无法读取保存目录中的导入恢复记录：${detail}` } };
  }
  const items = [];
  for (const name of files) {
    const read = readRecoveryRecord(api.saveDir, name);
    if (!read.ok) {
      const item = { file: name, reason: read.reason };
      // 保留真实 IO 错误 code（EACCES/EPERM/EBUSY…）：管理端据此判断是权限问题还是句柄未释放
      if (read.reason === 'unreadable' && read.code) item.code = read.code;
      items.push(item);
      continue;
    }
    const rec = read.rec;
    items.push({
      file: name,
      profileId: rec.profileId || null,
      residue: relativeNames(rec.residue),
      error: sanitizeRecoveryError(rec.error),
      createdAt: rec.createdAt || null,
    });
  }
  return { status: 200, body: { items } };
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
  try {
    return {
      ok: true,
      files: fs.readdirSync(api.saveDir).filter((f) => f.startsWith('.import-recovery-') && f.endsWith('.json')),
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: false, status: 200, body: { cleaned: 0, kept: [] } };
    const detail = sanitizeRecoveryError(e && e.message) || (e && e.code) || 'UNKNOWN';
    return { ok: false, status: 500, body: { error: `无法读取保存目录中的导入恢复记录：${detail}` } };
  }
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
  const files = listed.files;
  const kept = [];
  let cleaned = 0;
  const saveRoot = path.join(api.saveDir) + path.sep;

  for (const name of files) {
    const full = path.join(api.saveDir, name);
    // 与 GET 列表共用分类：解析失败=corrupt，读不到=unreadable（旧实现把后者也标 corrupt）
    const read = readRecoveryRecord(api.saveDir, name);
    if (!read.ok) {
      const item = { file: name, reason: read.reason };
      if (read.reason === 'unreadable' && read.code) item.code = read.code;
      kept.push(item);
      continue;
    }
    const rec = read.rec;
    let dirty = false;
    for (const rel of rec.files || []) {
      let target = null;
      try {
        target = path.isAbsolute(rel) ? path.normalize(rel) : path.join(api.saveDir, rel);
      } catch (_) {
        dirty = true;
        continue;
      }
      if (target !== api.saveDir && !target.startsWith(saveRoot)) {
        dirty = true;
        continue;
      }
      try {
        fs.unlinkSync(target);
      } catch (e) {
        if (e?.code !== 'ENOENT') dirty = true;
      }
    }
    if (rec.profileId) {
      try {
        let prof = null;
        try {
          prof = api.profiles.get(rec.profileId);
        } catch (_) {
          prof = null;
        }
        if (prof) {
          try {
            await api.profiles.update(rec.profileId, { archive: true });
          } catch (_) {}
          await api.profiles.trash(rec.profileId);
        }
      } catch (_) {
        dirty = true;
      }
    }
    if (!dirty) {
      try {
        fs.unlinkSync(full);
        cleaned++;
      } catch (_) {
        kept.push({ file: name, reason: 'record-unlink' });
      }
    } else {
      kept.push({ file: name, reason: 'residue' });
    }
  }
  return { status: 200, body: { cleaned, kept } };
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
  try {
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
    const gameMap = transfer.buildGameIdMap(checked);
    const written = [];
    const tmps = [];

    try {
      if (avatarPayload) await api.profiles.setAvatar(prof.id, avatarPayload.data);
      const notes = checked.notes || {};
      let importedNotes = 0;

      for (const g of checked.games) {
        const newId = gameMap[g.id];
        const { review: importedReview, ...facts } = g;
        const doc = {
          schemaVersion: 2,
          tokens: {},
          mock: !!g.mock,
          ownerProfileId: prof.id,
          ownerNicknameSnapshot: prof.nickname,
          ownerEnglishNameSnapshot: prof.englishName || '',
          ownerHumanSeat: (g.players || []).find((p) => p.isHuman)?.seat ?? null,
          profileSchemaVersion: 1,
          game: { ...facts, id: newId, finished: true, contentLocale: normalizeLocale(g.contentLocale, 'zh-CN') },
          anchor: null,
          review: completedReview(importedReview, facts),
          savedAt: Date.now(),
        };
        const finalFile = path.join(api.saveDir, newId + '.json');
        const tmpFile = tmpPathFor(finalFile);
        tmps.push(tmpFile);
        await fs.promises.writeFile(tmpFile, JSON.stringify(doc, null, 2));
        await fs.promises.rename(tmpFile, finalFile);
        written.push(finalFile);

        const noteDoc = notes[g.id];
        if (hasMeaningfulAnnotations(noteDoc)) {
          await api.annotations.put({
            profileId: prof.id,
            gameId: newId,
            expectedRevision: 0,
            seats: noteDoc.seats,
            importedTranslations: noteDoc.noteTranslations,
          });
          importedNotes++;
        }
        const displays = checked.historyDisplays?.[g.id];
        if (displays && Object.keys(displays).length) await api.historyDisplays.importRecords(prof.id, newId, displays);
        const privateDisplays = checked.privateDisplays?.[g.id];
        if (privateDisplays && Object.keys(privateDisplays).length) {
          await api.privateDisplays.importRecords(prof.id, newId, privateDisplays);
        }
      }

      const importedGames = [...new Set(Object.values(gameMap))].filter((id) =>
        fs.existsSync(path.join(api.saveDir, `${id}.json`))
      ).length;
      const body = { ok: true, profileId: prof.id, imported: importedGames, gameMap, importedNotes };
      attachRecoveryOutcome(body, retry);
      return { status: 200, body };
    } catch (writeErr) {
      const targets = [...written, ...tmps];
      const residue = [];
      for (const f of targets) {
        try {
          fs.unlinkSync(f);
        } catch (e) {
          if (e?.code !== 'ENOENT') residue.push(path.basename(f));
        }
      }
      let profileCleaned = true;
      try {
        await api.profiles.update(prof.id, { archive: true });
        await api.profiles.trash(prof.id);
      } catch (_) {
        profileCleaned = false;
      }
      const cleanupComplete = residue.length === 0 && profileCleaned;
      let recoveryFile = null;
      let recoveryPersisted = false;

      if (!cleanupComplete) {
        recoveryFile = `.import-recovery-${prof.id}-${Date.now()}.json`;
        const recPath = path.join(api.saveDir, recoveryFile);
        const recTmp = tmpPathFor(recPath);
        try {
          await fs.promises.writeFile(
            recTmp,
            JSON.stringify(
              {
                version: 2,
                profileId: prof.id,
                files: targets.map((f) => path.basename(f)),
                residue,
                profileCleaned,
                error: String(writeErr.message),
                createdAt: Date.now(),
              },
              null,
              2
            )
          );
          await fs.promises.rename(recTmp, recPath);
          recoveryPersisted = true;
        } catch (_) {
          recoveryPersisted = false;
          recoveryFile = null;
        }
      }

      const status = api.statusOf(writeErr, 500);
      if (cleanupComplete) {
        return { status, body: { error: `导入失败，已回滚本次写入：${writeErr.message}`, rolledBack: true, cleanupComplete: true } };
      }
      const body = {
        error: recoveryPersisted
          ? `导入失败，回滚未完成（已保留恢复记录 ${recoveryFile}，可在排除故障后重试导入自动清理）：${writeErr.message}`
          : `导入失败，回滚未完成，且恢复记录写入失败（${writeErr.message}）；残留清单在 residue 字段，请人工核查保存目录后处置`,
        rolledBack: false,
        cleanupPending: true,
        cleanupComplete: false,
        recoveryPersisted,
        profileId: prof.id,
        residue,
      };
      if (recoveryPersisted) body.recoveryFile = recoveryFile;
      return { status, body };
    }
  } catch (e) {
    return { status: api.statusOf(e, 400), body: { error: e.message } };
  }
}

/**
 * 分发档案导入与预览路由
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req HTTP 请求对象
 * @param {import('node:http').ServerResponse} res HTTP 响应对象
 * @param {string} pathname 请求路径
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否持有管理权限
 * @returns {Promise<any>|null} 响应 Promise 或 null
 */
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
  const clean = {
    ok: true,
    imported: outBody.imported || 0,
    profileId: outBody.profileId,
    gameMap: outBody.gameMap,
    importedNotes: outBody.importedNotes || 0,
  };
  if (Array.isArray(outBody.pendingRecoveries)) clean.pendingRecoveries = outBody.pendingRecoveries;
  if (outBody.recoveryUnconfirmed) {
    clean.recoveryUnconfirmed = true;
    if (outBody.recoveryError) clean.recoveryError = outBody.recoveryError;
  }
  return clean;
}

/**
 * 分发档案导入导出相关路由。
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {string} pathname 路径
 * @param {string} method HTTP 方法
 * @param {boolean} mgmt 是否为管理会话
 * @param {object|null} [preloadedBody] 已预读的请求体
 * @returns {Promise<void>|null} 命中则返回处理 Promise，否则 null
 */
function dispatchProfileTransfer(api, req, res, pathname, method, mgmt, preloadedBody = null) {
  if (pathname === '/api/profiles/import/preview' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    return (async () => {
      try {
        const body = preloadedBody || (await api.readBody(req, transfer.MAX_BYTES));
        const pkg = transfer.validateImportPackage(body.package);
        return api.json(res, 200, { ok: true, preview: transfer.previewImport(pkg) });
      } catch (e) {
        return api.json(res, api.statusOf(e, 400), { error: e.message });
      }
    })();
  }
  if (pathname === '/api/profiles/import' && method === 'POST') {
    if (!mgmt || !isTrustedOrigin(req)) return api._denyManagement(res);
    return (async () => {
      const body = preloadedBody || (await api.readBody(req, transfer.MAX_BYTES));
      const out = await api.importApplyRes(body.package);
      if (out.status === 200) return api.json(res, 200, importResponseBody(out.body));
      return api.json(res, out.status, out.body);
    })();
  }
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

