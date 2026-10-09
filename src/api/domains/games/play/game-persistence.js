/**
 * @file game-persistence.js - 对局存档生命周期、崩溃一致性与内存驱逐
 * @description 封装原子存盘（脏标记+tmp重命名）、定期落盘等待、LRU/TTL 内存治理与状态机驱动。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { runGame } = require('../../../../engine/phases/flow');
const { loadSaveDocHelper, rebuildFromAnchorHelper } = require('./game-anchor');

/**
 * 序列化存档元数据（进行中剥离 events 以减小体积，终局保留以备复盘）
 *
 * @param {import('../../engine/game').Game} game 对局实例
 * @returns {object} 元数据对象
 */
function saveMeta(game) {
  if (game.finished) return game.toJSON();
  const { events, ...meta } = game.toJSON();
  return meta;
}

/**
 * 构造待落盘的完整对局文档
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @returns {object} 完整 JSON 存档对象
 */
function buildSaveDocument(api, entry) {
  const game = entry.game;
  return {
    schemaVersion: 2,
    ownerProfileId: entry.ownerProfileId || null,
    ownerNicknameSnapshot: entry.ownerNicknameSnapshot || null,
    ownerEnglishNameSnapshot: entry.ownerEnglishNameSnapshot,
    ownerHumanSeat: entry.ownerHumanSeat ?? null,
    profileSchemaVersion: 1,
    tokens: entry.tokens,
    mock: !!entry.mock,
    game: game.started ? saveMeta(game) : { ...game.toJSON(), rngState: game.rng.state() },
    anchor: game._anchor || null,
    review: entry.review || null,
    ...(entry.creationRequest ? { creationRequest: entry.creationRequest } : {}),
    savedAt: Date.now(),
  };
}

/**
 * 异步原子写单局存档（脏标记跳过空转、写 tmp 再 rename 保证崩溃一致性）
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @param {{ force?: boolean }} [options={}] 强制写盘选项
 * @returns {Promise<boolean>} 是否成功写入磁盘
 */
async function saveGameDoc(api, entry, { force = false } = {}) {
  const game = entry.game;
  const reviewRevision = entry.reviewRevision || 0;
  const review = entry.review;
  const stamp = `${game.seq}|${game.day}|${game.phase}|${game.finished ? 1 : 0}|${game.paused ? 1 : 0}|${game.winner || ''}|${reviewRevision}`;
  if (!force && entry.savedStamp === stamp) return false;
  if (entry.saving) {
    entry.pendingSave = true;
    return entry.savePromise || false;
  }
  entry.saving = true;
  entry.savePromise = (async () => {
    let doc;
    try {
      doc = JSON.stringify(buildSaveDocument(api, entry));
    } catch (e) {
      entry.saving = false;
      entry.saveFailed = true;
      if (entry.review === review && review?.status === 'done') {
        entry.reviewPersistence = entry.reviewJobSaved ? 'recovery' : 'failed';
      }
      api.logger.warn('api', `存档序列化失败 ${game.id}: ${e.message}`);
      return false;
    }
    const file = path.join(api.saveDir, `${game.id}.json`);
    const tmp = `${file}.tmp`;
    try {
      await fs.promises.writeFile(tmp, doc);
      await fs.promises.rename(tmp, file);
      entry.savedStamp = stamp;
      entry.savedReviewRevision = reviewRevision;
      if (entry.review === review && review?.status === 'done') entry.reviewPersistence = 'saved';
      entry.saveFailed = false;
    } catch (e) {
      api.logger.warn('api', `存档失败 ${game.id}: ${e.message}`);
      entry.saveFailed = true;
      if (entry.review === review && review?.status === 'done') {
        entry.reviewPersistence = entry.reviewJobSaved ? 'recovery' : 'failed';
      }
      return false;
    } finally {
      entry.saving = false;
      entry.savePromise = null;
      if (entry.pendingSave) {
        entry.pendingSave = false;
        saveGameDoc(api, entry, { force: true });
      }
    }
    return true;
  })();
  return entry.savePromise;
}

/**
 * 清理内存中过期或超限的空闲对局
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} [options={}] 清理参数（ttlMs, maxEntries）
 * @returns {number} 被驱逐的对局数
 */
function pruneGamesEntries(api, { ttlMs = 30 * 60 * 1000, maxEntries = 50 } = {}) {
  const now = Date.now();
  let dropped = 0;
  for (const [id, e] of [...api.games]) {
    if (e.running || e.review?.status === 'running' || ['pending', 'failed'].includes(e.reviewPersistence)) continue;
    const idle = now - (e.lastAccess || e.createdAt || now);
    if (idle > ttlMs) {
      api.games.delete(id);
      api.closeStreams(id, 'evicted');
      dropped++;
    }
  }
  if (api.games.size > maxEntries) {
    const victims = [...api.games.entries()]
      .filter(([, e]) => !e.running && e.review?.status !== 'running' && !['pending', 'failed'].includes(e.reviewPersistence))
      .sort((a, b) => (a[1].lastAccess || 0) - (b[1].lastAccess || 0));
    for (const [id] of victims) {
      if (api.games.size <= maxEntries) break;
      api.games.delete(id);
      api.closeStreams(id, 'evicted');
      dropped++;
    }
  }
  if (dropped) api.logger.debug('api', `内存对局表清理 ${dropped} 个（剩 ${api.games.size}）`);
  return dropped;
}

/**
 * 终局落盘失败后的有界重试
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @returns {Promise<boolean>} 是否成功落盘
 */
async function saveFinalWithRetry(api, entry) {
  let ok = await saveGameDoc(api, entry, { force: true });
  for (let i = 0; !ok && i < 3; i++) {
    await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    ok = await saveGameDoc(api, entry, { force: true });
  }
  if (ok) {
    entry.saveFailed = false;
  } else {
    entry.saveFailed = true;
    api.logger.error('api', `终局存盘多次失败 ${entry.game.id}，已标记待补救`);
  }
  return ok;
}

/**
 * 局终反思沉淀：智能体提取本局经验教训并持久化至经验池
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 */
async function generateLessons(api, entry) {
  const ownerExperience = api.experienceFor(entry.ownerProfileId);
  if (!ownerExperience || !entry.game.finished || !entry.game.started) return;
  if (!entry.mock && !api.keyBindingValid()) {
    api.logger.warn('api', `跳过局后经验提炼：${entry.game.id} 密钥绑定失配（改地址未重输 Key）`);
    return;
  }
  const { game } = entry;
  const agents = [...game._agents.values()].filter((a) => typeof a.generateLessons === 'function');
  if (!agents.length) return;
  const run = async (agent) => {
    try {
      return { agent, lessons: await agent.generateLessons() };
    } catch (e) {
      api.logger.warn('ai', `${agent.player.seat}号 局终复盘失败（跳过）：${e.message}`, { gameId: game.id });
      return null;
    }
  };
  const results = game.parallelLlm && agents.length > 1
    ? await Promise.all(agents.map(run))
    : await (async () => {
        const out = [];
        for (const a of agents) out.push(await run(a));
        return out;
      })();
  for (const r of results) {
    if (!r || !r.lessons) continue;
    const added = ownerExperience.add(r.lessons);
    if (added) api.logger.info('api', `${r.agent.player.seat}号（${r.agent.player.role}）沉淀 ${added} 条跨局经验`, { gameId: game.id });
  }
}

/**
 * 驱动状态机运行至终局或挂起（处理暂停、异常退出与经验萃取）
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @param {string|null} [resumeFrom=null] 恢复阶段
 * @returns {object} 对局 Entry
 */
function driveGame(api, entry, resumeFrom = null) {
  const { game } = entry;
  runGame(game, { resumeFrom }).then(async () => {
    if (game.paused) {
      entry.running = false;
      await saveGameDoc(api, entry, { force: true });
      api.logger.warn('api', `对局 ${game.id} 已暂停（${game.paused.kind}/${game.paused.code}）：${game.paused.message}`, { gameId: game.id });
      return;
    }
    await saveFinalWithRetry(api, entry);
    entry.running = false;
    entry.finishedAt = Date.now();
    api.logger.closeGameLog(game.id);
    generateLessons(api, entry).catch((e) => {
      api.logger.warn('api', `经验生成失败（不影响对局）: ${e.message}`, { gameId: game.id });
    });
  }).catch(async (err) => {
    entry.error = String(err.stack || err.message || err);
    entry.running = false;
    api.logger.error('engine', `对局 ${game.id} 异常终止`, { stack: err.stack });
    await saveFinalWithRetry(api, entry);
  });
  return entry;
}

/**
 * 批量落盘所有进行中的对局（带在途 Promise 链收割）
 *
 * @param {import('../api').Api} api API 服务器实例
 * @returns {Promise<number>} 成功写入磁盘的局数
 */
async function saveActiveEntries(api) {
  pruneGamesEntries(api);
  const jobs = [];
  for (const entry of api.games.values()) {
    if (entry.game.started && (!entry.game.finished || entry.saveFailed)) {
      jobs.push(saveGameDoc(api, entry, { force: !!entry.saveFailed }).catch((e) => {
        api.logger.warn('api', `定时存档失败 ${entry.game.id}: ${e.message}`);
        return false;
      }));
    }
  }
  for (const entry of api.games.values()) {
    if (entry.savePromise) jobs.push(entry.savePromise.then(() => true).catch(() => false));
  }
  let results = await Promise.all(jobs);
  const seen = new Set();
  for (let round = 0; round < 50; round++) {
    const late = [];
    for (const entry of api.games.values()) {
      const p = entry.savePromise;
      if (p && !seen.has(p)) {
        seen.add(p);
        late.push(p.then(() => true).catch(() => false));
      }
    }
    if (!late.length) break;
    const r = await Promise.allSettled(late);
    results = results.concat(r.filter((x) => x.status === 'fulfilled').map((x) => x.value).filter(Boolean));
  }
  return results.filter(Boolean).length;
}

module.exports = {
  saveMeta,
  buildSaveDocument,
  saveGameDoc,
  pruneGamesEntries,
  loadSaveDocHelper,
  rebuildFromAnchorHelper,
  saveFinalWithRetry,
  generateLessons,
  driveGame,
  saveActiveEntries,
};
