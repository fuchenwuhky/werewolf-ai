'use strict';
// Authorized private DISPLAY copies, never engine facts, memory, or public-history records.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const D = require('./history-displays');
const Locale = require('../../../web/shared/game-locale');
const VERSION = 'private-display-v1', MAX_RECORDS = 10000;
// 观众作用域字面量：'god' 是整局上帝视角，'player:N' 只对第 N 号座位可见；其余一律非法
const validScope = scope => scope === 'god' || typeof scope === 'string' && /^player:([1-9][0-9]{0,2})$/.test(scope) && +scope.slice(7) <= 128;
// 观众标识 → 作用域：只接受 'god' 与 1..128 的整数座位，其余返回 null，由调用方拒绝而不是替它猜默认值
const scopeOf = viewer => viewer === 'god' ? 'god' : Number.isInteger(viewer) && viewer > 0 && viewer <= 128 ? `player:${viewer}` : null;
// 合法座位号：1..128 的整数；观众作用域与事件 actor 共用同一取值范围，越界一律不算合法
const validSeat = n => Number.isInteger(n) && n > 0 && n <= 128;
// 内容指纹：同一段原文（或同一组来源事实）必须得到同一个 sha256，用于判定已存译文是否仍然对应当前来源
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * 判断一条事件是否带有"可用于私密展示的可见性声明"。
 *
 * 行为与约定：只认 'god' 与逐座位的座位数组 —— 数组须非空、不超过 128 项、无重复座位、每项都是合法座位。
 * 'all'、空数组、重复座位、越界座位一律判为不可私密展示：这里宁可不展示也不放行，判定是 fail-closed 的。
 *
 * @param {object} e 源事件
 * @returns {boolean} 该事件的可见性声明是否可用于私密展示
 */
function privateVisibility(e) {
  return e?.visibleTo === 'god' || Array.isArray(e?.visibleTo) && e.visibleTo.length > 0 && e.visibleTo.length <= 128
    && new Set(e.visibleTo).size === e.visibleTo.length && e.visibleTo.every(validSeat);
}

/**
 * 取一条事件的私密展示原文；没有可展示原文时返回 null。
 *
 * 行为与约定：先过可见性门，再按事件类型分流取文。任何一条分支不成立都返回 null（fail-closed）：
 * 既不抛错，也绝不回退到未授权字段（如 data.secret、token），因此"取不到原文"与"不该给原文"对外同形。
 *
 * @param {object} e 源事件
 * @returns {string|null} 该事件对该可见性声明下的可展示原文
 */
function sourceText(e) {
  if (!privateVisibility(e)) return null;
  const d = e.data || {};
  if (e.type === 'ai_reasoning') return reasoningText(e, d);
  if (['wolf_propose', 'speech'].includes(e.type)) return wolfText(e, d);
  return systemText(e, d);
}

/**
 * 取上帝专属推理原文。
 *
 * 行为与约定：只有整局可见（visibleTo 恰为 'god'）且 data.text 是字符串时才给原文；
 * 逐座位可见的推理原文不算"上帝专属"，因此不给。
 *
 * @param {object} e 源事件
 * @param {object} d 事件的 data（调用方已归一为对象）
 * @returns {string|null} 上帝可见的推理原文
 */
function reasoningText(e, d) {
  return e.visibleTo === 'god' && typeof d.text === 'string' ? d.text : null;
}

/**
 * 取狼队私密原文（狼队提案与狼队发言共用一条取文规则）。
 *
 * 行为与约定：必须逐座位可见；speech 只认 data.context 为 'wolf' 的狼队发言，
 * 白天公开发言即使带 data.text 也不得当作私密原文外泄。
 *
 * @param {object} e 源事件
 * @param {object} d 事件的 data（调用方已归一为对象）
 * @returns {string|null} 狼队私密原文
 */
function wolfText(e, d) {
  if (!Array.isArray(e.visibleTo) || e.type === 'speech' && d.context !== 'wolf') return null;
  return typeof d.text === 'string' ? d.text : null;
}

/**
 * 判断一条系统私密事件是否仍需要人工翻译。
 *
 * 行为与约定：类型必须是 system，且 Locale 尚未给出确定性英文、也不是旧版可识别文案。
 * 结构化查验、药水与阵营通知已有确定性英文，重复送翻译只会让同一句话出现两种英文，故排除。
 *
 * @param {object} e 源事件
 * @param {object} d 事件的 data（调用方已归一为对象）
 * @returns {boolean} 是否属于需要人工翻译的系统私密事件
 */
function translatableSystem(e, d) {
  return e.type === 'system' && !Object.hasOwn(Locale.SYSTEM_EN, d.code) && !Locale.legacySystem(e.text || '');
}

/**
 * 取系统私密事件原文：优先取事件自身的 text，其次取 data.text。
 *
 * 行为与约定：不属于"需要人工翻译的系统私密事件"时返回 null，其余事件类型同样返回 null，
 * 因此本函数对非系统事件是安全的兜底分支。
 *
 * @param {object} e 源事件
 * @param {object} d 事件的 data（调用方已归一为对象）
 * @returns {string|null} 系统私密原文
 */
function systemText(e, d) {
  if (!translatableSystem(e, d)) return null;
  return typeof e.text === 'string' ? e.text : typeof d.text === 'string' ? d.text : null;
}

/**
 * 判断一条事件对某个观察者作用域是否构成"可展示的私密事件"。
 *
 * 行为与约定：作用域合法、序号是非零安全整数、原文去空白后非空，三者缺一不可；
 * god 可见全部私密事件，player:N 仅当 visibleTo 含该座位时可见。
 * 任一条不成立即返回 false —— 于是"事件是否存在"本身不会经本函数泄露给未授权观察者。
 *
 * @param {object} e 源事件
 * @param {string} scope 观察者作用域（'god' 或 'player:N'）
 * @returns {boolean} 是否可向该作用域展示
 */
function isPrivateDisplayEvent(e, scope) {
  if (!validScope(scope) || !D.seqOk(e?.seq) || !sourceText(e)?.trim()) return false;
  return scope === 'god' || Array.isArray(e.visibleTo) && e.visibleTo.includes(+scope.slice(7));
}

/**
 * 把一条源事件投影成某个观察者作用域可见的展示行；未授权时返回 null。
 *
 * 行为与约定：授权判定失败即返回 null（fail-closed，不抛错、也不透露事件存在性）；
 * 投影行只含展示必需字段（seq/day/phase/type/actor/text），绝不携带 data、visibleTo、token 等源字段。
 * withPresentation 为真时附上展示层信息：sourceHash 只认原文，sourceEventHash 还绑定观众作用域、
 * 时间线、可见性与目标座位，用于判定已存译文是否过期。
 *
 * @param {object} e 源事件
 * @param {object} source 保留参数（当前投影只读事件本身，不读外部来源）
 * @param {boolean} withPresentation 是否附加展示层信息（英文判定、标签、内容指纹）
 * @param {string} scope 观察者作用域
 * @returns {object|null} 展示行；未授权时为 null
 */
function projectPrivateDisplayRow(e, source = {}, withPresentation = false, scope) {
  if (!isPrivateDisplayEvent(e, scope)) return null;
  const text = sourceText(e);
  const row = { seq: e.seq, day: displayDay(e), phase: typeof e.phase === 'string' ? e.phase : '', type: e.type, actor: displaySeat(e.actor), text };
  if (withPresentation) row.presentation = presentationOf(row, e, text, scope);
  return row;
}

/**
 * 取投影行使用的天数：缺失、负数或非整数一律记为第 0 天。
 *
 * 行为与约定：只做展示层容错，不回写源事件，因此源数据异常不会改变存档内容。
 *
 * @param {object} e 源事件
 * @returns {number} 展示用天数
 */
function displayDay(e) {
  return Number.isInteger(e.day) && e.day >= 0 ? e.day : 0;
}

/**
 * 取投影行使用的座位号：非法或越界（非整数、≤0、>128）一律记为 null，表示"无归属座位"。
 *
 * @param {number} actor 事件里的 actor 字段
 * @returns {number|null} 展示用座位号
 */
function displaySeat(actor) {
  return validSeat(actor) ? actor : null;
}

/**
 * 组装展示层信息：只含译文状态与两个内容指纹，供前端判断是否需要翻译、已存译文是否过期。
 *
 * 行为与约定：原文含汉字时不视为已有英文（englishText 记空串并要求翻译）；
 * needsTranslation 与 englishText 必须一致，避免出现"有英文却仍要求翻译"的自相矛盾状态。
 *
 * @param {object} row 已归一化的投影行（指纹只认归一化后的时间线与座位，不认原始脏值）
 * @param {object} e 源事件（提供可见性、上下文与目标座位）
 * @param {string} text 已确认可展示的原文
 * @param {string} scope 观察者作用域
 * @returns {object} 展示层信息
 */
function presentationOf(row, e, text, scope) {
  const english = /\p{Script=Han}/u.test(text) ? '' : text;
  return { viewerScope: scope, englishText: english, englishLabel: labelOf(e.type),
    kind: e.type === 'ai_reasoning' ? 'reasoning' : 'private', needsTranslation: !english,
    sourceHash: hash(text), sourceEventHash: hash(JSON.stringify(sourceEventKey(row, e, scope, text))) };
}

/**
 * 取私密事件的展示标签：狼队提案与狼队发言同属"狼队私密"，上帝推理单独标注，其余归为通用私密事件。
 *
 * @param {string} type 事件类型
 * @returns {string} 展示标签
 */
function labelOf(type) {
  if (['wolf_propose', 'speech'].includes(type)) return 'Private wolf chat';
  return type === 'ai_reasoning' ? 'God-only reasoning' : 'Private event';
}

/**
 * 构造 sourceEventHash 的输入：把"来源事实"按固定顺序排成数组。
 *
 * 行为与约定：时间线与座位取**投影行**里已归一化的值（原始脏值不参与指纹），
 * 可见座位先升序规范化，同一集合只是书写顺序不同就不算新的来源事实；
 * 上下文与目标座位取自源事件的 data，二者变化会改变指纹。数组元素顺序即指纹语义，不得随意调整。
 *
 * @param {object} row 已归一化的投影行
 * @param {object} e 源事件
 * @param {string} scope 观察者作用域
 * @param {string} text 已确认可展示的原文
 * @returns {Array} 来源事实数组
 */
function sourceEventKey(row, e, scope, text) {
  // 可见座位升序规范化：同一集合换个书写顺序不构成新的来源事实
  const visible = Array.isArray(e.visibleTo) ? [...e.visibleTo].sort((a, b) => a - b) : e.visibleTo;
  return [row.seq, row.day, row.phase, row.type, row.actor, visible, scope,
    e.data?.context || null, Number.isInteger(e.data?.target) ? e.data.target : null, text];
}

/**
 * 归一化整份私密展示记录：逐作用域校验并做白名单清洗。
 *
 * 行为与约定：入参必须是普通对象（非空、非数组、键数 ≤129），每个键必须是合法作用域，
 * 值交给 D.normalizeMap 清洗 —— 未登记字段（如 token）一律丢弃，不落盘、不回传；
 * 记录总数按**文件**计而不是按观众计，超过 MAX_RECORDS 抛 413；
 * 任一作用域非法即整体抛 400，调用方不应期待"部分成功"。
 *
 * @param {object} raw 磁盘或导入包里的原始 records
 * @returns {object} 作用域 → 记录表
 */
function normalizeScopes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 129) throw D.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  const out = {}; let count = 0;
  for (const [scope, records] of Object.entries(raw)) {
    if (!validScope(scope)) throw D.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
    out[scope] = D.normalizeMap(records, scope); count += Object.keys(out[scope]).length;
    if (count > MAX_RECORDS) throw D.fail(413, 'HISTORY_DISPLAY_LIMIT');
  }
  return out;
}

/**
 * 把源事件按 seq 归组，供"同一 seq 是否唯一"的判定使用。
 *
 * 行为与约定：seq 缺失的事件同样按 undefined 归组 —— 归组只做统计，不做合法性判断，
 * 判定留给调用方，避免这里静默丢掉可疑事件。
 *
 * @param {Array} events 源事件清单
 * @returns {Map<number|undefined, Array>} seq → 事件清单
 */
function groupEventsBySeq(events) {
  const bySeq = new Map();
  for (const e of events || []) {
    const list = bySeq.get(e?.seq) || []; list.push(e); bySeq.set(e?.seq, list);
  }
  return bySeq;
}

/**
 * 判断某个观察者作用域是否有权持有私密展示记录。
 *
 * 行为与约定：作用域字面量必须合法；'god' 无需对应玩家，其余座位号必须是本局真实存在的玩家座位，
 * 否则导入包可以伪造一个"幽灵座位"把私密记录挂到不存在的人名下。
 *
 * @param {string} scope 观察者作用域
 * @param {Array} players 本局玩家清单
 * @returns {boolean} 该作用域是否被授权
 */
function scopeAuthorized(scope, players) {
  if (!validScope(scope)) return false;
  if (scope === 'god') return true;
  // 座位号必须能在本局玩家清单里找到对应玩家，否则视为伪造作用域
  return (players || []).some(p => p?.seat === +scope.slice(7));
}

/**
 * 校验私密展示记录与源事件是否一一对应（导入、导出、恢复时使用）。
 *
 * 行为与约定：每个作用域必须被授权；每条记录的 seq 在源事件里必须**恰好**出现一次，
 * 且那条事件对该作用域确实可见 —— 重复 seq 即使只有一条对本观众可见也算歧义，一律拒绝，
 * 防止"看不见的重复事件"被用来探测私密记录是否存在。失败按调用方给的 code 抛错，绝不静默跳过。
 *
 * @param {object} scopes 作用域 → 记录表
 * @param {Array} events 源事件清单
 * @param {Array} players 本局玩家清单
 * @param {number} code 失败时使用的错误码（默认 400）
 * @returns {void} 校验通过即正常返回
 */
function validateSourceMap(scopes, events, players, code = 400) {
  const bySeq = groupEventsBySeq(events);
  for (const [scope, records] of Object.entries(scopes)) {
    if (!scopeAuthorized(scope, players)) throw D.fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
    // Duplicate seqs are ambiguous even if only one of them is visible to this viewer.
    for (const seq of Object.keys(records)) {
      const matches = bySeq.get(+seq) || [];
      if (matches.length !== 1 || !isPrivateDisplayEvent(matches[0], scope)) throw D.fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
    }
  }
}

/**
 * 私密展示记录的持久化存储：按 profile/game 分文件，同一文件的写入串行执行。
 *
 * 与父类 HistoryDisplayStore 的区别只有落盘目录与记录形状，因此并发、缓存与原子写语义全部继承父类。
 */
class PrivateDisplayStore extends D.HistoryDisplayStore {
  /**
   * 私密展示文件的落盘路径。
   *
   * 行为与约定：先调用父类 file() 校验 profileId/gameId 的格式（非法即抛 400），再定位到
   * private-displays 子目录 —— 路径校验必须发生在任何 IO 之前，避免用未校验的 ID 拼出目录穿越路径。
   *
   * @param {string} pid 档案 ID
   * @param {string} gid 对局 ID
   * @returns {string} 私密展示文件路径
   */
  file(pid, gid) { super.file(pid, gid); return path.join(this.root, pid, 'private-displays', `${gid}.json`); }
  /**
   * 读取某个档案/对局的全部私密展示记录（权威读，不走缓存）。
   *
   * 行为与约定：文件不存在视为"尚无记录"返回空对象；文件过大、JSON 损坏、或
   * schemaVersion/profileId/gameId 与请求不符，一律抛 500 而不是返回可疑内容 ——
   * 私密数据宁可报错也不猜；读出的内容仍要经 normalizeScopes 做白名单清洗。
   *
   * @param {string} pid 档案 ID
   * @param {string} gid 对局 ID
   * @returns {object} 作用域 → 记录表
   */
  get(pid, gid) {
    const file = this.file(pid, gid); this._forgetRead(file);
    try {
      if (fs.statSync(file).size > D.MAX_BYTES) throw Error('Too large');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong scope');
      return normalizeScopes(doc.records);
    } catch (e) { if (e.code === 'ENOENT') return {}; throw D.fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
  }
  /**
   * 读取一份**冻结**的私密展示视图（父类的有界缓存，命中时不读盘）。
   *
   * 行为与约定：返回的作用域表与其中每条记录都被冻结，调用方无法就地改写缓存中的对象；
   * 冻结只作用于缓存里的副本，不影响磁盘内容，因此外部拿到的是只读快照。
   *
   * @param {string} pid 档案 ID
   * @param {string} gid 对局 ID
   * @returns {object} 已冻结的作用域 → 记录表
   */
  peek(pid, gid) {
    const scopes = super.peek(pid, gid);
    for (const records of Object.values(scopes)) for (const r of Object.values(records)) Object.freeze(r);
    return scopes;
  }
  /**
   * 为某个观察者作用域写入（或覆盖）一条人工译文。
   *
   * 行为与约定：作用域必须与请求声明的 viewerScope 一致，否则 400 —— 不允许把译文挂到别的观众名下；
   * 同一文件的写入按入队顺序串行，前一个任务失败不阻塞后一个，失败的任务不落盘；
   * 提交前会重新取一次来源行，若作用域或来源指纹已变则 409 放弃写入，因此并发写只有一个版本赢家；
   * 容量按文件计，超限抛 413，但覆盖已存在的 seq 不受容量限制。写入成功后返回该观众的快照。
   *
   * @param {object} args 写入参数
   * @param {string} args.profileId 档案 ID
   * @param {string} args.gameId 对局 ID
   * @param {string} args.scope 观察者作用域
   * @param {Function} args.resolveRow 取当前来源行的回调（提交前会再取一次）
   * @param {object} args.request 请求体（含 expectedRevision 与待写入 text）
   * @returns {Promise<object>} 写入后的快照
   */
  async put({ profileId, gameId, scope, resolveRow, request }) {
    if (!validScope(scope) || request.viewerScope !== scope) throw D.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    const file = this.file(profileId, gameId), prev = this._queues.get(file) || Promise.resolve();
    // 串行队列：前一个任务无论成功或失败都放行下一个，失败不阻塞后续写入
    const job = prev.catch(() => {}).then(async () => {
      const row = resolveRow(), scopes = this.get(profileId, gameId), records = scopes[scope] || {};
      const current = D.checkSnapshot(row, records, request, scope);
      // 容量按文件统计：所有观众共用一份配额，覆盖已有 seq 不占新额度
      const count = Object.values(scopes).reduce((n, map) => n + Object.keys(map).length, 0);
      if (!records[row.seq] && count >= MAX_RECORDS) throw D.fail(413, 'HISTORY_DISPLAY_LIMIT');
      records[row.seq] = { seq: row.seq, targetLocale: D.TARGET, viewerScope: scope,
        sourceHash: current.sourceHash, sourceEventHash: current.sourceEventHash, text: D.validText(request.text),
        revision: (current.translation?.revision || 0) + 1, editedByUser: true, translatorVersion: VERSION, updatedAt: new Date().toISOString() };
      scopes[scope] = records;
      // 提交前复核：来源行必须仍属于本作用域且来源指纹未变，否则放弃这次写入（409），旧版本保持有效
      await this._write(file, profileId, gameId, scopes, () => {
        const latest = resolveRow();
        if (latest.presentation.viewerScope !== scope || latest.presentation.sourceHash !== current.sourceHash
          || latest.presentation.sourceEventHash !== current.sourceEventHash) throw D.fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
      });
      return D.snapshot(row, records, scope);
    });
    this._queues.set(file, job);
    try { return await job; } finally { if (this._queues.get(file) === job) this._queues.delete(file); }
  }
  /**
   * 导入一份已校验的私密展示记录（档案导入事务用）。
   *
   * 行为与约定：目标文件已存在即抛 409，导入绝不覆盖既有私密数据；
   * 只有事务新建的、唯一的 profile/game ID 才会走到这里；写入前统一经 normalizeScopes 清洗。
   *
   * @param {string} pid 档案 ID
   * @param {string} gid 对局 ID
   * @param {object} scopes 作用域 → 记录表
   * @returns {Promise<void>} 写入完成即 resolve
   */
  async importRecords(pid, gid, scopes) {
    const file = this.file(pid, gid);
    if (fs.existsSync(file)) throw D.fail(409, 'HISTORY_DISPLAY_CHANGED');
    await this._write(file, pid, gid, normalizeScopes(scopes));
  }
}
module.exports = { VERSION, MAX_RECORDS, validScope, scopeOf, sourceText, isPrivateDisplayEvent,
  projectPrivateDisplayRow, privateVisibility, normalizeScopes, validateSourceMap, PrivateDisplayStore };
