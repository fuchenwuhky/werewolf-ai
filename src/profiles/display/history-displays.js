'use strict';
// Owner's display copies only. Neither source events nor AI prompts read this file.
const fs = require('node:fs');
const path = require('node:path');
const { tmpPathFor } = require('../../platform/persistence/tmp-files');
const { isPublicHistoryEvent } = require('./public-history');
const TARGET = 'en-US', SCOPE = 'owner-public-display', VERSION = 'history-display-v1';
const MAX_TEXT = 8000, MAX_RECORDS = 10000, MAX_BYTES = 20 * 1024 * 1024;
const READ_CACHE_BYTES = 32 * 1024 * 1024, READ_CACHE_ENTRIES = 8, READ_CACHE_MS = 1000;
// 提交前回调的缺省实现：调用方省略回调时占位，调用它不做任何检查。
const NOOP = () => {};
/**
 * 构造统一的失败错误：`code` 给 HTTP 层定状态码，`errorCode` 给调用方判别稳定原因。
 * @param {number} code HTTP 状态码
 * @param {string} errorCode 稳定错误码
 * @returns {Error} 同时带 code 与 errorCode 两个自有字段的错误
 */
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
/** 是否为正的安全整数：序列号与修订号都必须是正整数，0、非整数与越界值一律不算。 */
const seqOk = seq => Number.isSafeInteger(seq) && seq > 0;
/** 是否为 64 位小写十六进制 SHA-256 摘要：大写或其它长度都不接受。 */
const hashOk = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/**
 * 校验英文展示文本，合法则**原样**返回（不 trim、不改写）；不合法直接抛 400。
 *
 * 约定：必须是非空字符串（去空白后仍非空）、长度不超过 MAX_TEXT，且不含汉字与 C0 控制字符
 * （制表/换行/回车除外）——展示副本只收英文，出现汉字意味着译错或原文泄漏。
 * @param {string} text 待校验文本
 * @returns {string} 原样返回的文本
 */
function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT || /\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) throw fail(400, 'HISTORY_DISPLAY_TEXT_INVALID');
  return text;
}
/**
 * 校验记录的身份与归属字段（短路顺序与原文一致：键 → 存在性 → 序号一致 → 语言 → 作用域）。
 *
 * 覆盖：键是 1..16 位十进制正整数文本；记录存在；seq 与键一致；目标语言与可见范围必须与
 * 本次调用的作用域一致——跨作用域的记录一律视为非法，避免把别的副本混进本作用域。
 * @param {string} key 记录键（十进制序列号文本）
 * @param {object} r 待校验记录
 * @param {string} scope 期望的可见范围
 * @returns {boolean} 全部成立为 true
 */
function recordIdentityOk(key, r, scope) {
  return /^[1-9][0-9]{0,15}$/.test(key) && seqOk(+key) && !!r && r.seq === +key
    && r.targetLocale === TARGET && r.viewerScope === scope;
}
/**
 * 校验记录的内容与版本字段：两个来源哈希、正修订号、用户编辑标记、翻译器版本格式、
 * 更新时间可解析（不接受 Invalid Date 落盘）。
 * @param {object} r 待校验记录（调用前已确认存在且归属正确）
 * @returns {boolean} 全部成立为 true
 */
function recordPayloadOk(r) {
  return hashOk(r.sourceHash) && hashOk(r.sourceEventHash) && seqOk(r.revision)
    && r.editedByUser === true && typeof r.updatedAt === 'string' && Number.isFinite(Date.parse(r.updatedAt))
    && typeof r.translatorVersion === 'string' && /^[a-z0-9-]{1,64}$/.test(r.translatorVersion);
}
/**
 * 校验单条记录并复制成新的规范化对象：只保留白名单字段，丢弃原文里的其它键。
 *
 * 失败即抛 400，不做部分写入；返回值是新对象，与入参不共享引用；目标语言与可见范围一律用
 * 本模块常量回填，不信任原文里的同名字段。
 * @param {string} key 记录键
 * @param {object} r 原始记录
 * @param {string} scope 期望的可见范围
 * @returns {object} 规范化后的记录副本
 */
function normalizeRecord(key, r, scope) {
  if (!recordIdentityOk(key, r, scope) || !recordPayloadOk(r)) throw fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  return { seq: r.seq, targetLocale: TARGET, viewerScope: scope, sourceHash: r.sourceHash, sourceEventHash: r.sourceEventHash,
    text: validText(r.text), revision: r.revision, editedByUser: true, translatorVersion: r.translatorVersion, updatedAt: r.updatedAt };
}
/**
 * 规范化整份记录表：先校验外层容器（存在、是对象、非数组、条目数不超上限），再逐条走
 * normalizeRecord。幂等——对已规范化的表再跑一次结果等价（字段白名单 + 常量回填）。
 *
 * 全表要么整体通过、要么在第一条非法记录处抛出，绝不返回半成品。
 * @param {object} raw 原始记录表
 * @param {string} [scope] 期望的可见范围，缺省为属主可见范围
 * @returns {object} 规范化后的新记录表
 */
function normalizeMap(raw, scope = SCOPE) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > MAX_RECORDS) throw fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  const out = {};
  for (const [key, r] of Object.entries(raw)) out[key] = normalizeRecord(key, r, scope);
  return out;
}
/**
 * 组装某个序列号的展示快照（纯读：不改动入参、不写存储）。
 *
 * 边界与约定：
 *   · `translation` 是记录表里的**原对象引用**（不复制），调用方不得就地改写；
 *   · 记录存在但可见范围与本次不一致 → 抛 500：这是存储被跨作用域污染，属存储故障而非请求错误；
 *   · `status` 只有三种：无副本为 missing；两个来源哈希都与原文一致为 current；否则 stale。
 * @param {object} row 公开历史行（含 seq、text 与 presentation 的两个来源哈希）
 * @param {object} records 已规范化的记录表
 * @param {string} [scope] 期望的可见范围
 * @returns {{seq: number, sourceText: string, sourceHash: string, sourceEventHash: string, targetLocale: string, viewerScope: string, translation: (object|null), status: string}} 展示快照
 */
function snapshot(row, records, scope = SCOPE) {
  const translation = records[row.seq] || null;
  if (translation && translation.viewerScope !== scope) throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED');
  return { seq: row.seq, sourceText: row.text, sourceHash: row.presentation.sourceHash, sourceEventHash: row.presentation.sourceEventHash,
    targetLocale: TARGET, viewerScope: scope, translation,
    status: !translation ? 'missing' : translation.sourceHash === row.presentation.sourceHash && translation.sourceEventHash === row.presentation.sourceEventHash ? 'current' : 'stale' };
}
/**
 * 校验编辑请求自身的字段（短路顺序与原文一致，任一不合法即整条请求无效）。
 *
 * 期望修订号必须是 0..MAX_SAFE_INTEGER-1 的安全整数：0 表示"尚无副本"，
 * 上限留一保证写入后 `+1` 仍是安全整数。
 * @param {object} request 编辑请求
 * @returns {boolean} 目标语言、两个来源哈希与期望修订号是否全部合法
 */
function requestOk(request) {
  return request.targetLocale === TARGET && hashOk(request.sourceHash) && hashOk(request.sourceEventHash)
    && Number.isSafeInteger(request.expectedRevision) && request.expectedRevision >= 0 && request.expectedRevision < Number.MAX_SAFE_INTEGER;
}
/**
 * 做一次乐观并发前置检查并返回当前快照：请求与现状不符时按语义抛错，绝不写盘。
 *
 * 失败语义（顺序即判定顺序，调用方据此定 HTTP 状态码）：
 *   · 请求字段本身非法 → 400 REQUEST_INVALID；
 *   · 原文为空 → 400 SOURCE_EMPTY；
 *   · 来源哈希或事件身份变了 → 409 SOURCE_CHANGED（原文被改，旧译文不可复用）；
 *   · 已存修订号与期望不符 → 409 CHANGED（他人先写过）。
 * @param {object} row 当前公开历史行
 * @param {object} records 已规范化的记录表
 * @param {object} request 编辑请求
 * @param {string} [scope] 期望的可见范围
 * @returns {object} 校验通过的当前快照
 */
function checkSnapshot(row, records, request, scope = SCOPE) {
  if (!requestOk(request)) throw fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
  const current = snapshot(row, records, scope);
  if (!current.sourceText) throw fail(400, 'HISTORY_DISPLAY_SOURCE_EMPTY');
  if (current.sourceHash !== request.sourceHash || current.sourceEventHash !== request.sourceEventHash) throw fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
  if ((current.translation?.revision || 0) !== request.expectedRevision) throw fail(409, 'HISTORY_DISPLAY_CHANGED');
  return current;
}
/**
 * 把展示副本投影到行对象上：**就地**修改并返回同一个行对象（不复制、不写存储）。
 *
 * 约定：只有 status 为 current 才回填 englishText 并清掉 needsTranslation；
 * stale/missing 时保留 englishText 的原值（是否清空由调用方决定），但 displayStatus 与
 * displayRevision 每次都会刷新，缺失副本时修订号记为 0。
 * @param {object} row 公开历史行（presentation 会被就地更新）
 * @param {object} records 已规范化的记录表
 * @param {string} [scope] 期望的可见范围
 * @returns {object} 同一个行对象
 */
function applyDisplay(row, records, scope = SCOPE) {
  const display = snapshot(row, records, scope);
  if (display.status === 'current') { row.presentation.englishText = display.translation.text; row.presentation.needsTranslation = false; }
  row.presentation.displayStatus = display.status;
  row.presentation.displayRevision = display.translation?.revision || 0;
  return row;
}
/**
 * 校验记录表与公开事件流一一对应：每个记录的序列号必须**恰好**命中一个公开事件。
 *
 * 为什么必须恰好一个：0 个说明来源缺失，多个说明同一序列号歧义（同一证词挂在两条时间线上），
 * 两种情况都无法判定译文归属，一律按非法处理。非公开事件不参与计数。
 * @param {object} records 已规范化的记录表
 * @param {Array<object>} events 公开事件流（缺失按空流处理）
 * @param {number} [code] 失败时使用的 HTTP 状态码（导入等场景传其它值）
 * @returns {void} 不合法时抛错
 */
function validateSourceMap(records, events, code = 400) {
  const counts = new Map();
  for (const event of events || []) if (isPublicHistoryEvent(event)) counts.set(Number(event.seq), (counts.get(Number(event.seq)) || 0) + 1);
  for (const seq of Object.keys(records)) if (counts.get(+seq) !== 1) throw fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
}
/**
 * 属主展示副本的存储：按 profile/game 分文件，写走"临时文件 + 原子替换"，读走权威文件。
 *
 * 并发约定：同一文件的写请求串行排队（_queues），不同文件互不阻塞；读缓存只服务 peek，
 * 严格读（get）与冲突检查永远重读磁盘，避免用缓存给出过期结论。
 */
class HistoryDisplayStore {
  /**
   * 建仓：只记根目录并初始化写队列与读缓存，不触碰磁盘。
   * @param {{profilesRoot: string}} opts 档案根目录
   */
  constructor({ profilesRoot }) { this.root = profilesRoot; this._queues = new Map(); this._readCache = new Map(); this._readCacheBytes = 0; }
  /**
   * 计算某个 profile/game 的副本文件路径，并在此处校验两个 id 的形态（先于任何 IO）。
   *
   * pid 必须是 36 位 uuid 形态（大小写不敏感）；gid 必须是 1..128 位字母数字加 `._-`
   * 且以字母数字开头——这同时挡住 `..` 与绝对路径注入。不合法抛 400，不返回路径。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {string} 副本文件绝对路径
   */
  file(pid, gid) {
    if (!/^[a-f0-9-]{36}$/i.test(pid) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(gid)) throw fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    return path.join(this.root, pid, 'history-displays', `${gid}.json`);
  }
  /**
   * 严格读：永远重读权威文件，返回规范化后的记录表（无缓存、无副作用）。
   *
   * 失败语义：文件不存在返回**空表**（这不是错误）；体积超限、坏 JSON、schema 或归属不符、
   * 记录非法一律抛 500——读不到可信数据时绝不假装"没有副本"，否则会给出误导性的完整结论。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {object} 规范化记录表（文件不存在时为空对象）
   */
  get(pid, gid) {
    const file = this.file(pid, gid);
    this._forgetRead(file); // Conflict checks and explicit reads always re-read the authoritative file.
    let raw;
    try { if (fs.statSync(file).size > MAX_BYTES) throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
    try {
      const doc = JSON.parse(raw);
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong scope');
      return normalizeMap(doc.records);
    } catch (_) { throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
  }
  /**
   * 把某个文件从读缓存里摘掉并扣减已记字节；不在缓存里则什么都不做（幂等）。
   * @param {string} file 副本文件路径
   * @returns {void}
   */
  _forgetRead(file) {
    const old = this._readCache.get(file);
    if (old) { this._readCacheBytes -= old.bytes; this._readCache.delete(file); }
  }
  /**
   * 读缓存快路径：命中"同一文件版本戳 + 未过期"就返回已冻结副本，否则读盘并回填缓存。
   *
   * 约定：
   *   · 返回的记录表与其中每条记录都已冻结，调用方不得改写（写入一律走 put）；
   *   · 只在**读成功**后建立缓存，任何 IO/解析失败都不入缓存（不会把故障缓存成"空表"）；
   *   · 双上限淘汰：条目数 READ_CACHE_ENTRIES 与估算字节 READ_CACHE_BYTES，超限从最久未用起摘；
   *     单文件估算超过 READ_CACHE_BYTES 则完全不缓存，只返回当次结果；
   *   · 版本戳取 inode/大小/mtime/ctime，文件被替换或改动即视为未命中。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {object} 冻结的记录表
   */
  peek(pid, gid) {
    const file = this.file(pid, gid);
    const { stamp, size } = this._statStamp(file);
    const now = Date.now(), old = this._readCache.get(file);
    if (old && old.stamp === stamp && now - old.at < READ_CACHE_MS && now >= old.at) {
      this._readCache.delete(file); this._readCache.set(file, old); return old.records;
    }
    const records = this._frozenRecords(pid, gid);
    // Conservative serialized-size estimate, not an exact V8 heap measurement.
    const bytes = size * 2 + 256;
    if (bytes <= READ_CACHE_BYTES) {
      while (this._readCache.size >= READ_CACHE_ENTRIES || this._readCacheBytes + bytes > READ_CACHE_BYTES) this._forgetRead(this._readCache.keys().next().value);
      this._readCache.set(file, { stamp, at: now, records, bytes }); this._readCacheBytes += bytes;
    }
    return records;
  }
  /**
   * 取文件版本戳与字节数：文件不存在返回 `missing` 戳；其它失败（含体积超限）先摘读缓存再抛 500。
   *
   * 体积超限与真实 IO 失败走同一条失败路径——两者都不返回可信数据，也都不留在缓存里。
   * @param {string} file 副本文件路径
   * @returns {{stamp: string, size: number}} 版本戳（`inode:size:mtimeNs:ctimeNs`）与字节数
   */
  _statStamp(file) {
    try {
      const s = fs.statSync(file, { bigint: true });
      if (s.size > BigInt(MAX_BYTES)) throw Error('Too large');
      return { stamp: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, size: Number(s.size) };
    } catch (e) {
      if (e.code === 'ENOENT') return { stamp: 'missing', size: 0 };
      this._forgetRead(file);
      throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED');
    }
  }
  /**
   * 严格读一次并把记录表与其中每条记录都冻结，供缓存与调用方共享同一份不可变视图。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {object} 冻结的记录表
   */
  _frozenRecords(pid, gid) {
    const records = this.get(pid, gid);
    for (const r of Object.values(records)) Object.freeze(r);
    Object.freeze(records);
    return records;
  }
  /**
   * 原子写入：序列化 → 体积校验 → 写临时文件 → 提交前回调 → 重命名替换 → 摘读缓存；
   * 无论成败都在 finally 里尝试删除临时文件。
   *
   * 为什么收成可变参数而不是 5 个具名参数：本类与子类 PrivateDisplayStore 都以
   * `(file, pid, gid, records, beforeCommit)` 的**位置**形态调用本方法，位置契约不能改，
   * 而参数上限要求不超过 4 个，故在此收集后再解构（第 5 个参数缺省为空操作）。
   * 回调在临时文件写好之后、重命名之前执行：它抛错则本次提交作废，正式文件保持原样。
   * @param {...*} args 依次为 file、pid、gid、records，以及可省略的 beforeCommit
   * @returns {Promise<void>} 提交完成（失败时抛出回调或 IO 的错误）
   */
  async _write(...args) {
    const [file, pid, gid, records] = args;
    const beforeCommit = args[4] === undefined ? NOOP : args[4];
    const data = JSON.stringify({ schemaVersion: 1, profileId: pid, gameId: gid, records }, null, 2);
    if (Buffer.byteLength(data) > MAX_BYTES) throw fail(413, 'HISTORY_DISPLAY_LIMIT');
    const tmp = tmpPathFor(file);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    try { await fs.promises.writeFile(tmp, data); beforeCommit(); await fs.promises.rename(tmp, file); this._forgetRead(file); }
    finally { await fs.promises.unlink(tmp).catch(() => {}); } // 临时文件可能已被重命名消费：清理失败不影响本次结果
  }
  /**
   * 编辑入口：在**同一文件的串行队列**里校验并写入一条展示副本，返回写入后的快照。
   *
   * 约定与顺序：
   *   · 入队即返回 job 的 promise；前一个 job 失败不阻塞后一个（先 `.catch` 吞掉前序错误）；
   *   · 队列内步骤：解析当前行 → 读权威记录 → checkSnapshot 乐观并发校验 → 记录数上限检查
   *     （仅新增时判定）→ 写记录 → 原子写入 → 返回快照；
   *   · resolveRow 会被调用两次（入队后一次、提交前一次），调用方必须给出**当前**行，
   *     不能返回缓存行，否则提交前的来源比对会失效；
   *   · 同一队列里的并发写只有一个能成功，另一个收到 409 CHANGED；
   *   · 队列在该 job 结束时清理，仅当它仍是队尾（不误删后续 job 的排队状态）。
   * @param {{profileId: string, gameId: string, resolveRow: Function, request: object}} job 编辑作业
   * @returns {Promise<object>} 写入后的展示快照
   */
  async put({ profileId, gameId, resolveRow, request }) {
    const file = this.file(profileId, gameId), prev = this._queues.get(file) || Promise.resolve();
    // 串行化同一文件的写入：前一个 job 无论成败都先让路，本 job 再开始校验与提交。
    const job = prev.catch(() => {}).then(async () => {
      const row = resolveRow(), records = this.get(profileId, gameId);
      const current = checkSnapshot(row, records, request);
      if (Object.keys(records).length >= MAX_RECORDS && !records[row.seq]) throw fail(413, 'HISTORY_DISPLAY_LIMIT');
      records[row.seq] = { seq: row.seq, targetLocale: TARGET, viewerScope: SCOPE, sourceHash: current.sourceHash, sourceEventHash: current.sourceEventHash,
        text: validText(request.text), revision: (current.translation?.revision || 0) + 1, editedByUser: true, translatorVersion: VERSION, updatedAt: new Date().toISOString() };
      // 提交前回调：临时文件已写好但尚未替换正式文件，此时来源变了就放弃本次提交。
      await this._write(file, profileId, gameId, records, () => {
        const latest = resolveRow();
        if (latest.presentation.sourceHash !== current.sourceHash || latest.presentation.sourceEventHash !== current.sourceEventHash) throw fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
      });
      return snapshot(row, records);
    });
    this._queues.set(file, job);
    try { return await job; } finally { if (this._queues.get(file) === job) this._queues.delete(file); }
  }
  /**
   * 导入用整表写入：仅当目标文件**不存在**时才写，已存在即抛 409，绝不覆盖既有副本。
   *
   * 前置条件：只有事务新建的、唯一的 profile/game id 会走到这里（由调用方保证）；
   * 传入记录表先整体规范化，任何一条非法都不会落盘。
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @param {object} records 待导入记录表
   * @returns {Promise<void>} 写入完成
   */
  async importRecords(pid, gid, records) {
    // Only the transaction's newly created, unique profile/game IDs reach this method.
    const file = this.file(pid, gid);
    if (fs.existsSync(file)) throw fail(409, 'HISTORY_DISPLAY_CHANGED');
    await this._write(file, pid, gid, normalizeMap(records));
  }
}
module.exports = { TARGET, SCOPE, VERSION, MAX_TEXT, MAX_BYTES, READ_CACHE_BYTES, READ_CACHE_ENTRIES, READ_CACHE_MS,
  fail, validText, seqOk, normalizeMap, snapshot, checkSnapshot, applyDisplay, validateSourceMap, HistoryDisplayStore };
