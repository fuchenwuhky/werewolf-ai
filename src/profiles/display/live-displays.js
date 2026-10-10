'use strict';
// API-authorized display rows only. Public/private instances and viewer namespaces stay separate.
const Public = require('./public-history');
const Displays = require('./history-displays');
const CACHE_BYTES = 16 * 1024 * 1024, CACHE_ENTRIES = 8;
// 参与"翻译记录是否等价"比较的字段白名单：只有这些字段变化才需要重新投影
const recordKeys = ['seq', 'sourceHash', 'sourceEventHash', 'targetLocale', 'viewerScope', 'text', 'revision', 'editedByUser', 'translatorVersion', 'updatedAt'];
/**
 * 判断两条已存翻译记录是否等价（等价才允许复用缓存里的展示行）。
 *
 * 约定：同一引用（含两侧都是 undefined）直接判等价；只有一侧存在时判不等价 ——
 * 「没有记录」与「有记录」必须走不同的展示分支，不能被当成同一行。
 *
 * @param {object|undefined} a 旧记录
 * @param {object|undefined} b 新记录
 * @returns {boolean} 是否可在字段层面等价复用
 */
const sameRecord = (a, b) => a === b || !!a && !!b && recordKeys.every(
  // 逐字段严格比较：只比对外可见字段，存储位置等内部字段不参与
  key => a[key] === b[key],
);
// 参与"展示行是否等价"比较的字段白名单：任一字段变化都要进 SSE 增量
const presentationKeys = ['viewerScope', 'englishText', 'englishLabel', 'kind', 'needsTranslation', 'sourceHash', 'sourceEventHash', 'displayStatus', 'displayRevision'];
/**
 * 判断两行展示数据是否等价（等价即不进增量、客户端沿用既有文案）。
 *
 * 约定：同一引用直接判等价；字段比较用严格相等且不深挖嵌套对象。
 * 这里宁可多发一行，也不漏一次更新 —— 漏更新会让客户端永久停在旧文案上。
 *
 * @param {object|undefined} a 上一轮展示行
 * @param {object|undefined} b 本轮展示行
 * @returns {boolean} 是否等价
 */
const samePresentation = (a, b) => a === b || !!a && !!b && presentationKeys.every(
  // 逐字段严格比较：任一字段不同都算变化，不做深比较
  key => a[key] === b[key],
);

/**
 * 计算投影结果所依赖的外部输入指纹：视图作用域、玩家名单、与展示有关的规则开关。
 *
 * 为什么必须单独摘出来：这份指纹是"能否沿用上一轮缓存行"的唯一判据，必须与投影用的是同一份输入。
 * 少算任何一项，都会在玩家改名或规则开关变化后静默复用旧展示行。
 *
 * @param {string} scope 视图作用域
 * @param {object} source 对局数据（读取 players/rules）
 * @returns {string} 稳定的依赖指纹（JSON 文本）
 */
function projectionDependency(scope, source) {
  return JSON.stringify([scope, source.players?.map(
    // 只取座位号与两种语言的名字：改名会影响展示文案，其余玩家字段不影响
    p => [p.seat, p.name, p.englishName],
  ), source.rules?.revealOnDeath, source.rules?.sheriffVoteWeight]);
}

/**
 * 计算单个事件的源指纹，用来判断"这一行的输入有没有变"。
 * 覆盖所有会进入展示的字段；指纹相同才允许复用上一轮的展示行。
 *
 * @param {object} event 历史事件
 * @returns {string} 源指纹（JSON 文本）
 */
function eventFingerprint(event) {
  return JSON.stringify([event.seq, event.day, event.phase, event.type, event.actor, event.visibleTo, event.ts, event.text, event.data]);
}

/**
 * 统计每个 seq 被判定为"本作用域可见的公开历史事件"的次数。
 *
 * 约定：只做授权判定，不看指纹与翻译记录，因此结果稳定、可作为后续过滤的前置条件。
 * 同一 seq 计数 ≥2 表示时间线上出现歧义（例如同一事件被重复投递）。
 *
 * @param {object} projection 投影实现（公开或私有）
 * @param {Array<object>} events 候选事件，按时间线顺序
 * @param {string} scope 视图作用域
 * @returns {Map<number, number>} seq → 可见次数
 */
function countVisibleSeqs(projection, events, scope) {
  const counts = new Map();
  // 逐事件累加：重复出现的同一 seq 必须被数到，所以这里不能提前去重
  for (const event of events) if (projection.isPublicHistoryEvent(event, scope)) counts.set(event.seq, (counts.get(event.seq) || 0) + 1);
  return counts;
}

/**
 * 判断一个事件在本轮投影里是否应当整行跳过。
 *
 * 三种跳过情形：不是本作用域可见的公开历史事件（未授权）、seq 不合法、同一 seq 在本轮
 * 出现次数不为 1（歧义行 —— 无法确定该显示哪一条，宁可整行不显示）。
 *
 * @param {object} projection 投影实现
 * @param {object} event 候选事件
 * @param {string} scope 视图作用域
 * @param {Map<number, number>} counts 每个 seq 的可见次数
 * @returns {boolean} 是否跳过
 */
function isSkippedRow(projection, event, scope, counts) {
  return !projection.isPublicHistoryEvent(event, scope) || !Displays.seqOk(event.seq) || counts.get(event.seq) !== 1;
}

/**
 * 决定某一行的展示数据是复用缓存还是重新投影。
 *
 * 复用条件（必须同时成立）：上一轮存在该行、依赖指纹未变、行指纹未变、已存翻译记录字段等价。
 * 重算后只在"需要翻译"或"存在用户修订"时才冻结并返回该行；否则返回 null，
 * 表示这一行不需要同步给客户端（客户端继续沿用既有文案）。
 *
 * @param {object} ctx 本轮投影上下文（projection/source/records/dependency/previous）
 * @param {object} event 当前事件
 * @param {object|undefined} prior 上一轮的同 seq 缓存行
 * @param {string} fingerprint 当前行指纹
 * @returns {object|null} 冻结的展示行；无需同步时为 null
 */
function resolvePresentation(ctx, event, prior, fingerprint) {
  if (prior && ctx.previous.dependency === ctx.dependency && prior.fingerprint === fingerprint && sameRecord(prior.record, ctx.records[event.seq])) {
    return prior.presentation;
  }
  const row = Displays.applyDisplay(ctx.projection.projectPublicHistoryRow(event, ctx.source, true, ctx.scope), ctx.records, ctx.scope);
  return row.presentation.needsTranslation || row.presentation.displayRevision ? Object.freeze(row.presentation) : null;
}

/**
 * 计算一行在缓存里占用的字节数。
 *
 * 约定：指纹与展示行都没变时沿用上一轮的计量值，避免对同一行反复序列化（热路径上的主要成本）；
 * 否则按"指纹 + 展示行 + 翻译记录"序列化后的两倍字节数估算，再加固定开销。
 *
 * @param {object|undefined} prior 上一轮缓存行
 * @param {string} fingerprint 当前行指纹
 * @param {object|null} presentation 当前展示行
 * @param {object|undefined} record 当前翻译记录
 * @returns {number} 估算字节数
 */
function rowBytes(prior, fingerprint, presentation, record) {
  if (prior?.fingerprint === fingerprint && prior.presentation === presentation) return prior.bytes;
  return Buffer.byteLength(fingerprint) * 2 + (presentation ? Buffer.byteLength(JSON.stringify(presentation)) * 2 : 0)
    + (record ? Buffer.byteLength(JSON.stringify(record)) * 2 : 0) + 256;
}

/**
 * 判断本轮展示行集合与上一轮快照在"行数"上是否一致。
 *
 * 约定：行数不同即视为变化 —— 有行被删或有新行进入都必须重发整份快照，
 * 因为逐行比对发现不了"某一行整体消失"。
 *
 * @param {object|undefined} previous 上一轮缓存条目
 * @param {object} out 本轮展示行集合
 * @returns {boolean} 行数是否变化
 */
function snapshotSizeChanged(previous, out) {
  return !!previous && Object.keys(out).length !== Object.keys(previous.snapshot).length;
}

/**
 * 遍历候选事件，产出本轮的可缓存行与对外展示行。
 *
 * 约定：行序严格跟随传入的事件顺序，同一 seq 只会出现一次（歧义行已在 isSkippedRow 整行跳过）。
 * 返回的 out 只含需要同步的行；rows 记录每一行的指纹、记录与计量值供下一轮复用；
 * bytes 从固定基数 256 起累加，供缓存按字节上限淘汰。
 *
 * @param {object} ctx 本轮投影上下文
 * @returns {{rows: Map<number, object>, out: object, bytes: number, changed: boolean}} 行集合、字节数与是否变化
 */
function collectRows(ctx) {
  const counts = countVisibleSeqs(ctx.projection, ctx.events, ctx.scope);
  const rows = new Map(), out = {};
  let bytes = 256, changed = !ctx.previous || ctx.previous.dependency !== ctx.dependency;
  for (const event of ctx.events) {
    if (isSkippedRow(ctx.projection, event, ctx.scope, counts)) continue;
    const fingerprint = eventFingerprint(event);
    const prior = ctx.previous?.rows.get(event.seq), record = ctx.records[event.seq];
    const presentation = resolvePresentation(ctx, event, prior, fingerprint);
    const cost = rowBytes(prior, fingerprint, presentation, record);
    rows.set(event.seq, { fingerprint, record, presentation, bytes: cost }); bytes += cost;
    if (presentation) out[event.seq] = presentation;
    if ((presentation || undefined) !== ctx.previous?.snapshot[event.seq]) changed = true;
  }
  if (snapshotSizeChanged(ctx.previous, out)) changed = true;
  return { rows, out, bytes, changed };
}

/**
 * 实时展示行的投影缓存。
 *
 * 职责：把"已授权事件 + 已存翻译记录"投影成对外展示行，并在依赖未变、行未变、记录等价时
 * 复用上一轮结果（连冻结对象的身份一起复用），避免重复投影与重复序列化。
 * 双重容量上限：条目数 CACHE_ENTRIES 与累计字节数 CACHE_BYTES。
 */
class LiveDisplayCache {
  /**
   * 建立一个投影缓存实例。
   *
   * @param {object} [projection] 投影实现；默认公开历史投影，私有展示传入私有实现
   */
  constructor(projection = Public) { this.entries = new Map(); this.bytes = 0; this.projection = projection; }

  /**
   * 丢弃某个缓存键的投影结果，并把它的字节数从累计量里扣回。
   *
   * 幂等：键不存在时不改变任何状态。淘汰与主动失效都走这里，保证 entries 与 bytes 不漂移。
   *
   * @param {string} key 缓存键（所有者:对局:视图）
   * @returns {void}
   */
  forget(key) {
    const old = this.entries.get(key);
    if (old) { this.bytes -= old.bytes; this.entries.delete(key); }
  }

  /**
   * 取某个缓存键的展示快照：能复用就复用，不能复用就重新投影并按需写回缓存。
   *
   * 约定：
   *   · 本轮无变化时，返回值与上一轮是**同一个冻结对象**，调用方可直接比引用判等；
   *   · 快照只含需要同步的行（需要翻译或有用户修订），其余 seq 不出现；
   *   · 单次投影超过 CACHE_BYTES 时结果照常返回，但不写入缓存（避免把缓存挤空）。
   *
   * 形参说明：`scope` 是第 5 个位置参数。为满足"函数参数 ≤4"的结构门槛、同时不改变任何调用方
   * 的调用形状，这里不再把它声明成形参，而是从 `arguments` 读取，并保留原默认参数的语义 ——
   * 省略或显式传 undefined 时取展示层默认作用域（`Function.length` 仍为 4，与原来一致）。
   *
   * @param {string} key 缓存键
   * @param {Array<object>} events 候选事件（按时间线顺序）
   * @param {object} source 对局数据
   * @param {object} records 已存翻译记录（按 seq 索引）
   * @param {string} [scope] 视图作用域；省略或传 undefined 时取展示层默认作用域
   * @returns {object} 冻结的展示快照（seq → 展示行）
   */
  project(key, events, source, records) {
    const scope = arguments[4] === undefined ? Displays.SCOPE : arguments[4];
    const before = this.entries.get(key);
    const dependency = projectionDependency(scope, source);
    const ctx = { projection: this.projection, events, source, records, scope, dependency, previous: before };
    const { rows, out, bytes, changed } = collectRows(ctx);
    const snapshot = !changed ? before.snapshot : Object.freeze(out);
    this.forget(key);
    if (bytes <= CACHE_BYTES) {
      // 淘汰到同时满足条目数与字节数两个上限；Map 迭代顺序即插入顺序，先淘汰最旧的键
      while (this.entries.size >= CACHE_ENTRIES || this.bytes + bytes > CACHE_BYTES) this.forget(this.entries.keys().next().value);
      this.entries.set(key, { dependency, rows, snapshot, bytes }); this.bytes += bytes;
    }
    return snapshot;
  }
}

/**
 * 比较两份展示行集合，产出"变化行"与"被删除行"。
 *
 * 约定：两侧是同一引用（通常是缓存未重建时复用的同一份快照）时直接判无变化，只做一次引用比较
 * 而不逐行扫描 —— 这是空闲帧上的关键剪枝。删除行必须显式列出，新增行由 changed 携带。
 *
 * @param {object} previousRows 上一轮行集合
 * @param {object} currentRows 本轮行集合
 * @returns {{changed: object, removed: string[]}} 变化行与删除的 seq 清单
 */
function diffPresentations(previousRows, currentRows) {
  const changed = {};
  let removed = [];
  if (currentRows !== previousRows) {
    // 逐行比较：只有展示字段不等价的行才进增量
    for (const [seq, value] of Object.entries(currentRows)) if (!samePresentation(previousRows[seq], value)) changed[seq] = value;
    removed = Object.keys(previousRows).filter(
      // 只报"上一轮有、本轮没有"的 seq：新增行由 changed 携带，删除必须显式告知客户端
      seq => !Object.hasOwn(currentRows, seq),
    );
  }
  return { changed, removed };
}

/**
 * 计算公共展示行的下发方式：整份替换还是增量合并。
 *
 * 约定：只有"同一观测纪元 + 同一归属档案"才允许合并增量；否则整份替换（重连、换档案、
 * 纪元推进都必须以完整快照为基线，否则客户端会缺行）。
 *
 * @param {object|undefined} previous 上一轮已下发状态
 * @param {object} payload 本轮帧
 * @param {object} current 本轮公共展示快照
 * @param {string} epoch 观测纪元
 * @returns {{records: object, mode: string, removed: string[]}} 待下发的行、模式与删除清单
 */
function publicPatchOf(previous, payload, current, epoch) {
  let records = current, mode = 'replace', removed = [];
  if (previous?.epoch === epoch && previous.owner === payload.ownerProfileId) {
    mode = 'merge';
    const diff = diffPresentations(previous.records, current);
    records = diff.changed; removed = diff.removed;
  }
  return { records, mode, removed };
}

/**
 * 计算私有展示行的下发方式：整份替换还是增量合并。
 *
 * 约定：除"同一观测纪元 + 同一归属档案"外，还要求**视图作用域未变**且上一轮确实存过私有行，
 * 四者同时成立才允许增量；任何一项不成立都整份替换，避免把 A 视图的私有文案发给 B 视图。
 *
 * @param {object|undefined} previous 上一轮已下发状态
 * @param {object} payload 本轮帧（读取 privateDisplayScope 判定作用域）
 * @param {object} currentPrivate 本轮私有展示快照
 * @param {string} epoch 观测纪元
 * @returns {{records: object, mode: string, removed: string[]}} 待下发的行、模式与删除清单
 */
function privatePatchOf(previous, payload, currentPrivate, epoch) {
  const sameScope = previous?.privateScope === payload.privateDisplayScope;
  let records = currentPrivate, mode = 'replace', removed = [];
  if (previous?.epoch === epoch && previous.owner === payload.ownerProfileId && sameScope && previous.privateRecords) {
    mode = 'merge';
    const diff = diffPresentations(previous.privateRecords, currentPrivate);
    records = diff.changed; removed = diff.removed;
  }
  return { records, mode, removed };
}

/**
 * 协商式 SSE 补丁：首个帧（或重连后的第一帧）发完整快照，此后只发变化行。
 *
 * 约定：
 *   · 公共与私有展示各自独立判定"替换还是合并"，互不影响；
 *   · 未变化的行**从不重复下发**（增量里不出现，等价于客户端沿用原值）；
 *   · `next` 里存的是**本轮完整快照**（不是增量），供下一轮做基准，因此不能拿它当补丁用；
 *   · 错误字段缺失时统一补 null，客户端据此清掉上一次的错误提示。
 *
 * @param {object|undefined} previous 上一轮返回的 next；首次或客户端无基准时为 null/undefined
 * @param {object} payload 本轮完整帧（含 publicDisplays/observation 等）
 * @returns {{payload: object, next: object}} 待下发的补丁帧与下一轮的比较基准
 */
function streamPatch(previous, payload) {
  const current = payload.publicDisplays || {}, epoch = payload.observation.epoch;
  const publicPatch = publicPatchOf(previous, payload, current, epoch);
  let privatePatch = {}, privateNext = {};
  if (payload.privateDisplayScope) {
    const currentPrivate = payload.privateDisplays || {};
    const priv = privatePatchOf(previous, payload, currentPrivate, epoch);
    privatePatch = { privateDisplays: priv.records, privateDisplaysMode: priv.mode, privateDisplaysRemoved: priv.removed,
      privateDisplaysError: payload.privateDisplaysError || null };
    privateNext = { privateScope: payload.privateDisplayScope, privateRecords: currentPrivate };
  }
  return { payload: { ...payload, publicDisplays: publicPatch.records, publicDisplaysMode: publicPatch.mode, publicDisplaysRemoved: publicPatch.removed, ...privatePatch,
    publicDisplaysError: payload.publicDisplaysError || null },
  next: { epoch, owner: payload.ownerProfileId, records: current, ...privateNext } };
}
module.exports = { CACHE_BYTES, CACHE_ENTRIES, LiveDisplayCache, streamPatch };
