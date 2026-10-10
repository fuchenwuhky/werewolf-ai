/**
 * @file 建局意图存储（设备私有）：一个 profile UUID ＋ 一个 request UUID 唯一确定一局。
 *
 * 语义要点（改动前请先读这里）：
 *   · **幂等**：同一 (profileId, requestId) 必然算出同一个 gameId，重复请求不会建出第二局；
 *   · **失败关闭（fail-closed）**：读写异常一律抛 5xx，绝不把"不确定"当成"没有先前的尝试"——
 *     否则会重复建局并重复计费；
 *   · **同步原子写是刻意的**：先写 `<file>.pending` 再 rename。这是有意的同步写（不走异步），
 *     因为它必须与"返回给调用方"保持顺序；它不是 4 秒一次的定时落盘，不阻塞事件循环。
 *   · **部分写入不等于不存在**：读取时若正式文件缺失，会尝试 `.pending`；只有两者都缺才算"没有"。
 */
'use strict';
// R1-05：canonical 统一由平台层提供（此前本文件自带一份重复实现）
const { canonical } = require('../hash/canonical');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;

/**
 * 构造带业务错误码的错误（HTTP 状态码 + 稳定的 errorCode）。
 *
 * @param {number} code HTTP 状态码
 * @param {string} errorCode 稳定的业务错误码
 * @param {string} message 面向调用方的说明
 * @returns {Error} 带 code／errorCode 的错误
 */
function failure(code, errorCode, message) {
  return Object.assign(new Error(message), { code, errorCode });
}

/**
 * 由 (profileId, requestId) 推导稳定的建局身份。
 *
 * requestId 会转小写后再参与哈希（大小写不敏感）；profileId **保持原样**——
 * ProfileStore 的 UUID 是大小写敏感的，不能靠归一化去找另一个档案。
 *
 * @param {string} profileId 档案 UUID
 * @param {string} requestId 请求 UUID
 * @returns {{profileId: string, requestId: string, gameId: string}} 身份三元组
 * @throws {Error} 任一 UUID 非法时抛 400 CREATE_REQUEST_INVALID
 */
function identity(profileId, requestId) {
  if (!UUID.test(profileId || '') || !UUID.test(requestId || '')) {
    throw failure(400, 'CREATE_REQUEST_INVALID', 'Creation requires a profile UUID and a request UUID');
  }
  // ProfileStore UUIDs are case-sensitive. Do not resolve another profile by normalization.
  const id = String(requestId).toLowerCase();
  const gameId = 'g' + crypto.createHash('sha256').update(`${profileId}:${id}`).digest('hex').slice(0, 32);
  return { profileId, requestId: id, gameId };
}

/** 建局输入白名单：只保留这些字段，客户端附加的任意元数据与凭据一律丢弃 */
const SPEC_KEYS = Object.freeze(['boardId', 'board', 'rules', 'mock', 'mySeat', 'myName', 'seed', 'contentLocale', 'expectedModelConfigRevision']);
/** 玩家条目白名单：同上，避免把客户端多余字段写进指纹 */
const PLAYER_KEYS = Object.freeze(['name', 'isHuman', 'personality']);

/**
 * 按白名单裁剪一个玩家条目；非对象原样返回（由后续校验兜底）。
 *
 * @param {*} player 客户端给的玩家条目
 * @returns {*} 裁剪后的条目
 */
function pickPlayer(player) {
  if (!player || typeof player !== 'object') return player;
  // 只保留白名单字段，且只保留"客户端确实给过"的键（不给默认值，避免指纹漂移）
  // 先筛出客户端给过的白名单键，再逐键取值组成新对象
  return Object.fromEntries(PLAYER_KEYS.filter((key) => player[key] !== undefined).map((key) => [key, player[key]]));
}

/**
 * 从请求体构造建局规格（含指纹）。
 *
 * 指纹是对**白名单裁剪后**的载荷做规范化哈希，因此同一份语义输入必然得到同一指纹，
 * 与客户端字段顺序、多余字段无关。
 *
 * @param {object} body 请求体
 * @returns {{profileId: string, requestId: string, gameId: string, fingerprint: string}} 建局规格
 */
function specification(body) {
  const spec = identity(body.profileId, body.requestId);
  // Creation input whitelist; arbitrary client metadata and credentials are excluded.
  const payload = {};
  for (const key of SPEC_KEYS) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  payload.players = Array.isArray(body.players) ? body.players.map(pickPlayer) : body.players;
  return { ...spec, fingerprint: crypto.createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex') };
}

/**
 * 校验记录的"身份与状态"部分：schema 版本、三方 UUID 一致、指纹格式、状态取值。
 *
 * @param {object} record 落盘记录
 * @param {object} spec 建局规格
 * @returns {boolean} 是否通过
 */
function validIdentity(record, spec) {
  return record?.schemaVersion === 1 && record.profileId === spec.profileId && record.requestId === spec.requestId
    && record.gameId === spec.gameId && HASH.test(record.fingerprint || '')
    && ['prepared', 'committed'].includes(record.state);
}

/**
 * 校验 `prepared` 记录的初始文档：归属、未开局、指纹回指、以及上帝令牌已生成。
 *
 * 为什么这些必须一致：`prepared` 记录是"即将建局"的凭据，若初始文档与记录对不上，
 * 说明磁盘上是被改过或写坏的中间态，必须失败关闭而不是继续建局。
 *
 * @param {object} record 落盘记录
 * @param {object} spec 建局规格
 * @returns {boolean} 是否通过
 */
function validPreparedDoc(record, spec) {
  const doc = record.initialDoc;
  return doc?.game?.id === spec.gameId && doc.ownerProfileId === spec.profileId
    && doc.game.started === false && doc.creationRequest?.fingerprint === record.fingerprint
    && typeof doc.tokens?.god === 'string';
}

/**
 * 记录是否可用：身份／状态合法，且（`prepared` 时）初始文档自洽。
 *
 * `committed` 只校验身份与状态——提交后的记录允许不再携带初始文档。
 *
 * @param {object} record 落盘记录
 * @param {object} spec 建局规格
 * @returns {boolean} 是否可用
 */
function valid(record, spec) {
  if (!validIdentity(record, spec)) return false;
  if (record.state === 'committed') return true;
  return validPreparedDoc(record, spec);
}

/** 建局意图的持久化存储：每个 gameId 一个文件，读写失败一律 fail-closed */
class GameCreationStore {
  /**
   * @param {string} root 存储目录（设备私有）
   * @param {{io?: object}} [opts] 可注入的 IO（用于故障注入测试）
   */
  constructor(root, { io = fs } = {}) {
    this.root = root; this.io = io; this.queues = new Map();
    io.mkdirSync(root, { recursive: true });
  }

  /**
   * 记录文件路径。
   *
   * @param {object} spec 建局规格
   * @returns {string} 绝对路径
   */
  file(spec) { return path.join(this.root, `${spec.gameId}.json`); }

  /**
   * 读取记录；不存在返回 null，损坏或读不动一律抛 5xx（绝不当作"没有"）。
   *
   * 顺序：先读正式文件；`ENOENT` 时再读 `.pending`（完整的中断写是可恢复的，
   * 而**部分**写入不构成"不存在"的证据，故由 `valid()` 判定，不靠文件是否存在）。
   *
   * @param {object} spec 建局规格
   * @returns {object|null} 记录或 null
   */
  read(spec) {
    const file = this.file(spec);
    let raw;
    try { raw = this.io.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e.code !== 'ENOENT') throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Creation record cannot be read');
      try { raw = this.io.readFileSync(`${file}.pending`, 'utf8'); }
      catch (pendingError) {
        // 两个文件都不存在才算"没有先前的尝试"；其余错误（权限、IO）必须上报
        if (pendingError.code === 'ENOENT') return null;
        throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Pending creation record cannot be read');
      }
      // Recover complete interrupted writes; partial writes are NOT proof of absence.
    }
    let record;
    // 解析失败不在这里报错：交给 valid() 统一判为"记录损坏"，避免两条错误路径口径不一
    try { record = JSON.parse(raw); } catch (_) { /* Fail closed below. */ }
    if (!valid(record, spec)) throw failure(503, 'CREATE_RECORD_CORRUPT', 'Creation record needs recovery; no new match was created');
    return record;
  }

  /**
   * 原子写记录：先写 `.pending` 再 rename 覆盖正式文件。
   *
   * 同步写是**刻意**的（见文件头）；失败时保留 `.pending`（中断的意图必须留下痕迹），
   * 并抛 5xx —— 绝不把"写不确定"当成"没有先前的尝试"。
   *
   * @param {object} record 记录
   * @returns {void}
   */
  write(record) {
    const file = this.file(record), pending = `${file}.pending`;
    try {
      this.io.writeFileSync(pending, JSON.stringify(record), { mode: 0o600 });
      this.io.renameSync(pending, file);
    } catch (_) {
      // Keep the interrupted intent: never interpret an uncertain write as "no prior attempt".
      throw failure(503, 'CREATE_STORAGE_UNAVAILABLE', 'Creation record could not be saved');
    }
  }

  /**
   * 写入 `prepared` 记录（建局意图已落盘、但尚未提交）。
   *
   * 写之前先自校验：不合法直接抛 500，避免把坏快照写进磁盘。
   *
   * @param {object} spec 建局规格
   * @param {object} initialDoc 初始对局文档
   * @returns {object} 已落盘的记录
   */
  prepare(spec, initialDoc) {
    const record = { schemaVersion: 1, ...spec, state: 'prepared', preparedAt: Date.now(), initialDoc };
    if (!valid(record, spec)) throw failure(500, 'CREATE_RECORD_CORRUPT', 'Invalid initial creation snapshot');
    this.write(record); return record;
  }

  /**
   * 把记录推进为 `committed`：**丢弃 initialDoc**，只保留元数据。
   *
   * 提交后对局已正式存在，初始文档不再需要（也避免重复占用空间）。
   *
   * @param {object} record 已 prepare 的记录
   * @returns {void}
   */
  commit(record) {
    const { initialDoc, ...metadata } = record;
    this.write({ ...metadata, state: 'committed' });
  }

  /**
   * 按 gameId 串行化操作：同一局的并发请求排队，不同局互不阻塞。
   *
   * 队尾始终保存"最后一次操作"；前一次失败不阻断后续（`catch` 后继续），
   * 且只有仍是队尾时才清理映射（避免把后来者的队列删掉）。
   *
   * @param {object} spec 建局规格
   * @param {Function} operation 要串行执行的操作
   * @returns {Promise<*>} 操作结果
   */
  serialize(spec, operation) {
    const key = spec.gameId;
    const prior = this.queues.get(key) || Promise.resolve();
    // 前一次失败不得阻断后续：先吞掉它的拒绝，再把本次操作接到队尾
    const current = prior.catch(() => {}).then(operation);
    this.queues.set(key, current);
    // 只有仍是队尾时才清理映射，避免把后来者刚排上的队列删掉
    return current.finally(() => { if (this.queues.get(key) === current) this.queues.delete(key); });
  }
}
module.exports = { GameCreationStore, identity, specification, failure };
