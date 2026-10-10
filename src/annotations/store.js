/**
 * store.js — 私人标注存储（整改方案 NOTE-02，DATA-01 同款可靠性语义）
 *
 * 每档案每局一份：profiles/<pid>/annotations/<gameId>.json
 * 结构（方案 §4.2）：
 *   { schemaVersion:2, profileId, gameId, revision, seats:{ "<seat>": {
 *       leaning, candidateRoleIds[], claimedRoleId, confidence, note, evidenceSeq, day, phase, updatedAt } } }
 *
 * 安全边界：标注永不进入 Game.players、引擎事件、AI prompt、公开 SSE；
 * 写入前经 normalizeSeatAnnotation 白名单清洗（web/shared 同一份语义的 Node 侧实现）。
 *
 * 写路径的并发约定（C01 结构返工只重排函数边界，语义未动）：
 *   · 每文件一条串行队列（this._queues），读-校验-合并-写盘全部在队列内完成；
 *   · 队列前序任务失败**不阻断**后续任务（前序异常在入队处被吞掉，只借它的结束时机）；
 *   · 写盘一律"临时文件 + rename"，且无论成败都尝试清理临时文件。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { tmpPathFor } = require('../platform/persistence/tmp-files');
const NoteTranslation = require('./note-translations');

const SCHEMA_VERSION = 2;
const LEANINGS = ['neutral', 'lean_good', 'lean_wolf', 'third_party', 'wolf', 'good']; // 'wolf'/'good'：方案 §4.2 示例直接使用，接受为合法值
const CONFIDENCE = ['low', 'medium', 'high'];
const MAX_CANDIDATES = 3;
const MAX_NOTE = 200;

/**
 * 单座位标注的**默认值**（唯一来源）：normalizeSeatAnnotation 与「是否已清空」判据
 * （isMeaningfulSeatAnnotation）共用同一组常量 —— 判据分叉过一次就会变成"计数与清洗语义不一致"
 * 这类极难排查的缺陷（FIX-07 的计数虚高正是这么来的）。
 */
const DEFAULT_LEANING = 'neutral';
const DEFAULT_CONFIDENCE = 'low';

class AnnotationConflict extends Error {
  /**
   * 构造"乐观并发冲突"错误。
   *
   * 约定：`code = 409` 是该错误对外的**唯一**机器可读信号，路由层据此回 HTTP 409；
   * 提示语面向最终用户（中文），调用方不得拿它做程序判定（改文案就会破）。
   *
   * @param {string} msg 面向用户的中文提示语（例如"请刷新后合并"）
   */
  constructor(msg) { super(msg); this.code = 409; }
}

/**
 * 造一份"空标注文档"，同时充当**读路径失败时的统一返回值**与"从未写过"的初始形态。
 *
 * 约定：`revision` 恒为 0 —— 客户端拿它做 expectedRevision 比较时，空文档等价于
 * "这份笔记还没有任何版本"，因此带 expectedRevision:0 的首次写入能通过校验；
 * `seats` 恒为可写的空对象（调用方可以直接增删座位，不需要判空）。
 * 本函数是纯函数，不读盘、不抛错。
 *
 * @param {string} profileId 档案 id（原样放入，供读取方做身份校验）
 * @param {string} gameId 对局 id（原样放入，供读取方做身份校验）
 * @returns {{schemaVersion: number, profileId: string, gameId: string, revision: number, seats: Object}} 空文档
 */
function emptyDoc(profileId, gameId) {
  return { schemaVersion: SCHEMA_VERSION, profileId, gameId, revision: 0, seats: {} };
}

/**
 * 角色 id 白名单谓词：只认 1–32 位小写字母或下划线。
 *
 * 为什么单独抽出来：候选角色列表与"自称角色"必须共用同一条白名单，分叉一次就会出现
 * "能存进去却读不出来"的不一致。非字符串、超长、含大写、含路径符号（`.`、`/`、`..`）
 * 一律判否；判否只意味着**丢弃该项**，绝不抛错（脏数据静默收敛是既定宽容语义）。
 *
 * @param {unknown} value 待判定的候选值
 * @returns {boolean} true 表示该值可以安全落库
 */
function isRoleIdString(value) {
  return typeof value === 'string' && /^[a-z_]{1,32}$/.test(value);
}

/**
 * 清洗"自称角色"字段：合法 id 原样保留，其余（null/undefined/数字/对象/大写/超长）收敛为 null。
 *
 * 约定：null 表示"用户没有自称角色"，与空字符串区分开；不做 trim、不做大小写转换 ——
 * 脏值静默丢弃而不是抛错，保证整份 PUT 不会因为一个坏字段被整体拒绝。
 *
 * @param {unknown} value 客户端提交的 claimedRoleId
 * @returns {string|null} 合法角色 id，或 null
 */
function normalizeRoleIdOrNull(value) {
  return isRoleIdString(value) ? value : null;
}

/**
 * 清洗"正整数"字段（证据序号 evidenceSeq 与天数 day 共用同一条判据）。
 *
 * 约定：只接受 Number.isInteger 且 > 0 的值；0、负数、小数、字符串 '3'、NaN 一律收敛为 null
 * （null = 该字段未填写）。**不做**字符串转数字的容错：前端提交字符串会被判为无效，
 * 而不是被"猜"成一个数。
 *
 * @param {unknown} value 客户端提交的数值字段
 * @returns {number|null} 正整数，或 null
 */
function normalizePositiveIntOrNull(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 清洗"阶段"字段：只认 1–16 位小写字母或下划线（如 day、night、vote）。
 *
 * 约定：不合法（非字符串、含大写、超长）收敛为 null 表示"未标注阶段"，不抛错。
 * 上限比角色 id 短，因为阶段是引擎内部枚举而非用户自由输入。
 *
 * @param {unknown} value 客户端提交的 phase
 * @returns {string|null} 合法阶段名，或 null
 */
function normalizePhaseOrNull(value) {
  return typeof value === 'string' && /^[a-z_]{1,16}$/.test(value) ? value : null;
}

/**
 * 单座位标注清洗：白名单 + 截断 + 类型收敛；未知字段直接丢弃。
 *
 * 行为与约定（web/shared/annotations-model.js 是同一份语义的浏览器侧实现，两边必须同步改）：
 *   · 入参不是对象（null/undefined/字符串/数组/数字）⇒ 返回 null，调用方据此**跳过该座位**
 *     （PUT 里表现为"这一项不改动"），而不是写入一份默认值；
 *   · 输出**只含固定字段**且顺序固定：leaning、candidateRoleIds、claimedRoleId、confidence、
 *     note、evidenceSeq、day、phase、updatedAt。任何未知字段被丢弃（白名单，防脏字段落库）；
 *   · 各字段**独立**收敛，一个字段非法不影响其它字段：非法枚举回默认值、非法 id/阶段回 null、
 *     非字符串笔记回空串；
 *   · candidateRoleIds 先按首次出现顺序去重、**再**截断到 MAX_CANDIDATES 个，防止前端刷满；
 *   · note 按 MAX_NOTE 字符、updatedAt 按 30 字符截断 —— 都是**截断不报错**；
 *   · 纯函数：不读盘、不抛错、不修改入参（返回全新对象）。
 *
 * @param {unknown} raw 客户端提交的单座位标注（形状不可信）
 * @returns {Object|null} 清洗后的座位标注；入参不是对象时返回 null
 */
function normalizeSeatAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  out.leaning = LEANINGS.includes(raw.leaning) ? raw.leaning : DEFAULT_LEANING;
  // 候选角色：非数组直接当空列表；数组逐项过白名单谓词，去重后截断（截断发生在去重之后）
  out.candidateRoleIds = Array.isArray(raw.candidateRoleIds)
    ? [...new Set(raw.candidateRoleIds.filter(isRoleIdString))].slice(0, MAX_CANDIDATES)
    : [];
  out.claimedRoleId = normalizeRoleIdOrNull(raw.claimedRoleId);
  out.confidence = CONFIDENCE.includes(raw.confidence) ? raw.confidence : DEFAULT_CONFIDENCE;
  out.note = typeof raw.note === 'string' ? raw.note.slice(0, MAX_NOTE) : '';
  out.evidenceSeq = normalizePositiveIntOrNull(raw.evidenceSeq);
  out.day = normalizePositiveIntOrNull(raw.day);
  out.phase = normalizePhaseOrNull(raw.phase);
  out.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 30) : null;
  return out;
}

/**
 * 「判断倾向与置信度是否被改过」——已清空判据的第一组。
 *
 * 约定：与 DEFAULT_LEANING/DEFAULT_CONFIDENCE 逐字比较，任一不等即算用户表达过态度。
 * 纯函数，不抛错。
 *
 * @param {Object} seat 已确认是非 null 对象的座位标注
 * @returns {boolean} true 表示倾向或置信度偏离默认值
 */
function hasNonDefaultLeaningOrConfidence(seat) {
  if (seat.leaning !== DEFAULT_LEANING) return true;
  if (seat.confidence !== DEFAULT_CONFIDENCE) return true;
  return false;
}

/**
 * 「是否提过角色」——已清空判据的第二组（候选列表非空，或写了自称角色）。
 *
 * 约定：候选必须是**数组且长度 > 0**才算（空数组等于没填）；自称角色只要求真值，
 * 因为清洗后的合法值必然是非空字符串。纯函数，不抛错。
 *
 * @param {Object} seat 已确认是非 null 对象的座位标注
 * @returns {boolean} true 表示存在候选或自称角色
 */
function hasCandidateOrClaimedRole(seat) {
  if (Array.isArray(seat.candidateRoleIds) && seat.candidateRoleIds.length > 0) return true;
  if (seat.claimedRoleId) return true;
  return false;
}

/**
 * 「是否写过笔记或标过证据序号」——已清空判据的第三组。
 *
 * 约定：空字符串不算写过（与"清除标注写空笔记"对齐）；evidenceSeq 只要求是整数，
 * 不要求 > 0 —— 这里判的是"字段存在痕迹"，取值合法性由清洗阶段负责。纯函数，不抛错。
 *
 * @param {Object} seat 已确认是非 null 对象的座位标注
 * @returns {boolean} true 表示有笔记正文或证据序号
 */
function hasNoteOrEvidenceSeq(seat) {
  if (typeof seat.note === 'string' && seat.note.length > 0) return true;
  if (Number.isInteger(seat.evidenceSeq)) return true;
  return false;
}

/**
 * 「是否标过天数或阶段」——已清空判据的最后一组，同时也是整条判据的兜底返回值。
 *
 * 约定：days 只要求是整数（同 evidenceSeq 的口径）；phase 必须是非空字符串。
 * 本函数直接返回布尔值，调用方**必须**把它当作最终结果返回（它是判据的最后一环）。
 *
 * @param {Object} seat 已确认是非 null 对象的座位标注
 * @returns {boolean} true 表示标过天数或阶段
 */
function hasDayOrPhase(seat) {
  if (Number.isInteger(seat.day)) return true;
  return typeof seat.phase === 'string' && seat.phase.length > 0;
}

/**
 * 单座位标注「是否有意义」——导出/导入计数用（FIX-07 的"导出计数虚高"收口）。
 *
 * 判据：只要**任一**字段与"刚清空 / 从未填写"的默认形态不同，就算有意义：
 *   leaning ≠ neutral、confidence ≠ low、候选非空、有自称、笔记非空、有证据序号、有天数、有阶段。
 * 默认值复用 DEFAULT_LEANING/DEFAULT_CONFIDENCE（与 normalizeSeatAnnotation 同一来源），不另立一套。
 *
 * ⚠ 这是**有意的启发式，不是缺陷**：用户若**故意**只记录"中立 + 低置信 + 空笔记"，
 * 该座位与"已清空"在数据上无法区分，于是不计入导出计数。取舍理由：FIX-07 的原始缺陷正是
 * 旧前端用 PUT 写全默认值来"清除标注"，导致导出计数虚高、存储只增不减；宁可漏计一个语义上
 * 等于空的座位，也不能让"清除"继续留下计数痕迹。**别把这条当 bug 来"修"。**
 *
 * 约定：非对象（含 null）一律判 false（不抛错）；判据顺序与分组后的实现顺序完全一致，
 * 各组都是纯谓词，因此**短路顺序可观察但无副作用**。
 *
 * @param {unknown} seat 单座位标注（形状不可信）
 * @returns {boolean} true 表示该座位携带用户数据
 */
function isMeaningfulSeatAnnotation(seat) {
  if (!seat || typeof seat !== 'object') return false;
  if (hasNonDefaultLeaningOrConfidence(seat)) return true;
  if (hasCandidateOrClaimedRole(seat)) return true;
  if (hasNoteOrEvidenceSeq(seat)) return true;
  return hasDayOrPhase(seat);
}

/**
 * 一份标注文档里是否存在任何"有意义"的座位（导出计数 / 导入落地判据）。
 * 独立英文展示（包括原文清除后的保留版本）也是用户数据，必须导出。
 * 没有展示译文时，全默认 / 空 seats / 非对象 视为"没有笔记" —— 它们不该出现在导出包的 notes 里，
 * 也不该在导入时凭空创建一个只含默认值的标注文件（存储只增不减）。
 *
 * 约定：只要存在**任一**展示译文条目就直接判 true（连座位都不用看）；seats 缺失或非对象
 * 一律当空对象处理，不抛错。
 *
 * @param {unknown} doc 标注文档（形状不可信，可能为 null）
 * @returns {boolean} true 表示这份文档值得导出/落地
 */
function hasMeaningfulAnnotations(doc) {
  if (doc?.noteTranslations && Object.keys(doc.noteTranslations).length) return true;
  const seats = (doc && typeof doc === 'object' && doc.seats) || {};
  if (typeof seats !== 'object') return false;
  // 逐座位判定：键名本身不算数据，因此"有一个座位有意义"就等于"这份文档有笔记"
  const seatIsMeaningful = (k) => isMeaningfulSeatAnnotation(seats[k]);
  return Object.keys(seats).some(seatIsMeaningful);
}

class AnnotationStore {
  /** @param {{profilesRoot: string}} opts profilesRoot = WW_DATA_DIR/profiles */
  constructor({ profilesRoot, logger = null } = {}) {
    if (!profilesRoot) throw new Error('AnnotationStore 需要 profilesRoot');
    this.root = profilesRoot;
    this.logger = logger;
    this._queues = new Map();
  }

  /**
   * 计算某档案某对局的标注文件绝对路径。
   *
   * 安全约定：profileId 必须是标准小写/大写 UUID，gameId 只允许 [A-Za-z0-9_-] 且 ≤64 字符；
   * 任一项不合规**立即抛错**（而不是返回 null 或做兜底转义）—— 这是防路径穿越的第一道闸门，
   * 所有读写入口都必须先经过它，因此非法输入连写队列都进不去。
   * 本函数纯计算，不创建目录、不触碰磁盘。
   *
   * @param {string} profileId 档案 id（必须是 UUID）
   * @param {string} gameId 对局 id（字母/数字/下划线/连字符）
   * @returns {string} 标注文件绝对路径
   * @throws {Error} profileId 或 gameId 不合规时抛出（中文消息，含"非法"字样）
   */
  file(profileId, gameId) {
    // 白名单校验再拼路径：profileId UUID、gameId 限制字符，拒绝路径穿越
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(profileId))) throw new Error('非法 profileId');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(gameId))) throw new Error('非法 gameId');
    return path.join(this.root, String(profileId), 'annotations', `${gameId}.json`);
  }

  /**
   * 读一份标注文档（宽容模式入口，供 UI 与写路径的"合并前读"使用）。
   *
   * 约定：默认 strict=false —— 任何读取/解析失败都收敛成空文档，**绝不抛错**，
   * 因此 UI 不会因为一份坏文件白屏；需要"少一份就是丢数据"的导出路径请显式传
   * `{ strict: true }`，三种情况的具体区分见 _readFile 的说明。
   * 纯读：不改动状态、不进写队列。
   *
   * @param {string} profileId 档案 id
   * @param {string} gameId 对局 id
   * @param {{strict?: boolean}} [opts] 透传给 _readFile 的读取选项
   * @returns {Object} 标注文档；宽容模式下失败时为空文档
   */
  _read(profileId, gameId, opts) {
    return this._readFile(this.file(profileId, gameId), profileId, gameId, opts);
  }

  /**
   * 读一份标注文档。**默认（strict=false）保持既有宽容语义**：任何失败都回空文档。
   *
   * `{ strict: true }`（只由导出这类"少一份就是丢数据"的路径开启）区分三种情况：
   *   1. 文件**不存在**（ENOENT）⇒ 仍是"这局没有笔记"，返回空文档 —— §7 明确允许；
   *   2. 文件存在但**不是合法 JSON**，或**不可读**（EACCES/EPERM/EISDIR…）⇒ 抛 { code: 500 }；
   *      §7 明文：「笔记文件缺失可表示无笔记；文件损坏或读取错误不能静默当作无笔记」。
   *   3. 解析成功但 schemaVersion/profileId/gameId 不匹配 ⇒ 仍是空文档（那是"不是本局的笔记"，不是损坏）。
   *
   * 实现上只做编排：取原文（_readRawOrNull）→ 解析（_parseDoc），两段的语义各自成文。
   *
   * @param {string} file 标注文件绝对路径（调用方须已过 file() 的白名单校验）
   * @param {string} profileId 档案 id（用于身份校验与空文档构造）
   * @param {string} gameId 对局 id（用于身份校验与空文档构造）
   * @param {{strict?: boolean}} [opts] strict=true 时把"损坏/不可读"升级为 500
   * @returns {Object} 解析出的标注文档，或空文档
   * @throws {Error} strict 模式下文件损坏/不可读时抛出，携带 code 500
   */
  _readFile(file, profileId, gameId, { strict = false } = {}) {
    const raw = this._readRawOrNull(file, strict);
    if (raw === null) return emptyDoc(profileId, gameId);
    return this._parseDoc(raw, file, { profileId, gameId, strict });
  }

  /**
   * 读标注文件原文，并按 strict 语义决定"抛错"还是"当作没有笔记"。
   *
   * 约定：返回 null **只**表示"这局没有笔记" —— 即文件不存在（ENOENT），或宽容模式下
   * 任何读取失败（EACCES/EISDIR/EPERM…）。strict 模式下非 ENOENT 的读取失败**抛错**，
   * 带 code 500 与文件名，绝不静默降级为空文档（§7：读取错误不能当作无笔记）。
   * 空文件返回空字符串（不是 null）——"内容为空"必须交给解析分支去报损坏，而不是被当成缺失。
   *
   * @param {string} file 标注文件绝对路径
   * @param {boolean} strict 严格模式开关（导出等"不能丢数据"的路径为 true）
   * @returns {string|null} 文件原文；null 表示按"没有笔记"处理
   * @throws {Error} strict 且读取失败非 ENOENT 时抛出，携带 code 500 与文件名
   */
  _readRawOrNull(file, strict) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (strict && e && e.code !== 'ENOENT') {
        throw Object.assign(new Error(`笔记文件不可读（${path.basename(file)}）：${e.code || e.message}`), { code: 500 });
      }
      return null;
    }
  }

  /**
   * 解析已读到的原文，并做 schemaVersion/profileId/gameId 身份校验。
   *
   * 三种结果（与 _readFile 的文档一一对应）：
   *   1. 解析失败（坏 JSON）：strict ⇒ 抛 code 500 并点名文件；宽容 ⇒ 空文档；
   *   2. 解析成功但身份任一不匹配 ⇒ 空文档（那是"不是本局的笔记"，不是损坏，故 strict 下也不抛错）；
   *   3. 身份匹配 ⇒ 归一化展示译文后返回文档本身。
   * 展示译文记录非法时统一抛 code 500 且**与 strict 无关**：坏掉的展示记录既不能当成空文档，
   * 也不能在写路径上被静默丢弃（否则一次 PUT 会把用户的英文展示整片抹掉）。
   *
   * @param {string} raw 文件原文
   * @param {string} file 文件绝对路径（仅用于错误消息点名）
   * @param {{profileId: string, gameId: string, strict: boolean}} ctx 身份与严格模式
   * @returns {Object} 解析出的标注文档，或空文档
   * @throws {Error} 坏 JSON（strict）或展示译文非法时抛出，携带 code 500
   */
  _parseDoc(raw, file, { profileId, gameId, strict }) {
    try {
      const doc = JSON.parse(raw);
      if (doc && doc.schemaVersion === SCHEMA_VERSION && doc.profileId === profileId && doc.gameId === gameId) {
        if (doc.noteTranslations !== undefined) {
          this._normalizeDocTranslations(doc);
        }
        return doc;
      }
      return emptyDoc(profileId, gameId);
    } catch (e) {
      if (e.code === 500) throw e; // A corrupt display record must not become an empty document on a write.
      if (strict) {
        throw Object.assign(new Error(`笔记文件损坏（${path.basename(file)}）：不是合法 JSON：${e.message}`), { code: 500 });
      }
      return emptyDoc(profileId, gameId);
    }
  }

  /**
   * 就地归一化文档里的展示译文表（noteTranslations）。
   *
   * 约定：只做"清洗并写回 doc.noteTranslations"，不做其它判断；任何归一化失败
   * （记录形状非法、字段越界等）都**抛出 code 500**，不返回部分结果、不静默清空 ——
   * 调用方（_parseDoc）据此把它与"坏 JSON"区分开，保证写路径不会用空文档覆盖用户数据。
   * 副作用：**原地修改**传入的 doc（调用方持有同一引用）。
   *
   * @param {Object} doc 已通过身份校验的标注文档
   * @returns {void}
   * @throws {Error} 译文记录非法时抛出，携带 code 500
   */
  _normalizeDocTranslations(doc) {
    try { doc.noteTranslations = NoteTranslation.normalizeMap(doc.noteTranslations); }
    catch (_) { throw Object.assign(new Error('NOTE_TRANSLATION_RECORD_INVALID'), { code: 500 }); }
  }

  /**
   * 读某档案某对局的标注文档（对外只读入口）。
   *
   * 约定：与 _read 完全等价，只是给路由层一个语义明确的公开名字；默认宽容
   * （失败回空文档），导出这类"少一份就是丢数据"的路径传 `{ strict: true }`，
   * 让损坏文件变成 500 而不是静默丢笔记。纯读：不改动状态、不进写队列。
   *
   * @param {string} profileId 档案 id
   * @param {string} gameId 对局 id
   * @param {{strict?: boolean}} [opts] 读取选项
   * @returns {Object} 标注文档；宽容模式下失败为空文档
   * @throws {Error} strict 模式下文件损坏/不可读时抛出，携带 code 500
   */
  get(profileId, gameId, opts) {
    return this._read(profileId, gameId, opts);
  }

  /**
   * 保存：把本次提交的座位**整体替换**进文档，其余座位与展示译文原样保留。
   *
   * 行为与约定：
   *   · 入队前先做 profileId/gameId 白名单校验 —— 非法输入**直接抛错、不进队列**，不占锁；
   *   · 读、版本校验、合并、写盘**全部在每文件串行队列内**完成（审核 P2-6）：旧实现读-校验在
   *     队列外，两次 expectedRevision:0 的并发写都能通过校验、后写整份覆盖先写；
   *   · expectedRevision 是整数且与当前 revision 不符 ⇒ 抛 AnnotationConflict（HTTP 409），
   *     不写盘；传非整数（含 undefined）表示"不做并发校验"，直接写入；
   *   · 座位键必须是 1–3 位纯数字，其它键静默跳过；座位值经 normalizeSeatAnnotation 清洗，
   *     结果为 null（非对象）时**该座位不改动**，而不是被清成默认值；
   *   · importedTranslations 只要不是 undefined 就整片替换 noteTranslations（不做逐条合并）；
   *   · 成功时 revision + 1 并落盘（临时文件 + rename），返回写入后的完整文档；
   *   · 队列前序任务失败不影响本次；本次结束后若自己仍是队尾才释放队列项，队列不会卡死。
   *
   * @param {{profileId: string, gameId: string, expectedRevision: number, seats: Object, importedTranslations?: Object}} opts 写入参数
   * @returns {Promise<Object>} 写入后的完整标注文档
   * @throws {AnnotationConflict} expectedRevision 与当前 revision 不符时（code 409）
   */
  async put({ profileId, gameId, expectedRevision, seats, importedTranslations }) {
    const file = this.file(profileId, gameId); // 白名单/路径穿越校验先行，非法输入不进队列
    const prev = this._queues.get(file) || Promise.resolve();
    // 入队（put/putNoteTranslation/clearSeat 共用同一条每文件队列）：前序任务无论成功还是失败都不
    // 阻断本次 —— catch 只把前序异常吞掉，借的是它"已结束"的时机，不是它的结果
    const job = prev.catch(() => {}).then(async () => {
      const doc = this._read(profileId, gameId, { strict: true });
      if (Number.isInteger(expectedRevision) && expectedRevision !== doc.revision) {
        throw new AnnotationConflict('另一窗口更新了笔记，请刷新后合并');
      }
      for (const seat of Object.keys(seats || {})) {
        if (!/^[0-9]{1,3}$/.test(seat)) continue;
        const norm = normalizeSeatAnnotation(seats[seat]);
        if (norm) doc.seats[seat] = norm;
      }
      if (importedTranslations !== undefined) doc.noteTranslations = NoteTranslation.normalizeMap(importedTranslations);
      doc.revision += 1;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = tmpPathFor(file); // FIX-12：命名统一（src/tmp-files.js），档案仓启动清理据此识别
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
        await fs.promises.rename(tmp, file);
      } finally {
        // 无论写入/改名成败都尝试清理临时文件；清理失败被忽略（不得掩盖上面真正的异常）
        await fs.promises.unlink(tmp).catch(() => {});
      }
      return doc;
    });
    this._queues.set(file, job);
    try {
      return await job;
    } finally {
      // 只有自己仍是队尾时才移除队列项：期间若有新任务入队，队尾必须留给它，否则会丢锁
      if (this._queues.get(file) === job) this._queues.delete(file);
    }
  }

  /**
   * 写入某座位的英文展示译文（**独立版本号，但与原文 PUT/DELETE 共用同一条每文件队列**）。
   *
   * 行为与约定：
   *   · 文本先过 NoteTranslation.validText 校验，非法**立即抛错且不入队**（不占锁）；
   *   · 队列内先读最新文档，再由 checkSnapshot 做快照比对：来源哈希/展示版本不匹配会抛错（409 类）；
   *   · editedByUser=false（机器译文）**不允许覆盖**已存在的 editedByUser=true（用户手改）记录 ⇒ 409；
   *   · **不改动 doc.revision**：改英文展示不算编辑原文，原文的乐观并发版本号保持不动；
   *   · 展示记录自身的 revision = expectedRevision + 1，与原文 revision 是两套独立计数；
   *   · 落盘方式与 put 相同（临时文件 + rename，成败都清理临时文件）。
   *
   * @param {{profileId: string, gameId: string, seat: string, sourceHash: string, expectedRevision: number, text: string, editedByUser?: boolean}} opts 写入参数
   * @returns {Promise<Object>} 写入后的完整文档（含更新过的 noteTranslations）
   * @throws {Error} 文本非法或快照不匹配时抛出（含 code 409/500 的语义错误）
   */
  async putNoteTranslation({ profileId, gameId, seat, sourceHash, expectedRevision, text, editedByUser = true }) {
    NoteTranslation.validText(text);
    const file = this.file(profileId, gameId);
    const prev = this._queues.get(file) || Promise.resolve();
    // 入队：与 put()/clearSeat() 同一条队列；前序异常被吞掉，只借它的结束时机，不阻断本次展示写入
    const job = prev.catch(() => {}).then(async () => {
      const doc = this._read(profileId, gameId, { strict: true });
      const current = NoteTranslation.checkSnapshot(doc, seat, sourceHash, expectedRevision);
      if (!editedByUser && current.translation?.editedByUser) throw NoteTranslation.fail(409, 'NOTE_TRANSLATION_MANUAL_PROTECTED');
      doc.noteTranslations ||= {};
      doc.noteTranslations[seat] = { targetLocale: NoteTranslation.TARGET, viewerScope: NoteTranslation.VIEWER_SCOPE,
        sourceHash, sourceRevision: doc.revision, revision: expectedRevision + 1, text,
        editedByUser: !!editedByUser, translatorVersion: NoteTranslation.VERSION, updatedAt: new Date().toISOString() };
      // Source revision intentionally unchanged: changing an English display is not editing the original.
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = tmpPathFor(file);
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
        await fs.promises.rename(tmp, file);
      } finally {
        // 同上：临时文件清理失败不改变本次写入的成败判定
        await fs.promises.unlink(tmp).catch(() => {});
      }
      return doc;
    });
    this._queues.set(file, job);
    try { return await job; }
    finally { if (this._queues.get(file) === job) this._queues.delete(file); }
  }

  // FIX-14：这里曾有 putSync()——它在「每文件串行队列」之外同步完成读-校验-写，与入队的
  // put()/clearSeat() 并发时双方都 200、后写整份覆盖先写（审核 P2-6 同型竞态）。生产代码已无
  // 调用者（PUT 路由在 FIN-07 收口时改为 await put()），故整体删除：**写路径有且只有入队的
  // put()/clearSeat()**。防回归：test/annotations-store-contract.test.js 把"入口不存在"钉成契约。

  /**
   * 清除某座位标注（撤销/清除当前标注）。
   *
   * 行为与约定：
   *   · 与 put() **共用同一条每文件串行队列**，读-校验-删除-写全部在锁内完成
   *     （否则两次清除、或清除与写入交错时会互相整份覆盖，P2-6 同型竞态）；
   *   · expectedRevision 是整数且与当前 revision 不符 ⇒ 抛 AnnotationConflict（409），不写盘；
   *     传非整数（含 undefined）表示"不做并发校验"；
   *   · 座位键统一按 String(seat) 处理，因此数字座位号与字符串座位号指向同一项；
   *   · 无论该座位是否真的存在，只要版本校验通过就 **revision + 1 并落盘** —— 这是幂等写入，
   *     客户端拿到的 revision 单调递增，重复清除不会报错也不会少一次版本；
   *   · 队列前序任务失败不影响本次；本次结束后若自己仍是队尾才释放队列项。
   *
   * @param {{profileId: string, gameId: string, seat: (string|number), expectedRevision: number}} opts 清除参数
   * @returns {Promise<Object>} 写入后的完整文档
   * @throws {AnnotationConflict} expectedRevision 与当前 revision 不符时（code 409）
   */
  async clearSeat({ profileId, gameId, seat, expectedRevision }) {
    // 与 put() 同一条每文件串行队列：读-校验-删除-写全部在锁内（P2-6 同型竞态，不能裸跑）
    const file = this.file(profileId, gameId);
    const prev = this._queues.get(file) || Promise.resolve();
    // 入队：前序任务失败不阻断本次清除（catch 吞异常，只为拿到"前序已结束"的时机）
    const job = prev.catch(() => {}).then(async () => {
      const doc = this._read(profileId, gameId, { strict: true });
      if (Number.isInteger(expectedRevision) && expectedRevision !== doc.revision) {
        throw new AnnotationConflict('另一窗口更新了笔记，请刷新后合并');
      }
      delete doc.seats[String(seat)];
      doc.revision += 1;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = tmpPathFor(file); // FIX-12：命名统一（src/tmp-files.js），档案仓启动清理据此识别
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8');
        await fs.promises.rename(tmp, file);
      } finally {
        // 无论写入/改名成败都尝试清理临时文件；清理失败被忽略（不得掩盖上面真正的异常）
        await fs.promises.unlink(tmp).catch(() => {});
      }
      return doc;
    });
    this._queues.set(file, job);
    try {
      return await job;
    } finally {
      // 只有自己仍是队尾时才移除队列项：期间若有新任务入队，队尾必须留给它，否则会丢锁
      if (this._queues.get(file) === job) this._queues.delete(file);
    }
  }
}

module.exports = {
  AnnotationStore, normalizeSeatAnnotation, AnnotationConflict, SCHEMA_VERSION, LEANINGS, CONFIDENCE,
  MAX_CANDIDATES, MAX_NOTE, DEFAULT_LEANING, DEFAULT_CONFIDENCE, isMeaningfulSeatAnnotation, hasMeaningfulAnnotations,
};
