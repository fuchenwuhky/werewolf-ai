/**
 * journal.js — 决策 journal（P1-1 / P1-2）：让"断点恢复"变成幂等重放。
 *
 * 问题：恢复 = 从锚点重放整个阶段（发言/夜晚）。旧实现会把该阶段已经问过的 LLM 决策**重新问一遍**，
 *       既多花钱又多花时间，还因为模型有随机性而让"恢复后的对局"和"崩溃前的对局"走向不同。
 *
 * 原始候选：prompt/schema/rules/locale/snapshot 全合同相同才可重新校验，重试另键。
 * 已接受行动：引擎校验后封存规范化值、私密诊断和记忆；按每座位任务序号免费重放。
 * 旧 p1 键保持原字节，无法证明兼容时暂停，绝不靠全局升版本重问整局。
 * 文件损坏/读写故障不能当缓存 miss；可能已付费的记录不自动过期删除。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeLocale } = require('../../../web/shared/locale-state');
const { canonical } = require('../../engine/rules/ruleset');

/** Legacy key family, not an invalidation switch. Paid history must retain its keys. */
const PROMPT_VERSION = 'p1';
const CONTRACT_VERSION = 'decision-2026-10-03-1';
const digest = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function failure(code = 'JOURNAL_STORAGE_UNAVAILABLE') {
  return Object.assign(new Error(code === 'JOURNAL_LEGACY_UNVERIFIED'
    ? 'This legacy reply has no acceptance proof and its prompt cannot be verified. Recovery is paused; no replacement model request was sent.'
    : code === 'JOURNAL_CORRUPT'
      ? 'The private decision journal contains an incomplete or damaged record. Recovery is paused; no replacement model request was sent.'
    : code === 'JOURNAL_HISTORY_CONFLICT'
      ? 'The sealed decision does not match this game, request or rule version. Recovery is paused; no replacement model request was sent.'
      : 'The private decision journal could not be read or saved. Recovery is paused to avoid repeating a paid request.'),
  { code, fatal: true, local: true, kind: 'storage', retryable: false });
}
function contractOf(game, promptHash, schema = null, snapshot = promptHash) {
  return { version: CONTRACT_VERSION, promptHash, schemaHash: digest(schema), snapshotHash: digest(snapshot),
    contentLocale: game.contentLocale || 'zh-CN', rulesetId: game.rulesetId || 'legacy-1.5.2',
    rulesetVersion: game.rulesetVersion || '1', rulesDigest: game.rulesDigest || null };
}
function acceptedKeyOf(point) {
  return 'accepted.' + digest({ family: 'accepted-1', gameId: point.gameId, day: point.day, phase: point.phase,
    seat: point.seat, task: point.task, ordinal: point.ordinal, contentLocale: point.contentLocale || 'zh-CN' }).slice(0, 32);
}
function candidateKeyOf(point, variant = '') { return 'candidate.' + digest([acceptedKeyOf(point), variant]).slice(0, 32); }
function intact(entry) {
  if (entry?.v !== 2 || typeof entry.integrity !== 'string') return false;
  try { const { integrity, ...body } = entry; return integrity === digest(body); } catch (_) { return false; }
}

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

/**
 * 决策点的稳定标识。
 * variant：重试/追问等"同一决策点的不同问法"（通常是 _retryNote），默认空串。
 */
function keyOf({ gameId, day, phase, seq, seat, task, variant = '', contentLocale }) {
  const locale = contentLocale === undefined ? 'zh-CN' : normalizeLocale(contentLocale);
  if (!locale) throw new TypeError('Invalid journal content locale');
  // Keep p1 Chinese keys byte-for-byte: old paid decisions must remain replayable.
  // English is a separate prompt family, never a UI-language-dependent cache.
  const version = locale === 'zh-CN' ? PROMPT_VERSION : `${PROMPT_VERSION}/en-US/1`;
  return sha1([version, gameId, day, phase, seq, seat, task, variant].join('\u0001')).slice(0, 24);
}

class DecisionJournal {
  /**
   * @param dir 存放目录（每个对局一个 <gameId>.jsonl）
   * @param opts.enabled 关闭时 lookup 恒为 null、record 不落盘（用于排查/对照实验）
   */
  constructor(dir, { enabled = true, logger = null, io = fs } = {}) {
    this.dir = dir;
    this.enabled = !!enabled;
    this.logger = logger;
    this.io = io;
    this.dirty = new Map();
    this.cache = new Map(); // gameId -> Map(key -> entry)
    this.corrupt = new Set();
    this.stats = { hits: 0, misses: 0, drift: 0, records: 0, disabled: 0, incompatible: 0, protected: 0 };
  }

  file(gameId) { return path.join(this.dir, `${gameId}.jsonl`); }

  _load(gameId) {
    let m = this.cache.get(gameId);
    if (m) return m;
    m = new Map();
    this.corrupt.delete(gameId);
    try {
      const txt = this.io.readFileSync(this.file(gameId), 'utf8');
      for (const line of txt.split('\n')) {
        if (!line) continue;
        try {
          const o = JSON.parse(line);
          if (o && typeof o.k === 'string') m.set(o.k, o);
          else this.corrupt.add(gameId);
        } catch (_) { this.corrupt.add(gameId); /* 完整记录仍可免费重放；未知决策必须停下，不能再次付费。 */ }
      }
    } catch (error) { if (error.code !== 'ENOENT') throw failure(); }
    this.cache.set(gameId, m);
    return m;
  }

  /** 命中返回 {payload, usage, ph}，未命中返回 null */
  lookup(gameId, key, promptHash, compatibility = null) {
    if (!this.enabled) { this.stats.disabled++; return null; }
    this.flush(gameId);
    const e = this._load(gameId).get(key);
    if (!e) {
      if (compatibility && this.corrupt.has(gameId)) throw failure('JOURNAL_CORRUPT');
      this.stats.misses++; return null;
    }
    if (compatibility) {
      if (!e.v) {
        // Old JSONL never distinguished accepted output from an interrupted candidate.
        // Equal complete prompts may be revalidated; unknown/drifting legacy replies must
        // not be silently accepted OR silently charged again.
        if (!promptHash || !e.ph || e.ph !== promptHash) throw failure('JOURNAL_LEGACY_UNVERIFIED');
      } else if (!intact(e)) { throw failure('JOURNAL_CORRUPT');
      } else if (e.state === 'committed') {
        if (e.v !== 2 || !e.compatibility || ['contentLocale','rulesetId','rulesetVersion','rulesDigest']
          .some(k => e.compatibility[k] !== compatibility[k])) throw failure('JOURNAL_HISTORY_CONFLICT');
      } else if (e.v !== 2 || !e.compatibility || digest(e.compatibility) !== digest(compatibility)) {
        this.stats.incompatible++; this.stats.misses++; return null;
      }
    }
    this.stats.hits++;
    if (promptHash && e.ph && e.ph !== promptHash) {
      this.stats.drift++;
      if (this.logger) this.logger.warn('ai', `journal 历史/检查读取遇到提示词漂移（决策点 ${key}）；生产候选仍须全合同一致`);
    }
    return e;
  }

  /**
   * 落盘并 fsync；失败保留内存待补救。接受行动和任何后续请求前必须成功 flush。
   * disposable 只用于明确无付费历史的可丢弃数据，实际模型候选默认保留。
   */
  record(gameId, key, { payload, usage = null, promptHash = '', meta = null, compatibility = null, state = 'pending', disposable = false }) {
    if (!this.enabled) return;
    const body = structuredClone({ v: 2, state, k: key, t: Date.now(), ph: promptHash, payload, usage, meta, compatibility, disposable });
    const entry = { ...body, integrity: digest(body) };
    this._load(gameId).set(key, entry);
    this.stats.records++;
    this.dirty.set(`${gameId}/${key}`, { gameId, entry });
    try {
      this.flush(gameId);
    } catch (err) {
      if (this.logger) this.logger.warn('ai', 'journal 写入待补救；接受行动或再次请求前必须保存成功');
    }
    return entry;
  }

  flush(gameId) {
    if (!this.enabled) return;
    for (const [id, row] of this.dirty) {
      if (row.gameId !== gameId) continue;
      let fd;
      try {
        this.io.mkdirSync(this.dir, { recursive: true });
        fd = this.io.openSync(this.file(gameId), 'a');
        // Prefix newline isolates a previous truncated tail from the next complete row.
        this.io.appendFileSync(fd, '\n' + JSON.stringify(row.entry) + '\n');
        this.io.fsyncSync(fd);
        this.dirty.delete(id);
      } catch (_) { throw failure(); }
      finally { if (fd !== undefined) { try { this.io.closeSync(fd); } catch (_) { /* already flushed or remains dirty */ } } }
    }
  }

  commit(gameId, key) {
    if (!this.enabled) return;
    const entry = this._load(gameId).get(key);
    if (!entry) throw failure();
    this.record(gameId, key, { ...entry, promptHash: entry.ph, state: 'committed' });
    this.flush(gameId);
  }

  accepted(gameId, point, requestHash, compatibility) {
    if (!this.enabled) return null;
    this.flush(gameId);
    const e = this._load(gameId).get(acceptedKeyOf(point));
    if (!e) return null;
    if (!intact(e) || e.state !== 'committed' || e.meta?.kind !== 'accepted' || e.meta.requestHash !== requestHash || !e.meta.origin
      || digest(e.meta.origin) !== digest(point) || !e.compatibility
      || ['contentLocale','rulesetId','rulesetVersion','rulesDigest'].some(k => e.compatibility[k] !== compatibility[k])) {
      throw failure('JOURNAL_HISTORY_CONFLICT');
    }
    this.stats.hits++;
    return structuredClone(e);
  }

  seal(gameId, point, { value, requestHash, compatibility, trace, agentState, usage }) {
    if (!this.enabled) return;
    this.record(gameId, acceptedKeyOf(point), { payload: value, state: 'committed', compatibility, usage,
      meta: { kind: 'accepted', origin: point, requestHash, trace, agentState } });
    this.flush(gameId);
  }

  /** 对局结束后可释放内存缓存（文件保留，仍可复现） */
  forget(gameId) { this.flush(gameId); this.cache.delete(gameId); this.corrupt.delete(gameId); }

  size(gameId) { return this._load(gameId).size; }

  /** 只清理显式标为可丢弃的未提交缓存；潜在已付费历史、损坏和不可读文件全部保留。 */
  prune({ maxFiles = 300, maxAgeMs = 7 * 24 * 3600 * 1000 } = {}) {
    let removed = 0;
    let files;
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl'));
    } catch (_) { return 0; }
    const now = Date.now();
    const stats = files.map((f) => {
      const p = path.join(this.dir, f);
      let st = null;
      try { st = fs.statSync(p); } catch (_) {}
      return { f, p, mtime: st ? st.mtimeMs : 0 };
    }).sort((a, b) => b.mtime - a.mtime);
    let disposable = 0;
    for (let i = 0; i < stats.length; i++) {
      const s = stats[i];
      const gameId = s.f.replace(/\.jsonl$/, '');
      const wasCached = this.cache.has(gameId);
      let entries;
      try { entries = this._load(gameId); } catch (_) { this.stats.protected++; continue; }
      // Startup scans must not retain every archived game's private replies in RAM.
      if (!wasCached) this.cache.delete(gameId);
      if (this.corrupt.has(gameId) || [...entries.values()].some(e => !intact(e) || e.state !== 'pending' || !e.disposable)
        || [...this.dirty.values()].some(r => r.gameId === gameId)) {
        this.stats.protected++; continue;
      }
      if (disposable++ >= maxFiles || now - s.mtime > maxAgeMs) {
        try { fs.unlinkSync(s.p); this.cache.delete(gameId); this.corrupt.delete(gameId); removed++; } catch (_) {}
      }
    }
    return removed;
  }
}

module.exports = { DecisionJournal, keyOf, PROMPT_VERSION, CONTRACT_VERSION, sha1, digest, contractOf, acceptedKeyOf, candidateKeyOf, failure };
