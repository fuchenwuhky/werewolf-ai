/**
 * @file profile-transfer-routes.js - 玩家档案与对局存档导出、导入与失败回滚
 * @description 处理 GET /api/profiles/:id/export, POST /api/profiles/import, POST /api/profiles/import/preview 以及残留恢复。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const transfer = require('../../profiles/transfer');
const { isTrustedOrigin } = require('../../auth');
const { hasMeaningfulAnnotations } = require('../../annotations/store');
const { normalizeLocale } = require('../../../web/shared/locale-state');
const { completedReview } = require('../../reviews/transfer');
const { tmpPathFor } = require('../../tmp-files');

/**
 * 重试清理历史导入残留
 *
 * @param {import('../../api').Api} api API 服务器实例
 * @returns {Promise<{ cleaned: number, kept: Array<{ file: string, reason: string }> }>} 清理结果
 */
async function retryImportRecoveries(api) {
  let files = [];
  try {
    files = fs.readdirSync(api.saveDir).filter((f) => f.startsWith('.import-recovery-') && f.endsWith('.json'));
  } catch (_) {
    return { cleaned: 0, kept: [] };
  }
  const kept = [];
  let cleaned = 0;
  const saveRoot = path.join(api.saveDir) + path.sep;

  for (const name of files) {
    const full = path.join(api.saveDir, name);
    let rec = null;
    try {
      rec = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (_) {
      kept.push({ file: name, reason: 'corrupt' });
      continue;
    }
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
  return { cleaned, kept };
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
      if (retry.kept.length) body.pendingRecoveries = retry.kept;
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
      if (out.status === 200) {
        const clean = {
          ok: true,
          imported: out.body.imported || 0,
          profileId: out.body.profileId,
          gameMap: out.body.gameMap,
          importedNotes: out.body.importedNotes || 0,
        };
        if (Array.isArray(out.body.pendingRecoveries)) clean.pendingRecoveries = out.body.pendingRecoveries;
        return api.json(res, 200, clean);
      }
      return api.json(res, out.status, out.body);
    })();
  }
  return null;
}

const { handleExportProfile } = require('./profile-export-routes');

module.exports = {
  retryImportRecoveries,
  importApplyRes,
  handleExportProfile,
  dispatchProfileTransfer,
};

