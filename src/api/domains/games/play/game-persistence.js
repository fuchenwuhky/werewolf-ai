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
 * 约定：字段名与形状即存档格式契约（schemaVersion 2），只能增不能改；
 * savedAt 取构造时刻，是"文档生成时间"而非"落盘成功时间"。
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
 * 本轮写盘开始时的复盘引用是否仍是当前复盘、且该复盘已完成。
 *
 * 约定：复盘对象被替换或尚未跑完时一律为 false；调用方据此跳过持久化状态改写，
 * 避免把"后来者的结果"误记到本轮写盘上。
 *
 * @param {object} entry 内存对局 Entry
 * @param {object|undefined} review 本轮写盘开始时的复盘对象引用
 * @returns {boolean} 是否仍指向同一个已完成复盘
 */
function isSameDoneReview(entry, review) {
  return entry.review === review && review?.status === 'done';
}

/**
 * 标注复盘持久化结果。
 *
 * 约定：只有同一个已完成复盘才改写标记；recovery 表示该复盘的生成结果此前已单独落过盘、
 * 可由它恢复，failed 表示本轮既没写进存档、也没有可恢复的副本。
 *
 * @param {object} entry 内存对局 Entry
 * @param {object|undefined} review 本轮写盘开始时的复盘对象引用
 * @returns {void}
 */
function markReviewPersistence(entry, review) {
  if (isSameDoneReview(entry, review)) entry.reviewPersistence = entry.reviewJobSaved ? 'recovery' : 'failed';
}

/**
 * 写盘成功后的内存簿记。
 *
 * 约定：只在 rename 成功之后调用，保证内存里的"已落盘"标记永远不领先于磁盘事实；
 * 脏标记与复盘修订号同步更新，后续同状态写盘才会被正确跳过。
 *
 * @param {object} entry 内存对局 Entry
 * @param {string} stamp 本次写盘对应的脏标记
 * @param {number} reviewRevision 本次写盘对应的复盘修订号
 * @param {object|undefined} review 本轮写盘开始时的复盘对象引用
 * @returns {void}
 */
function commitSaveBookkeeping(entry, stamp, reviewRevision, review) {
  entry.savedStamp = stamp;
  entry.savedReviewRevision = reviewRevision;
  if (isSameDoneReview(entry, review)) entry.reviewPersistence = 'saved';
  entry.saveFailed = false;
}

/**
 * 存档收尾：释放在途标记，并在有排队请求时以强制模式补写一次。
 *
 * 约定：无论写盘成功还是失败都在 finally 中执行，保证 saving 不会被永久占用；
 * 补写不再 await（与旧实现一致），避免在 finally 里形成等待环。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @returns {void}
 */
function finishSave(api, entry) {
  entry.saving = false;
  entry.savePromise = null;
  if (entry.pendingSave) {
    entry.pendingSave = false;
    saveGameDoc(api, entry, { force: true });
  }
}

/**
 * 执行一次存档写盘：序列化 → 写临时文件 → 原子 rename 替换。
 *
 * 约定：序列化与写盘失败都不抛出，只记日志并置 saveFailed 后返回 false；
 * 失败时正式存档保持原样——临时文件不会被 rename，正式文件不会被截断或写坏。
 * 序列化失败不经过 finally，因此不消费 pendingSave，与旧实现逐字一致。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 内存对局 Entry
 * @param {{game: object, stamp: string, review: object|undefined, reviewRevision: number}} plan 本次写盘快照
 * @returns {Promise<boolean>} 是否成功写入磁盘
 */
async function writeSaveDocument(api, entry, plan) {
  const { game, stamp, review, reviewRevision } = plan;
  let doc;
  try {
    doc = JSON.stringify(buildSaveDocument(api, entry));
  } catch (e) {
    entry.saving = false;
    entry.saveFailed = true;
    markReviewPersistence(entry, review);
    api.logger.warn('api', `存档序列化失败 ${game.id}: ${e.message}`);
    return false;
  }
  const file = path.join(api.saveDir, `${game.id}.json`);
  const tmp = `${file}.tmp`;
  try {
    await fs.promises.writeFile(tmp, doc);
    await fs.promises.rename(tmp, file);
    commitSaveBookkeeping(entry, stamp, reviewRevision, review);
  } catch (e) {
    api.logger.warn('api', `存档失败 ${game.id}: ${e.message}`);
    entry.saveFailed = true;
    markReviewPersistence(entry, review);
    return false;
  } finally {
    finishSave(api, entry);
  }
  return true;
}

/**
 * 计算对局的脏标记：把"会改变存档内容"的状态压成一个可比较的字符串。
 *
 * 约定：只有序号、天数、阶段、终局/暂停标志、胜方与复盘修订号参与比较；
 * 标记相同即认为磁盘上的内容已是最新，可以跳过写盘（这是纯优化，不影响正确性）。
 *
 * @param {object} game 对局实例
 * @param {number} reviewRevision 当前复盘修订号
 * @returns {string} 脏标记
 */
function saveStampOf(game, reviewRevision) {
  const finished = game.finished ? 1 : 0;
  const paused = game.paused ? 1 : 0;
  return `${game.seq}|${game.day}|${game.phase}|${finished}|${paused}|${game.winner || ''}|${reviewRevision}`;
}

/**
 * 异步原子写单局存档（脏标记跳过空转、写 tmp 再 rename 保证崩溃一致性）
 *
 * 约定：同一局同一时刻只允许一个写盘在途；在途期间的新请求只置 pendingSave 并复用
 * 同一个 Promise，待收尾时再强制补写一次，因此调用方拿到的永远是"当前这轮"的结果。
 * 落盘顺序即调用顺序，不会出现两次写盘交错覆盖。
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
  const stamp = saveStampOf(game, reviewRevision);
  if (!force && entry.savedStamp === stamp) return false;
  if (entry.saving) {
    entry.pendingSave = true;
    return entry.savePromise || false;
  }
  entry.saving = true;
  entry.savePromise = writeSaveDocument(api, entry, { game, stamp, review, reviewRevision });
  return entry.savePromise;
}

/**
 * 判断某个内存对局当前是否可被驱逐。
 *
 * 约定：正在跑状态机的、正在复盘的一律保留；复盘持久化处于 pending/failed 的也要保留，
 * 否则会把"待补救的复盘"从内存里丢掉。
 *
 * @param {object} e 内存对局 Entry
 * @returns {boolean} 是否允许驱逐
 */
function isEvictableEntry(e) {
  if (e.running || e.review?.status === 'running') return false;
  return !['pending', 'failed'].includes(e.reviewPersistence);
}

/**
 * 对局的空闲时长（毫秒）。
 *
 * 约定：优先按最后访问时间计算；没有访问记录时退化为创建时间；两者都缺失时按"当前时刻"
 * 计算，即空闲时长 0（刚建立、不满足 TTL 条件）。
 *
 * @param {object} e 内存对局 Entry
 * @param {number} now 当前时间戳
 * @returns {number} 空闲毫秒数
 */
function idleMsOf(e, now) {
  return now - (e.lastAccess || e.createdAt || now);
}

/**
 * 按 TTL 驱逐空闲对局。
 *
 * 约定：先对内存表做快照再逐个删除，避免边遍历边删；删除后立即以 evicted 原因关闭
 * 该局事件流，保证客户端不会挂在已不存在的对局上。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {number} ttlMs 空闲阈值（毫秒）
 * @param {number} now 当前时间戳
 * @returns {number} 本轮驱逐数量
 */
function evictIdleEntries(api, ttlMs, now) {
  let dropped = 0;
  for (const [id, e] of [...api.games]) {
    if (!isEvictableEntry(e)) continue;
    if (idleMsOf(e, now) > ttlMs) {
      api.games.delete(id);
      api.closeStreams(id, 'evicted');
      dropped++;
    }
  }
  return dropped;
}

/**
 * 取超限驱逐的候选顺序：按最近访问时间从早到晚。
 *
 * 约定：只做筛选与排序，不改动内存表；运行中/复盘中/复盘待补救的对局不进入候选；
 * 缺失访问时间的按 0 处理，视作最久未用而优先驱逐。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @returns {Array<[string, object]>} [id, Entry] 候选列表
 */
function evictionCandidates(api) {
  return [...api.games.entries()]
    // 过滤回调：只保留可驱逐对局，运行中或复盘未落盘的一律不动
    .filter(([, e]) => isEvictableEntry(e))
    // 排序回调：最近访问时间早的排前面，优先被驱逐
    .sort((a, b) => (a[1].lastAccess || 0) - (b[1].lastAccess || 0));
}

/**
 * 超出上限时按候选顺序驱逐，直到回落到上限内。
 *
 * 约定：边删边判当前规模，规模一旦达标立即停止，不做多余驱逐；
 * 被驱逐的对局同样以 evicted 原因关闭事件流。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {number} maxEntries 内存对局数上限
 * @returns {number} 本轮驱逐数量
 */
function evictOverflowEntries(api, maxEntries) {
  let dropped = 0;
  for (const [id] of evictionCandidates(api)) {
    if (api.games.size <= maxEntries) break;
    api.games.delete(id);
    api.closeStreams(id, 'evicted');
    dropped++;
  }
  return dropped;
}

/**
 * 清理内存中过期或超限的空闲对局
 *
 * 约定：先按 TTL 清一轮，再在仍超限时按 LRU 清到上限内；运行中、复盘中、
 * 复盘待补救的对局永不驱逐。两轮驱逐数合并后记一条 debug 日志。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} [options={}] 清理参数（ttlMs, maxEntries）
 * @returns {number} 被驱逐的对局数
 */
function pruneGamesEntries(api, { ttlMs = 30 * 60 * 1000, maxEntries = 50 } = {}) {
  const now = Date.now();
  let dropped = evictIdleEntries(api, ttlMs, now);
  if (api.games.size > maxEntries) dropped += evictOverflowEntries(api, maxEntries);
  if (dropped) api.logger.debug('api', `内存对局表清理 ${dropped} 个（剩 ${api.games.size}）`);
  return dropped;
}

/**
 * 终局落盘失败后的有界重试
 *
 * 约定：最多再试 3 次，退避 300/600/900ms；全部失败才置 saveFailed 并写 error 日志，
 * 任一次成功即清除 saveFailed。重试期间不做并发保护，因为终局后该局已不再接受新写盘。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @returns {Promise<boolean>} 是否成功落盘
 */
async function saveFinalWithRetry(api, entry) {
  let ok = await saveGameDoc(api, entry, { force: true });
  for (let i = 0; !ok && i < 3; i++) {
    // 退避等待：第 i 次重试等待 (i+1)×300ms，给瞬时 IO 故障留出恢复窗口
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
 * 判断是否具备局终反思条件。
 *
 * 约定：经验池不可用、对局未开局或未终局时静默跳过；非 mock 对局还要求密钥绑定仍然有效，
 * 绑定失配时明确记警告后跳过（改地址未重输 Key 是常见原因）。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @param {object|undefined} ownerExperience 该档案的跨局经验池
 * @returns {boolean} 是否可以进行局终反思
 */
function canGenerateLessons(api, entry, ownerExperience) {
  if (!ownerExperience || !entry.game.finished || !entry.game.started) return false;
  if (entry.mock || api.keyBindingValid()) return true;
  api.logger.warn('api', `跳过局后经验提炼：${entry.game.id} 密钥绑定失配（改地址未重输 Key）`);
  return false;
}

/**
 * 取本局支持局终复盘（generateLessons）的智能体列表。
 *
 * 约定：只保留实现了 generateLessons 的智能体，人类玩家与不支持的实现直接排除。
 *
 * @param {object} game 对局实例
 * @returns {Array<object>} 智能体列表
 */
function lessonCapableAgents(game) {
  // 过滤回调：只保留实现了 generateLessons 的智能体
  return [...game._agents.values()].filter((a) => typeof a.generateLessons === 'function');
}

/**
 * 单个智能体的局终复盘。
 *
 * 约定：失败只记警告并返回 null，绝不向上抛，避免一个智能体的失败拖垮其他智能体的沉淀。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} game 对局实例
 * @param {object} agent 智能体
 * @returns {Promise<{agent: object, lessons: any}|null>} 结果或 null
 */
async function runAgentLessons(api, game, agent) {
  try {
    return { agent, lessons: await agent.generateLessons() };
  } catch (e) {
    api.logger.warn('ai', `${agent.player.seat}号 局终复盘失败（跳过）：${e.message}`, { gameId: game.id });
    return null;
  }
}

/**
 * 收集全部智能体的局终复盘结果。
 *
 * 约定：parallelLlm 开启且智能体多于一个时并发执行（Promise.all 保持结果顺序与入参一致），
 * 否则串行执行，避免共享 LLM 通道被并发挤占；两种模式的返回顺序都与 agents 一致。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} game 对局实例
 * @param {Array<object>} agents 参与复盘的智能体
 * @returns {Promise<Array<object|null>>} 与 agents 等长、同序的结果数组
 */
async function collectLessonResults(api, game, agents) {
  if (game.parallelLlm && agents.length > 1) {
    // 映射回调：并发触发每个智能体的复盘，结果顺序与 agents 一致
    return Promise.all(agents.map((a) => runAgentLessons(api, game, a)));
  }
  const out = [];
  for (const a of agents) out.push(await runAgentLessons(api, game, a));
  return out;
}

/**
 * 把复盘结果沉淀进跨局经验池。
 *
 * 约定：空结果静默跳过；经验池返回 0 条新增时也不记日志，只有真的沉淀了才记一条 info。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} game 对局实例
 * @param {object} ownerExperience 跨局经验池
 * @param {Array<object|null>} results 复盘结果
 * @returns {void}
 */
function absorbLessons(api, game, ownerExperience, results) {
  for (const r of results) {
    if (!r || !r.lessons) continue;
    const added = ownerExperience.add(r.lessons);
    if (added) api.logger.info('api', `${r.agent.player.seat}号（${r.agent.player.role}）沉淀 ${added} 条跨局经验`, { gameId: game.id });
  }
}

/**
 * 局终反思沉淀：智能体提取本局经验教训并持久化至经验池
 *
 * 约定：条件不满足（无经验池、未终局、密钥失配）时静默或记警告后返回，不抛出；
 * 单个智能体的失败已在 runAgentLessons 内吞掉，因此本函数对调用方是"尽力而为"。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @returns {Promise<void>}
 */
async function generateLessons(api, entry) {
  const ownerExperience = api.experienceFor(entry.ownerProfileId);
  if (!canGenerateLessons(api, entry, ownerExperience)) return;
  const { game } = entry;
  const agents = lessonCapableAgents(game);
  if (!agents.length) return;
  const results = await collectLessonResults(api, game, agents);
  absorbLessons(api, game, ownerExperience, results);
}

/**
 * 驱动状态机运行至终局或挂起（处理暂停、异常退出与经验萃取）
 *
 * 约定：立即返回 Entry，不等待状态机跑完；暂停与终局都要落盘，异常也要尽力补写终局存档，
 * 并把 running 收敛为 false。经验提炼是旁路，失败不影响对局结果。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {object} entry 对局 Entry
 * @param {string|null} [resumeFrom=null] 恢复阶段
 * @returns {object} 对局 Entry
 */
function driveGame(api, entry, resumeFrom = null) {
  const { game } = entry;
  // 成功回调：状态机跑完一轮后收敛内存状态——暂停则强制存盘并保留，终局则补写并触发经验提炼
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
    // 失败回调：经验提炼失败只记警告，绝不影响对局本身的结果与存档
    generateLessons(api, entry).catch((e) => {
      api.logger.warn('api', `经验生成失败（不影响对局）: ${e.message}`, { gameId: game.id });
    });
  })
    // 异常回调：记录堆栈、标记 entry.error，并尽力补写终局存档后收敛 running
    .catch(async (err) => {
      entry.error = String(err.stack || err.message || err);
      entry.running = false;
      api.logger.error('engine', `对局 ${game.id} 异常终止`, { stack: err.stack });
      await saveFinalWithRetry(api, entry);
    });
  return entry;
}

/**
 * 挑出本轮需要落盘的对局。
 *
 * 约定：只挑"已开局且（未终局或上次存盘失败）"的——未开局的空局没必要写盘，
 * 已终局且存盘成功的局无需重复写。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @returns {Array<object>} 待落盘 Entry 列表
 */
function collectDirtyEntries(api) {
  const out = [];
  for (const entry of api.games.values()) {
    if (entry.game.started && (!entry.game.finished || entry.saveFailed)) out.push(entry);
  }
  return out;
}

/**
 * 把一批对局的写盘任务包成永不拒绝的布尔结果 Promise。
 *
 * 约定：单个对局写盘失败只记警告并记为 false，不拖垮整批定时存档；
 * force 取该局当前的 saveFailed，即"上次没写成功的这次必须真写"。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {Array<object>} entries 待落盘 Entry 列表
 * @returns {Array<Promise<boolean>>} 落盘结果 Promise 列表
 */
function saveJobsFor(api, entries) {
  // 映射回调：逐局触发落盘，并把单局失败吞成 false
  return entries.map((entry) => saveGameDoc(api, entry, { force: !!entry.saveFailed }).catch((e) => {
    api.logger.warn('api', `定时存档失败 ${entry.game.id}: ${e.message}`);
    return false;
  }));
}

/**
 * 收集当前所有在途存档 Promise（按引用去重），包装成永不拒绝的布尔结果。
 *
 * 约定：只关心"这次写盘有没有成功"，因此成功映射为 true、失败吞成 false；
 * 同一个 Promise 只收一次，seen 由调用方持有以便多轮收割时不重复计数。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {Set<Promise>} seen 已收割过的 Promise 集合（会被就地写入）
 * @returns {Array<Promise<boolean>>} 结果 Promise 列表
 */
function pendingSaveJobs(api, seen) {
  const jobs = [];
  for (const entry of api.games.values()) {
    const p = entry.savePromise;
    if (p && !seen.has(p)) {
      seen.add(p);
      // 成功回调与失败回调：只保留布尔结果，不向外抛
      jobs.push(p.then(() => true).catch(() => false));
    }
  }
  return jobs;
}

/**
 * 从 Promise.allSettled 的结果里挑出"确实写成功"的布尔值。
 *
 * 约定：拒绝的（rejected）与值为假的一律丢弃，只保留 fulfilled 且返回 true 的项。
 *
 * @param {Array<PromiseSettledResult<boolean>>} settled allSettled 结果
 * @returns {Array<boolean>} 成功的布尔值
 */
function settledFlags(settled) {
  // 过滤回调与映射回调：先留 fulfilled，再取返回值，最后只留真值
  return settled.filter((x) => x.status === 'fulfilled').map((x) => x.value).filter(Boolean);
}

/**
 * 收割在途存档链。
 *
 * 约定：一轮等待结束后可能又产生了新的排队补写，因此最多循环 50 轮，直到某一轮
 * 不再有新的在途 Promise 为止；轮数上限保证定时存档不会无限等待。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @param {Array<boolean>} results 已完成的落盘结果
 * @returns {Promise<Array<boolean>>} 合并后的结果数组
 */
async function harvestLateSaves(api, results) {
  let all = results;
  const seen = new Set();
  for (let round = 0; round < 50; round++) {
    const late = pendingSaveJobs(api, seen);
    if (!late.length) break;
    const r = await Promise.allSettled(late);
    all = all.concat(settledFlags(r));
  }
  return all;
}

/**
 * 批量落盘所有进行中的对局（带在途 Promise 链收割）
 *
 * 约定：先做一轮内存治理，再并发落盘；随后把在途写盘（含被队列触发的补写）一并收割，
 * 返回值是"成功写盘次数"而非对局数——同一局可能因脏标记被计多次。
 *
 * @param {import('../api').Api} api API 服务器实例
 * @returns {Promise<number>} 成功写入磁盘的次数
 */
async function saveActiveEntries(api) {
  pruneGamesEntries(api);
  const jobs = saveJobsFor(api, collectDirtyEntries(api));
  jobs.push(...pendingSaveJobs(api, new Set()));
  const results = await Promise.all(jobs);
  const all = await harvestLateSaves(api, results);
  return all.filter(Boolean).length;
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
