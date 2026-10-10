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
const { normalizeLocale } = require('../../../web/shared/locale-state');
// R1-05：中性合同（摘要／失败码／兼容合同／键）已下沉到平台层；本文件继续对外导出同样的名字。
const { PROMPT_VERSION, CONTRACT_VERSION, digest, failure, contractOf, acceptedKeyOf, candidateKeyOf, sha1 } =
  require('../../platform/journal-contract/contract');

/**
 * 记录完整性校验：`v===2` 且 `integrity` 等于"去掉 integrity 后的正文"的摘要。
 *
 * 留在本文件（不下沉到平台合同）：它校验的是**本存储的落盘格式**，属 journal 自己的 IO 语义，
 * 引擎侧不需要它。它依赖的 `digest` 已来自平台层。
 *
 * @param {object} entry 落盘记录
 * @returns {boolean} 是否完整
 */
function intact(entry) {
  if (entry?.v !== 2 || typeof entry.integrity !== 'string') return false;
  try { const { integrity, ...body } = entry; return integrity === digest(body); } catch (_) { return false; }
}

/** 已提交记录里参与"历史一致性"判定的受保护字段；其中任意一项漂移都按历史冲突处理 */
const PROTECTED_KEYS = ['contentLocale', 'rulesetId', 'rulesetVersion', 'rulesDigest'];

/**
 * 尽力关闭文件描述符。
 *
 * 约定：描述符未打开时什么都不做；关闭失败也**不改变**写入成功／仍需补救这个结论。
 *
 * @param {object} io 文件系统接口（可注入）
 * @param {number|undefined} fd 文件描述符
 */
function closeQuietly(io, fd) {
  if (fd === undefined) return;
  try { io.closeSync(fd); } catch (_) { /* already flushed or remains dirty */ }
}

/**
 * 尽力删除一个 journal 文件。
 *
 * 约定：失败被吞掉并返回 false（调用方据此不清理内存缓存），绝不因为删不掉而抛出。
 *
 * @param {{p: string}} row 文件行
 * @returns {boolean} true = 已删除
 */
function removeJournalFile(row) {
  try { fs.unlinkSync(row.p); return true; } catch (_) { return false; }
}

/**
 * 把文件名清单变成"文件 → 绝对路径 → 对局 id → 修改时间"的行，并按修改时间从新到旧排序。
 *
 * 约定：取不到 stat 的文件按 mtime 0 处理（排到最后，但仍参与受保护判定，不会被误删）。
 * 排序结果决定"哪些文件算最新"，因此必须是稳定的全序。
 *
 * @param {string} dir 存放目录
 * @param {string[]} files 文件名清单
 * @returns {Array<{f: string, p: string, gameId: string, mtime: number}>} 文件行（新 → 旧）
 */
function journalRows(dir, files) {
  // 逐个取 stat：单个文件取不到不影响整次扫描
  const rows = files.map((f) => {
    const p = path.join(dir, f);
    let st = null;
    try { st = fs.statSync(p); } catch (_) { /* 取不到 stat 时按 0 处理 */ }
    return { f, p, gameId: f.replace(/\.jsonl$/, ''), mtime: st ? st.mtimeMs : 0 };
  });
  // 新 → 旧：清理顺序与"保留最新的几个"都由这里定
  return rows.sort((a, b) => b.mtime - a.mtime);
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

  /**
   * 该对局的落盘路径。
   * @param {string} gameId 对局 id
   * @returns {string} `<dir>/<gameId>.jsonl`
   */
  file(gameId) { return path.join(this.dir, `${gameId}.jsonl`); }

  /**
   * 逐行吸收已经读到的 jsonl 文本。
   *
   * 约定：空行跳过；坏行只把该对局标为"损坏"，**不丢弃**同文件里其它完整记录——
   * 完整记录仍可免费重放；未知决策必须停下，不能再次付费。
   *
   * @param {string} gameId 对局 id
   * @param {string} txt 文件全文
   * @param {Map<string, object>} m 待填充的记录表（key → 记录）
   */
  _absorbLines(gameId, txt, m) {
    for (const line of txt.split('\n')) {
      if (!line) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o.k === 'string') m.set(o.k, o);
        else this.corrupt.add(gameId);
      } catch (_) { this.corrupt.add(gameId); /* 完整记录仍可免费重放；未知决策必须停下，不能再次付费。 */ }
    }
  }

  /**
   * 读取某个对局的全部记录并建内存缓存。
   *
   * 约定：文件不存在（ENOENT）视为"该局还没有记录"；**其它任何读取失败都失败关闭**
   * （抛统一失败对象），绝不当成缓存未命中——否则会重复付费。
   *
   * @param {string} gameId 对局 id
   * @returns {Map<string, object>} key → 记录
   */
  _load(gameId) {
    let m = this.cache.get(gameId);
    if (m) return m;
    m = new Map();
    this.corrupt.delete(gameId);
    try {
      const txt = this.io.readFileSync(this.file(gameId), 'utf8');
      this._absorbLines(gameId, txt, m);
    } catch (error) { if (error.code !== 'ENOENT') throw failure(); }
    this.cache.set(gameId, m);
    return m;
  }

  /**
   * 遗留记录（落盘时还没有 `v` 字段）能否复用：必须与当前提示词摘要逐字相同。
   *
   * 旧 jsonl 分不清"已接受输出"与"被中断的候选"，摘要对不上就必须失败关闭：
   * 既不能静默接受，也不能再次付费。
   *
   * @param {object} e 落盘记录
   * @param {string} promptHash 当前提示词摘要
   * @returns {boolean} true = 可复用
   * @throws 摘要缺失或不一致时抛出统一失败对象
   */
  _legacyUsable(e, promptHash) {
    if (!promptHash || !e.ph || e.ph !== promptHash) throw failure('JOURNAL_LEGACY_UNVERIFIED');
    return true;
  }

  /**
   * 已提交记录与当前合同的四个受保护字段是否全等。
   *
   * 约定：只有这四项一致才允许复用历史结论；记录本身不是 v2 或没有合同、以及任一字段漂移，
   * 都返回 false（由调用方按历史冲突失败关闭）。
   *
   * @param {object} e 落盘记录
   * @param {object} compatibility 当前兼容合同
   * @returns {boolean} true = 完全一致
   */
  _protectedMatch(e, compatibility) {
    if (e.v !== 2 || !e.compatibility) return false;
    // 逐项比对受保护字段：任一漂移即视为历史冲突
    return PROTECTED_KEYS.every((k) => e.compatibility[k] === compatibility[k]);
  }

  /**
   * 未提交记录与当前合同是否**全合同**一致（已提交记录只比受保护字段，见 `_protectedMatch`）。
   *
   * @param {object} e 落盘记录
   * @param {object} compatibility 当前兼容合同
   * @returns {boolean} true = 全合同一致
   */
  _fullContractMatch(e, compatibility) {
    return e.v === 2 && !!e.compatibility && digest(e.compatibility) === digest(compatibility);
  }

  /**
   * 判定一条已存在记录在当前合同下能否重放。
   *
   * 语义（与旧实现一致，不可放宽）：遗留记录走 `_legacyUsable`；有 v 的先校验完整性；
   * 已提交的必须受保护字段全等（否则历史冲突，失败关闭）；未提交的合同不同则计为
   * "不兼容"并当作未命中，交给上层重新询问。
   *
   * @param {object} e 落盘记录
   * @param {string} promptHash 当前提示词摘要
   * @param {object} compatibility 当前兼容合同
   * @returns {boolean} true = 可复用；false = 不兼容（已计入统计，调用方按未命中处理）
   */
  _replayable(e, promptHash, compatibility) {
    if (!e.v) return this._legacyUsable(e, promptHash);
    if (!intact(e)) throw failure('JOURNAL_CORRUPT');
    if (e.state === 'committed') {
      if (!this._protectedMatch(e, compatibility)) throw failure('JOURNAL_HISTORY_CONFLICT');
      return true;
    }
    if (!this._fullContractMatch(e, compatibility)) {
      this.stats.incompatible++; this.stats.misses++; return false;
    }
    return true;
  }

  /**
   * 记录"提示词漂移"（命中记录的摘要与当前摘要不同）。
   *
   * 约定：只影响统计与告警，**不改变**这次读取是否复用该记录；生产候选仍须全合同一致。
   *
   * @param {object} e 命中记录
   * @param {string} promptHash 当前提示词摘要
   * @param {string} key 决策点键
   */
  _noteDrift(e, promptHash, key) {
    if (!promptHash || !e.ph || e.ph === promptHash) return;
    this.stats.drift++;
    if (this.logger) this.logger.warn('ai', `journal 历史/检查读取遇到提示词漂移（决策点 ${key}）；生产候选仍须全合同一致`);
  }

  /**
   * 命中返回 {payload, usage, ph}，未命中返回 null
   *
   * 约定：`compatibility` 给出时才做历史一致性校验；该局有损坏行且要求兼容校验时失败关闭
   * （JOURNAL_CORRUPT），绝不当作未命中而重新付费。
   *
   * @param {string} gameId 对局 id
   * @param {string} key 决策点键
   * @param {string} promptHash 当前提示词摘要
   * @param {object|null} [compatibility] 当前兼容合同；缺省表示不做一致性校验
   * @returns {object|null} 命中记录；未命中返回 null
   */
  lookup(gameId, key, promptHash, compatibility = null) {
    if (!this.enabled) { this.stats.disabled++; return null; }
    this.flush(gameId);
    const e = this._load(gameId).get(key);
    if (!e) {
      if (compatibility && this.corrupt.has(gameId)) throw failure('JOURNAL_CORRUPT');
      this.stats.misses++; return null;
    }
    if (compatibility && !this._replayable(e, promptHash, compatibility)) return null;
    this.stats.hits++;
    this._noteDrift(e, promptHash, key);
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

  /**
   * 把内存里属于该对局的待落盘行追加写入并 fsync，成功后才从待补救表移除。
   *
   * 约定：以追加方式写（前置换行隔开上一次被截断的尾巴），写完即 fsync；
   * 写入失败统一转成失败关闭，且**仍然**关闭已打开的描述符。
   *
   * @param {string} gameId 对局 id
   * @throws 写入或同步失败时抛出统一失败对象
   */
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
      finally { closeQuietly(this.io, fd); }
    }
  }

  /**
   * 把一条候选记录升级为"已提交"，并立刻 flush。
   *
   * 约定：找不到该键说明内存与磁盘不一致，直接失败关闭；只有 committed 记录才可被 `accepted` 读取。
   *
   * @param {string} gameId 对局 id
   * @param {string} key 决策点键
   */
  commit(gameId, key) {
    if (!this.enabled) return;
    const entry = this._load(gameId).get(key);
    if (!entry) throw failure();
    this.record(gameId, key, { ...entry, promptHash: entry.ph, state: 'committed' });
    this.flush(gameId);
  }

  /**
   * 已接受记录是否仍与当前决策点、请求与合同相符。
   *
   * 约定：完整性、状态、`meta.kind`、请求摘要、决策点原文摘要与受保护字段**全部**相符才返回 true；
   * 任何一项不符都返回 false，由调用方按历史冲突失败关闭。
   *
   * @param {object} e 落盘记录
   * @param {object} point 决策点
   * @param {string} requestHash 该次请求的摘要
   * @param {object} compatibility 当前兼容合同
   * @returns {boolean} true = 完全相符
   */
  _acceptedMatch(e, point, requestHash, compatibility) {
    if (!intact(e) || e.state !== 'committed' || e.meta?.kind !== 'accepted') return false;
    if (e.meta.requestHash !== requestHash || !e.meta.origin) return false;
    if (digest(e.meta.origin) !== digest(point)) return false;
    return this._protectedMatch(e, compatibility);
  }

  /**
   * 读取某个决策点已封存的"已接受行动"。
   *
   * 约定：不存在返回 null；存在但与当前决策点／请求／合同不符时失败关闭
   * （JOURNAL_HISTORY_CONFLICT），返回的是深拷贝，调用方改不到缓存里的对象。
   *
   * @param {string} gameId 对局 id
   * @param {object} point 决策点
   * @param {string} requestHash 该次请求的摘要
   * @param {object} compatibility 当前兼容合同
   * @returns {object|null} 已接受记录的副本；不存在返回 null
   */
  accepted(gameId, point, requestHash, compatibility) {
    if (!this.enabled) return null;
    this.flush(gameId);
    const e = this._load(gameId).get(acceptedKeyOf(point));
    if (!e) return null;
    if (!this._acceptedMatch(e, point, requestHash, compatibility)) throw failure('JOURNAL_HISTORY_CONFLICT');
    this.stats.hits++;
    return structuredClone(e);
  }

  /**
   * 封存一次"已接受行动"：写入 committed 记录（规范化值、请求摘要、合同、轨迹、记忆与用量）。
   *
   * 约定：键由决策点稳定推导，因此同一决策点重复封存是覆盖而非追加，不会产生第二条历史。
   *
   * @param {string} gameId 对局 id
   * @param {object} point 决策点
   * @param {{value: *, requestHash: string, compatibility: object, trace: *, agentState: *, usage: *}} sealPayload 封存内容
   */
  seal(gameId, point, { value, requestHash, compatibility, trace, agentState, usage }) {
    if (!this.enabled) return;
    this.record(gameId, acceptedKeyOf(point), { payload: value, state: 'committed', compatibility, usage,
      meta: { kind: 'accepted', origin: point, requestHash, trace, agentState } });
    this.flush(gameId);
  }

  /** 对局结束后可释放内存缓存（文件保留，仍可复现） */
  forget(gameId) { this.flush(gameId); this.cache.delete(gameId); this.corrupt.delete(gameId); }

  /**
   * 该对局当前已知的记录条数（按需读取并建缓存）。
   * @param {string} gameId 对局 id
   * @returns {number} 记录条数
   */
  size(gameId) { return this._load(gameId).size; }

  /**
   * 列出存放目录下全部 journal 文件。
   *
   * 约定：目录不可读时返回 null（**不当作"没有文件"**），由调用方按"本次不清理"处理。
   *
   * @returns {string[]|null} 文件名清单；不可读返回 null
   */
  _listJournalFiles() {
    try {
      // 只收 journal 自己的 .jsonl：目录里可能还有别的文件，一律不碰
      return fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl'));
    } catch (_) { return null; }
  }

  /**
   * 判定一个 journal 文件是否受保护（不得自动清理）。
   *
   * 受保护 = 读不出来、含损坏行、含任何"非可丢弃或非未提交"的记录、或内存里仍有同局的未落盘改动。
   *
   * @param {{gameId: string, p: string}} row 文件行
   * @param {boolean} wasCached 调用前该对局是否已在内存缓存里（决定读完后是否释放内存）
   * @returns {boolean} true = 受保护
   */
  _isProtected(row, wasCached) {
    let entries;
    try { entries = this._load(row.gameId); } catch (_) { return true; }
    // Startup scans must not retain every archived game's private replies in RAM.
    if (!wasCached) this.cache.delete(row.gameId);
    if (this.corrupt.has(row.gameId)) return true;
    // 逐条记录判定：任一记录不可丢弃或不是未提交状态，整份文件保留
    if ([...entries.values()].some((e) => !intact(e) || e.state !== 'pending' || !e.disposable)) return true;
    // 仍有未落盘改动时保留：删掉文件会让内存里的待补救记录指向不存在的路径
    return [...this.dirty.values()].some((r) => r.gameId === row.gameId);
  }

  /**
   * 只清理显式标为可丢弃的未提交缓存；潜在已付费历史、损坏和不可读文件全部保留。
   *
   * 约定：按修改时间从新到旧遍历，受保护的文件只计入 `stats.protected`；
   * 其余文件在"可丢弃计数达到 maxFiles"或"超过 maxAgeMs"时才删除，删除失败不抛。
   *
   * @param {{maxFiles?: number, maxAgeMs?: number}} [opts] 保留的可丢弃文件数与最长保留时长
   * @returns {number} 实际删除的文件数
   */
  prune({ maxFiles = 300, maxAgeMs = 7 * 24 * 3600 * 1000 } = {}) {
    const files = this._listJournalFiles();
    if (files === null) return 0;
    const now = Date.now();
    const rows = journalRows(this.dir, files);
    let removed = 0;
    let disposable = 0;
    for (const row of rows) {
      if (this._isProtected(row, this.cache.has(row.gameId))) { this.stats.protected++; continue; }
      // 先到 maxFiles 上限或超过保留时长才删；disposable 只在未受保护的文件上累加
      if (disposable++ < maxFiles && now - row.mtime <= maxAgeMs) continue;
      if (removeJournalFile(row)) {
        this.cache.delete(row.gameId); this.corrupt.delete(row.gameId); removed++;
      }
    }
    return removed;
  }
}

module.exports = { DecisionJournal, keyOf, PROMPT_VERSION, CONTRACT_VERSION, sha1, digest, contractOf, acceptedKeyOf, candidateKeyOf, failure };
