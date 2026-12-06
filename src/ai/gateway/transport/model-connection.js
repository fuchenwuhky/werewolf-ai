/** Device-only connection evidence. Never trusts client status or stores credentials. */
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DEFAULT_CONFIG } = require('../../../platform/config/config');
const { tmpPathFor } = require('../../../platform/persistence/tmp-files');

/** 连接证据只认证这些字段：端点、凭据、主/快模型。预算、节奏、超时等字段不影响连接是否可用。 */
const CONNECTION_FIELDS = Object.freeze(['baseUrl', 'apiKey', 'apiKeys', 'model', 'modelFast']);

/** 连接字段取值；apiKeys 顺序不影响连接结论，排序后归一。 */
function connectionValues(config) {
  const values = [];
  for (const key of CONNECTION_FIELDS) {
    const value = config[key] ?? DEFAULT_CONFIG[key];
    values.push([key, key === 'apiKeys' && Array.isArray(value) ? [...value].sort() : value]);
  }
  return values;
}

/**
 * 配置指纹：只按连接字段（端点/凭据/主快模型）取值，整体取 sha256。
 * 约定：一次成功只证明"这一份连接配置"可用；改预算、节奏、并发等非连接字段不得作废已验证状态（ISS-C05-04）。
 * @param {object} config 待指纹化的配置
 * @returns {string} 64 位小写十六进制指纹
 */
function fingerprint(config) {
  return crypto.createHash('sha256').update(JSON.stringify(connectionValues(config))).digest('hex');
}

/** 记录外壳：版本号、指纹、修订号与状态枚举必须齐备且类型正确，缺一项就不算可信记录 */
function validEnvelope(value) {
  return value?.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(value.fingerprint)
    && Number.isSafeInteger(value.revision) && value.revision >= 1
    && ['unverified', 'verified', 'failed'].includes(value.status);
}

/**
 * 结论证据：只有"已出结论"（verified/failed）的记录才要求带检测时间与延迟。
 * 约定：unverified 表示"还没测过"，本来就没有证据可查，因此不要求这两个字段。
 */
function validEvidence(value) {
  if (value.status === 'unverified') return true;
  return Number.isSafeInteger(value.checkedAt) && value.checkedAt > 0
    && Number.isFinite(value.latencyMs) && value.latencyMs >= 0;
}

/**
 * 判定从磁盘读到的记录是否可信（失败关闭）。
 * 约定：外壳或证据任一不合格都按"没有记录"处理 —— 读不懂的记录绝不当成"已验证"。
 * @param {*} value 反序列化后的记录
 * @returns {boolean} 是否可作为可信记录使用
 */
function validRecord(value) {
  return validEnvelope(value) && validEvidence(value);
}

/**
 * 取"已出结论且已落盘"的记录：dirty、无记录、状态为 unverified 三种情况都返回 null。
 * 约定：这是对外快照的唯一证据入口 —— 没有确凿证据就等于没有证据。
 * @param {object|null} record 内存里的记录
 * @param {boolean} dirty 记录是否尚未落盘
 * @returns {object|null} 可作为结论展示的记录；否则 null
 */
function settledRecord(record, dirty) {
  if (dirty || !record || record.status === 'unverified') return null;
  return record;
}

class ModelConnection {
  /**
   * 连接证据存储。
   * 约定：读不到／读不懂的记录一律置 null（失败关闭，不猜成"已验证"）；io 与 now 可注入，便于测试与时钟控制。
   * @param {string} file 证据文件路径
   * @param {{io?: object, now?: Function}} [deps] 文件系统与时钟（默认真实 fs / Date.now）
   */
  constructor(file, { io = fs, now = Date.now } = {}) {
    this.file = file; this.io = io; this.now = now; this.attempt = 0; this.dirty = false;
    try { const record = JSON.parse(io.readFileSync(file, 'utf8')); this.record = validRecord(record) ? record : null; }
    catch (_) { this.record = null; } // 文件不存在或内容损坏：按"从未验证过"处理
  }

  /**
   * 原子落盘：先写同目录临时文件再改名，避免半个 JSON 被后来者读成"已验证"。
   * 约定：写失败时把 dirty 置真（证据仍是"未落盘"）、清掉本次临时文件，再抛可识别的存储错误；
   * 抛错前绝不留下"已保存"的假象，调用方必须按失败处理。
   */
  persist() {
    const temporary = tmpPathFor(this.file);
    try {
      this.io.writeFileSync(temporary, JSON.stringify(this.record), { mode: 0o600 });
      this.io.renameSync(temporary, this.file); this.dirty = false;
    } catch (_) {
      this.dirty = true;
      try { this.io.unlinkSync(temporary); } catch (_) { /* Only this write's temporary file. */ }
      throw Object.assign(new Error('Connection verification could not be saved'), { errorCode: 'CONFIG_VERIFICATION_STORAGE', code: 500 });
    }
  }

  /**
   * 让存储与给定配置对齐：指纹不同就作废旧证据（revision+1、状态回到 unverified、attempt+1）并落盘。
   * 约定：只要证据是脏的（dirty）就必须先落盘 —— 未落盘的修订号也必须活过重启，创建守卫依赖它；
   * 返回落盘后的快照，调用方看到的结论永远与磁盘一致。
   * @param {object} config 当前配置
   * @returns {object} 对齐后的快照
   */
  sync(config) {
    const hash = fingerprint(config);
    if (this.record?.fingerprint !== hash) {
      this.record = { schemaVersion: 1, fingerprint: hash, revision: (this.record?.revision || 0) + 1, status: 'unverified' };
      this.attempt++;
      // Changed evidence is invalidated before it can be read or a new test starts.
      this.dirty = true; // Initial revisions must also survive restart for creation guards.
    }
    if (this.dirty) this.persist();
    return this.snapshot();
  }

  /**
   * 对外快照。
   * 约定：dirty（还没落盘）或记录本身是 unverified 时，状态一律报 unverified、检测时间与延迟报 null；
   * 只有确实落盘且已出结论的证据才会被读成 verified/failed，revision 则如实回报（创建守卫要用它）。
   * @returns {{status:string, revision:number, checkedAt:number|null, latencyMs:number|null}} 可展示的连接结论
   */
  snapshot() {
    const r = settledRecord(this.record, this.dirty);
    return { status: r?.status || 'unverified', revision: this.record?.revision || 0,
      checkedAt: r ? r.checkedAt : null,
      latencyMs: r ? r.latencyMs : null };
  }

  /**
   * 开始一次连接测试：先与配置对齐，再发一张一次性令牌，并把状态立刻落成 unverified。
   * 约定：令牌绑定当时的指纹+修订号+尝试号；落盘发生在派发之前 —— 崩溃或测试失败都不能让上一枚绿灯复活。
   * @param {object} config 当前配置
   * @returns {{fingerprint:string, revision:number, attempt:number}} 只能由 complete 兑现的令牌
   */
  begin(config) {
    this.sync(config);
    const token = { fingerprint: this.record.fingerprint, revision: this.record.revision, attempt: ++this.attempt };
    this.record = { schemaVersion: 1, fingerprint: token.fingerprint, revision: token.revision, status: 'unverified' };
    this.persist(); // A crash or failed test must not resurrect the previous green indicator.
    return token;
  }

  /**
   * 兑现令牌并记录结论。
   * 约定：先按当前配置对齐；令牌的尝试号／修订号／指纹任一对不上就返回 null（迟到或过期的测试不得写入结论）；
   * 落盘失败时把内存状态退回 unverified 再抛错，绝不让"已验证"只活在内存里。
   * @param {object} token begin 发出的令牌
   * @param {object} current 当前配置
   * @param {{ok:boolean, latencyMs?:number}} result 本次连接测试的结论
   * @returns {object|null} 成功时返回新快照；令牌已失效时返回 null
   */
  complete(token, current, result) {
    this.sync(current);
    if (token.attempt !== this.attempt || token.revision !== this.record.revision || token.fingerprint !== this.record.fingerprint) return null;
    this.record = { schemaVersion: 1, fingerprint: token.fingerprint, revision: token.revision,
      status: result.ok === true ? 'verified' : 'failed', checkedAt: this.now(),
      latencyMs: Math.max(0, Number(result.latencyMs) || 0) };
    try { this.persist(); }
    catch (e) { this.record.status = 'unverified'; throw e; }
    return this.snapshot();
  }
}
module.exports = { ModelConnection, fingerprint };
