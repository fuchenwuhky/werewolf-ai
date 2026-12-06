'use strict';
/**
 * @file 复盘展示副本（review display copy）的展示层读写与校验。
 *
 * 语义要点（改动前请先读这里）：
 *   · **只维护副本，不碰原文**：本模块只处理"给人看的英文副本"，绝不回写复盘点评原文、
 *     教练建议、对局事实或付费任务记录；落盘位置也刻意放在对局存档之外；
 *   · **副本始终带着来源证据**：每条副本都带 sourceHash（原文摘要），据此把状态分成
 *     missing（还没有副本）／current（对应当前原文）／stale（原文已变，副本过期）；
 *   · **失败语义固定**：入参不合法抛 400、原文未就绪或写入撞车抛 409、存储不可用抛 503；
 *     get 对"还没有副本"返回 null，而不是抛错；
 *   · **内容约束**：副本必须是英文（拒绝汉字与不可见控制字符），长度不超过 MAX_TEXT。
 */
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { tmpPathFor } = require('../platform/persistence/tmp-files');
const MAX_TEXT = 32000, VERSION = 'review-display-v1';
/**
 * 抛出带业务码的展示副本错误。
 *
 * 同时带 code（HTTP 语义状态码）与 errorCode（稳定错误标识）：上层按 code 回包、
 * 按 errorCode 区分具体原因。本模块对外的错误都走这里，不抛裸 Error。
 *
 * @param {number} code HTTP 语义状态码
 * @param {string} errorCode 稳定错误标识
 * @returns {Error} 带 code／errorCode 的错误对象
 */
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
/**
 * 判断一个值是否是形状合法的 sha256 摘要（64 位小写十六进制）。
 *
 * 只验形状，不验它是否真的对应某份原文；用途是挡住明显伪造或截断的 sourceHash。
 *
 * @param {*} value 待判断的值
 * @returns {boolean} 形状合法为 true
 */
const hashOk = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/**
 * 计算复盘点评原文的摘要（sha256 十六进制）。
 *
 * 取值来源固定为 [mode, seat, at, contentLocale 或 'zh-CN', text] 的 JSON 序列化，
 * 因此原文、座位、时间、语言任一项变化都会换摘要，旧副本随即被判为 stale。
 * 原文未就绪（未完成、模式不是 ai/rule、文本不是字符串或只有空白或超长、座位非整数、时间非有限数）时不返回摘要。
 *
 * @param {object} review 复盘点评记录（原文）
 * @returns {string} 原文摘要
 * @throws {Error} 原文未就绪时抛 code 409 / errorCode REVIEW_DISPLAY_NOT_READY
 */
function sourceHash(review) {
  if (review?.status !== 'done' || !['ai', 'rule'].includes(review.mode) || typeof review.text !== 'string' || !review.text.trim()
    || review.text.length > MAX_TEXT || !Number.isInteger(review.seat) || !Number.isFinite(review.at)) throw fail(409, 'REVIEW_DISPLAY_NOT_READY');
  return crypto.createHash('sha256').update(JSON.stringify([review.mode, review.seat, review.at, review.contentLocale || 'zh-CN', review.text])).digest('hex');
}
/**
 * 校验一段英文展示文本，并原样返回它。
 *
 * 只校验、不改写：不去首尾空白、不做大小写转换，返回值就是传入的那个字符串，
 * 保证展示文本与用户确认的内容逐字一致。拒绝非字符串、空文本（含只有空白的文本）、
 * 超过 MAX_TEXT 的文本，以及含汉字或不可见控制字符（含双向文本控制符，可被用来伪装展示内容）的文本。
 *
 * @param {*} text 待校验的展示文本
 * @returns {string} 校验通过的文本（未做任何改写）
 * @throws {Error} 不合法时抛 code 400 / errorCode REVIEW_DISPLAY_TEXT_INVALID
 */
function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT
    || /\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw fail(400, 'REVIEW_DISPLAY_TEXT_INVALID');
  return text;
}
/**
 * 归一化一条展示副本记录（来源可能是磁盘、导入包或复盘自带字段）。
 *
 * 先验形态与来源证明（目标语言必须是 en-US、摘要形状合法、修订号是大于等于 1 的安全整数、
 * 必须带 editedByUser=true 的用户确认标记、updatedAt 可被解析），再验文本内容；
 * 通过后**重建**一条字段与顺序固定的新记录：只取白名单字段，输入里的其他字段一律丢弃，
 * translatorVersion 盖成当前 VERSION，editedByUser 固定为 true。
 * 因此本函数幂等（对已归一化的记录再跑一次结果相同），且不改动入参。
 *
 * @param {*} record 待归一化的副本记录
 * @returns {{targetLocale: string, sourceHash: string, text: string, revision: number, editedByUser: boolean, translatorVersion: string, updatedAt: string}} 归一化后的副本
 * @throws {Error} 记录不合法时抛 code 400 / errorCode REVIEW_DISPLAY_RECORD_INVALID
 */
function normalize(record) {
  if (!record || Array.isArray(record) || record.targetLocale !== 'en-US' || !hashOk(record.sourceHash)
    || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.editedByUser !== true
    || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) throw fail(400, 'REVIEW_DISPLAY_RECORD_INVALID');
  return { targetLocale: 'en-US', sourceHash: record.sourceHash, text: validText(record.text), revision: record.revision,
    editedByUser: true, translatorVersion: VERSION, updatedAt: record.updatedAt };
}
/**
 * 生成"当前原文 + 已有副本"的状态快照。
 *
 * 纯计算：不落盘、不改动入参、不校验副本是否合法（合法性由 normalize 负责）。
 * 状态判定为：没有副本记 missing；副本摘要与当前原文一致记 current；不一致记 stale。
 * translation 原样带出传入的副本（不复制、不改写），便于调用方一并返回给前端。
 *
 * @param {object} review 复盘点评记录（原文）
 * @param {object|null} [record] 已有副本记录，缺省为 null
 * @returns {{sourceHash: string, targetLocale: string, translation: object|null, status: 'missing'|'current'|'stale'}} 状态快照
 */
function snapshot(review, record = null) {
  const hash = sourceHash(review);
  return { sourceHash: hash, targetLocale: 'en-US', translation: record,
    status: !record ? 'missing' : record.sourceHash === hash ? 'current' : 'stale' };
}
/**
 * 写入前的乐观并发校验（CAS），通过后返回当前状态快照。
 *
 * 校验顺序固定，且本函数不写任何数据、不改动入参：
 *   ① 请求形态：目标语言必须是 en-US、摘要形状合法、期望修订号是 [0, MAX_SAFE_INTEGER) 的安全整数；
 *   ② 请求针对的原文必须仍是当前原文（否则说明原文在用户编辑期间变了，旧副本不能直接续写）；
 *   ③ 期望修订号必须等于现有副本的修订号（没有副本按 0 算）。
 * 第 ③ 条是并发写保护：两个请求带同一修订号同时到达时只有一个能通过。
 *
 * @param {object} review 复盘点评记录（原文）
 * @param {object|null} record 现有副本记录
 * @param {object} request 写请求（targetLocale／sourceHash／expectedRevision）
 * @returns {object} 当前状态快照（与 snapshot 同形）
 * @throws {Error} 请求形态非法抛 400；原文已变抛 409 REVIEW_DISPLAY_SOURCE_CHANGED；修订号不符抛 409 REVIEW_DISPLAY_CHANGED
 */
function check(review, record, request) {
  const current = snapshot(review, record);
  if (request.targetLocale !== 'en-US' || !hashOk(request.sourceHash) || !Number.isSafeInteger(request.expectedRevision)
    || request.expectedRevision < 0 || request.expectedRevision >= Number.MAX_SAFE_INTEGER) throw fail(400, 'REVIEW_DISPLAY_REQUEST_INVALID');
  if (request.sourceHash !== current.sourceHash) throw fail(409, 'REVIEW_DISPLAY_SOURCE_CHANGED');
  if (request.expectedRevision !== (record?.revision || 0)) throw fail(409, 'REVIEW_DISPLAY_CHANGED');
  return current;
}
/**
 * 把副本投影到复盘对象上，供前端展示（不改动入参，也不落盘）。
 *
 * 原文不是 done 时**原样返回入参本身**（连引用都不换），保证未完成对局不会被挂上副本字段。
 * 传入副本优先；没有传入副本时退回复盘自带的 displayCopy 并归一化它，归一化失败会抛 400
 * 而不是静默丢弃——存储里出现坏副本属于必须暴露的问题。
 * 返回的是浅拷贝：除 displayCopy 与 displayCopyStatus 外的字段与入参共享引用。
 *
 * @param {object} review 复盘点评记录
 * @param {object|null} record 已归一化的副本记录
 * @returns {object} 带 displayCopy／displayCopyStatus 的复盘对象
 * @throws {Error} 复盘自带副本不合法时抛 code 400 / errorCode REVIEW_DISPLAY_RECORD_INVALID
 */
function apply(review, record) {
  if (!review || review.status !== 'done') return review;
  const copy = record || (review.displayCopy ? normalize(review.displayCopy) : null);
  return { ...review, displayCopy: copy, displayCopyStatus: snapshot(review, copy).status };
}
/**
 * 展示副本的按对局存储：一个对局一个文件，按档案 id 分目录。
 *
 * 文件位置：<root>/<profileId>/review-displays/<gameId>.json，与对局存档分离，
 * 因此写副本不会触碰存档、付费任务记录或原文。
 * 同一文件的写入经内部队列串行化，避免并发互相覆盖；读取不做缓存，每次都读盘。
 */
class ReviewDisplayStore {
  /**
   * 建立存储实例。
   *
   * @param {string} root 档案根目录（通常是 profiles.root）
   */
  constructor(root) { this.root = root; this.queues = new Map(); }
  /**
   * 计算某个对局的副本文件绝对路径（顺带做 id 形态校验）。
   *
   * 先校验 profileId／gameId 形状，不合法直接抛 400，避免非法 id 被拼进路径；
   * 校验通过后只做字符串拼接：不访问磁盘、不创建目录、不读文件。
   *
   * @param {string} pid 档案 id（36 位十六进制字符与连字符）
   * @param {string} gid 对局 id（字母或数字开头，最长 128 位）
   * @returns {string} 副本文件的绝对路径
   * @throws {Error} id 形态非法时抛 code 400 / errorCode REVIEW_DISPLAY_REQUEST_INVALID
   */
  file(pid, gid) {
    if (!/^[a-f0-9-]{36}$/i.test(pid) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(gid)) throw fail(400, 'REVIEW_DISPLAY_REQUEST_INVALID');
    return path.join(this.root, pid, 'review-displays', gid + '.json');
  }
  /**
   * 读取并归一化某个对局的展示副本。
   *
   * 读取顺序固定：先卡文件大小（超过 256KB 视为损坏，不解析）→ 解析 JSON →
   * 校验文档归属（schemaVersion 必须为 1，且 profileId／gameId 与请求一致，防止串档）→
   * 归一化其中的 record。没有文件时返回 null（"尚无副本"是正常状态，不是错误）；
   * 其余任何异常（解析失败、体积超限、归属不符、IO 故障）一律记为 503，
   * 绝不把坏数据当作副本返回。
   *
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @returns {object|null} 归一化后的副本；还没有副本时为 null
   * @throws {Error} id 非法抛 400；其余读取或校验失败抛 503 REVIEW_DISPLAY_STORAGE_FAILED
   */
  get(pid, gid) {
    try {
      const file = this.file(pid, gid);
      if (fs.statSync(file).size > 256 * 1024) throw Error('Too large');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong owner');
      return normalize(doc.record);
    // 失败分类：ENOENT＝还没有副本（返回 null）；请求参数问题原样上抛；其余一律记为存储故障
    } catch (error) { if (error.code === 'ENOENT') return null; if (error.errorCode === 'REVIEW_DISPLAY_REQUEST_INVALID') throw error;
      throw fail(503, 'REVIEW_DISPLAY_STORAGE_FAILED'); }
  }
  /**
   * 写入一条展示副本（队列串行 + 乐观并发 + 原子落盘）。
   *
   * 同一文件（绝对路径）的写入排队执行：前序任务失败不会阻断本次写入，但本次仍要等它结束，
   * 因此同一对局的写入不会互相覆盖。队列内按固定顺序执行：
   *   ① 重新解析最新原文（resolve 是"取最新"的回调，不是快照，避免拿旧原文写入）；
   *   ② 取现有副本（磁盘优先，退回复盘自带副本），交给 check 做 CAS 校验；
   *   ③ 归一化新记录，修订号在现有基础上加 1，updatedAt 取当前时间；
   *   ④ 先写临时文件再改名覆盖，保证读者看到的要么是旧文件、要么是完整新文件；
   *   ⑤ 落盘后再取一次最新原文摘要与校验时的比对，期间原文变了就拒绝
   *      （临时文件在 finally 里清理，成功失败都不留在磁盘上）。
   * 返回值是写入成功后的状态快照（此时必为 current）。本函数不改动对局存档与原文。
   *
   * @param {string} pid 档案 id
   * @param {string} gid 对局 id
   * @param {Function} resolve 取最新复盘点评的回调（每次调用都应返回当前原文）
   * @param {object} request 写请求（targetLocale／sourceHash／expectedRevision／text）
   * @returns {Promise<object>} 写入后的状态快照
   * @throws {Error} 参数非法抛 400、原文已变或修订号不符抛 409、存储故障抛 503
   */
  async put(pid, gid, resolve, request) {
    const file = this.file(pid, gid), prior = this.queues.get(file) || Promise.resolve();
    // 串行化：同一文件的写入排队执行；前序任务失败只吞掉其结果，不阻断本次写入
    const job = prior.catch(() => {}).then(async () => { // 队列内的实际写入：取最新记录 → CAS 校验 → 原子落盘 → 复验原文未变
      const review = resolve(), record = this.get(pid, gid) || review.displayCopy || null;
      const before = check(review, record, request), next = normalize({ targetLocale: 'en-US', sourceHash: before.sourceHash,
        text: request.text, revision: (record?.revision || 0) + 1, editedByUser: true, updatedAt: new Date().toISOString() });
      const tmp = tmpPathFor(file);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({ schemaVersion: 1, profileId: pid, gameId: gid, record: next }));
        if (sourceHash(resolve()) !== before.sourceHash) throw fail(409, 'REVIEW_DISPLAY_SOURCE_CHANGED');
        await fs.promises.rename(tmp, file);
      // 清理临时文件：改名成功后临时名已不存在；删除失败不影响本次结果，所以这里只吞掉错误
      } finally { await fs.promises.unlink(tmp).catch(() => {}); }
      return snapshot(review, next);
    });
    this.queues.set(file, job);
    // 收尾出队：只有自己仍是队尾时才删除队列项，避免把后来者的排队位置一并删掉
    try { return await job; } finally { if (this.queues.get(file) === job) this.queues.delete(file); }
  }
}
// 对外只暴露纯函数与存储类；MAX_TEXT／VERSION 供上层做输入上限与版本回显
module.exports = { MAX_TEXT, VERSION, fail, sourceHash, validText, normalize, snapshot, check, apply, ReviewDisplayStore };
