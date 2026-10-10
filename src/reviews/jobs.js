'use strict';
// R1-05：canonical 统一由平台层提供
const { canonical } = require('../platform/hash/canonical');
// Device-private paid review intents/results. Reads never dispatch a model or repair a file.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 256 * 1024;
/** 允许出现在落盘记录里的状态：running 表示可能已计费但未完成，done/error 为终态 */
const STATUSES = ['running', 'done', 'error'];
/** 终态评审的生成方式：ai 为模型生成，rule 为本地规则兜底 */
const DONE_MODES = ['ai', 'rule'];
/** 兜底原因码：mock 表示假数据，provider 表示模型服务侧失败 */
const FALLBACK_CODES = ['mock', 'provider'];
/** 两种内容语言；顺序即校验与复制时的遍历顺序 */
const LOCALES = ['zh-CN', 'en-US'];
/** 落盘复制的字段白名单；不在此列的字段（凭据、内部调试信息）一律不进磁盘、不回前端 */
const COPY_KEYS = ['status', 'mode', 'text', 'seat', 'at', 'ms', 'contentLocale', 'fallbackReason', 'fallbackReasonCode'];
/** 单个字符串字段（评审正文、兜底原因、语言副本）允许的最大长度 */
const MAX_TEXT = 32000;
/** 座位号上界；越界说明记录被改过或来自不兼容版本，宁可判损坏也不截断 */
const MAX_SEAT = 128;
/** 历史请求表长度上界，防止记录被无限追加 */
const MAX_PRIOR_REQUESTS = 1024;

/**
 * 构造带机器可读错误码的失败对象。
 *
 * 约定：`code` 承载 HTTP 状态语义，`errorCode` 是稳定的机器码，供上层路由与前端分支使用；
 * 两者都挂在 Error 上，调用方直接 `throw fail(...)` 即可，由统一错误中间件按 `code` 回写响应。
 * message 取 errorCode 本身，保证日志里至少能看出是哪一类失败。
 *
 * @param {number} code HTTP 状态码语义（如 400、503）
 * @param {string} errorCode 稳定的错误标识
 * @returns {Error} 携带 code 与 errorCode 的 Error 实例
 */
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });

/**
 * 计算"这局对局的哪些事实会决定评审结果"的指纹。
 *
 * 只投影能改变评审结论的字段（身份、暗牌角色、生死与死因、阶段、胜负、规则、事件流），
 * 并**刻意排除**计费与统计类字段（如 llmStats）：否则每次统计刷新都会让缓存失效、重复调用付费模型。
 * 投影是纯函数且不读磁盘，因此同一入参永远得到同一哈希，可安全重复调用；
 * 缺省字段用固定默认值补齐（contentLocale → zh-CN、winReason → ''、crush → {}、players → []），
 * 保证"字段缺失"与"字段为空"不会算出两个不同指纹。
 *
 * @param {object} game 对局对象，至少含 id 与 players
 * @param {Array} [events] 事件流；默认取 game.events（显式传入可对尚未落盘的事件做预演）
 * @returns {string} 64 位小写十六进制 sha256
 */
function sourceHash(game, events = game.events) {
  const frame = { id: game.id, contentLocale: game.contentLocale || 'zh-CN', finished: game.finished,
    day: game.day, phase: game.phase, winner: game.winner, winReason: game.winReason || '', board: game.board,
    rules: game.rules, crush: game.crush || {},
    // 玩家投影：逐座位取公开与暗牌事实；!! 归一化让缺省字段稳定为布尔，顺序即玩家顺序
    players: (game.players || []).map(p => ({ seat: p.seat, name: p.name,
      englishName: p.englishName, role: p.role, isHuman: !!p.isHuman, alive: !!p.alive,
      deathDay: p.deathDay, deathCause: p.deathCause })), events };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(frame))).digest('hex');
}

/**
 * 判断评审记录的外壳是否可信：必须是对象、状态为终态、正文是字符串且不超长。
 *
 * 只做类型与长度层面的判断，业务标量交给 `reviewFieldsValid`；两级拆开是为了让
 * "连外壳都不对"与"某个字段不对"在阅读与排障时能区分开。
 * 失败返回 false 而不抛错，由调用方统一转成 REVIEW_JOB_CORRUPT，避免把内部细节透给前端。
 *
 * @param {unknown} review 待检的评审对象
 * @returns {boolean} 外壳可信返回 true
 */
function reviewShellValid(review) {
  return !!review && ['done', 'error'].includes(review.status)
    && typeof review.text === 'string' && review.text.length <= MAX_TEXT;
}

/**
 * 座位号合法性：必须是 1..128 的整数。
 *
 * 上界是协议约定而不是当前板子人数，所以不按人数放宽；越界一律判为不可信。
 *
 * @param {unknown} seat 座位号
 * @returns {boolean} 合法返回 true
 */
function seatValid(seat) {
  return Number.isInteger(seat) && seat >= 1 && seat <= MAX_SEAT;
}

/**
 * 可选字符串字段（如兜底原因）的合法性：缺省即通过，出现则必须是字符串且不超长。
 *
 * null 与 undefined 都视为"未提供"，与记录省略该字段的语义保持一致。
 *
 * @param {unknown} value 字段值
 * @returns {boolean} 合法返回 true
 */
function optionalTextValid(value) {
  return value == null || typeof value === 'string' && value.length <= MAX_TEXT;
}

/**
 * 可选耗时字段的合法性：缺省即通过，出现则必须是非负有限数。
 *
 * 耗时只用于展示，但负数或 NaN 会让前端格式化出错误结论，因此按损坏处理而不是夹取到 0。
 *
 * @param {unknown} ms 毫秒数
 * @returns {boolean} 合法返回 true
 */
function optionalMsValid(ms) {
  return ms === undefined || Number.isFinite(ms) && ms >= 0;
}

/**
 * 可选兜底原因码的合法性：缺省即通过，出现则必须属于已知枚举。
 *
 * 枚举收窄是有意的：未知原因码说明写入方与读取方版本不匹配，此时宁可判损坏。
 *
 * @param {unknown} code 原因码
 * @returns {boolean} 合法返回 true
 */
function optionalFallbackCodeValid(code) {
  return code == null || FALLBACK_CODES.includes(code);
}

/**
 * 判断评审记录的业务字段是否可信（外壳之外的全部标量约束）。
 *
 * 逐项顺序检查：座位 → 完成时间 → 内容语言 → 生成方式 → 耗时 → 兜底原因 → 兜底原因码，
 * 任一项不满足立即返回 false（短路），不会读到尚未校验的字段。
 * 注意 `mode` 只在终态为 done 时才有意义：error 记录允许不带 mode，所以不做无条件要求。
 *
 * @param {object} review 已通过外壳检查的评审对象
 * @returns {boolean} 全部合法返回 true
 */
function reviewFieldsValid(review) {
  if (!seatValid(review.seat)) return false;
  if (!Number.isFinite(review.at)) return false;
  if (!LOCALES.includes(review.contentLocale)) return false;
  if (review.status === 'done' && !DONE_MODES.includes(review.mode)) return false;
  if (!optionalMsValid(review.ms)) return false;
  if (!optionalTextValid(review.fallbackReason)) return false;
  if (!optionalFallbackCodeValid(review.fallbackReasonCode)) return false;
  return true;
}

/**
 * 复制双语展示文案副本，只保留可信语言。
 *
 * 返回 null 表示"没有可用副本"，前端据此回退到主正文；这与"存在副本但内容非法"的语义一致：
 * 非法语言或超长副本一律整条丢弃（不截断、不占位），但一种语言坏掉不影响另一种语言。
 * 副本对象存在时必定返回对象（可能是空对象），保持读取方拿到的形状稳定。
 *
 * @param {object|undefined} displayTexts 原始副本对象
 * @returns {object|null} 清洗后的副本对象；无副本时为 null
 */
function copyDisplayTexts(displayTexts) {
  if (!displayTexts) return null;
  const out = {};
  // 逐语言取值：非法或超长的语言直接跳过，其余语言照常保留
  for (const locale of LOCALES) if (typeof displayTexts[locale] === 'string' && displayTexts[locale].length <= MAX_TEXT) out[locale] = displayTexts[locale];
  return out;
}

/**
 * 把一条评审记录投影成"可落盘、可回传前端"的副本。
 *
 * 约定（不可改动）：
 *  · 输入不可信 —— 任何字段不合法都抛 REVIEW_JOB_CORRUPT（503），绝不返回半成品；
 *  · 输出是白名单投影，未列出的字段（模型凭据、内部调试信息等）一律不复制；
 *  · 字段值为 undefined 时保持"键缺失"，而不是写入 undefined，保证 JSON 落盘结果稳定；
 *  · `displayTexts` 缺失时显式写 null 而不是省略，让读取方不必区分"没有"和"没写"；
 *  · 纯函数：不读写磁盘、不触网，同一输入永远得到同一输出。
 *
 * @param {object} review 待投影的评审记录
 * @returns {object} 仅含白名单字段的新对象
 * @throws {Error} errorCode 为 REVIEW_JOB_CORRUPT（code 503）
 */
function reviewCopy(review) {
  if (!reviewShellValid(review) || !reviewFieldsValid(review)) throw fail(503, 'REVIEW_JOB_CORRUPT');
  const out = {};
  // 白名单复制：undefined 视为"该字段不存在"，跳过写入以保持键缺失
  for (const key of COPY_KEYS) {
    if (review[key] !== undefined) out[key] = review[key];
  }
  out.displayTexts = copyDisplayTexts(review.displayTexts);
  if (review.displayCopy != null) out.displayCopy = require('./display-copy').normalize(review.displayCopy);
  return out;
}

/**
 * 校验记录归属：gameId 形态，以及记录自述的对局身份是否与请求一致。
 *
 * gameId 既是路径片段也是归属键，先用 GAME 白名单挡掉 `../`、绝对路径一类的穿越形态；
 * 再要求记录自述的 gameId 与请求一致 —— 否则一条记录可以被挪到别的对局下复用，缓存就会串局。
 * record 允许为 null/undefined：这种情况直接判不可信，而不是抛类型错误。
 *
 * @param {object|null|undefined} record 待检记录
 * @param {unknown} gameId 请求方给出的对局 id
 * @returns {boolean} 合法返回 true
 */
function identityValid(record, gameId) {
  if (typeof gameId !== 'string' || !GAME.test(gameId)) return false;
  if (record?.schemaVersion !== 1 || record.gameId !== gameId) return false;
  return true;
}

/**
 * 校验三枚 UUID 与源哈希：它们把记录锚定到"谁、哪次请求、哪个进程、哪份对局事实"。
 *
 * 缺失（undefined/null）时按空串参与匹配，因此一律判为不合法；
 * 这里只校验形态，不校验对象是否真实存在 —— 归属权由上层路由另行判定。
 *
 * @param {object} record 已确认非空的记录
 * @returns {boolean} 全部合法返回 true
 */
function refsValid(record) {
  return UUID.test(record.ownerProfileId || '') && UUID.test(record.requestId || '')
    && UUID.test(record.runtimeId || '') && HASH.test(record.sourceHash || '');
}

/**
 * 校验进度类标量：状态枚举、修订号、座位、完成时间与内容语言。
 *
 * 顺序即短路口径：状态非法时不再检查后面的字段。
 * 修订号必须是不小于 1 的安全整数 —— 它承担"同局多次生成取最新"的比较基准，
 * 一旦是小数或超出安全整数范围，新旧判定就会出错，所以宁可判损坏。
 *
 * @param {object} record 已确认非空的记录
 * @returns {boolean} 全部合法返回 true
 */
function progressValid(record) {
  if (!STATUSES.includes(record.status)) return false;
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) return false;
  if (!seatValid(record.seat)) return false;
  if (!Number.isFinite(record.at)) return false;
  if (!LOCALES.includes(record.contentLocale)) return false;
  return true;
}

/**
 * 判定单条历史请求**不可信**：requestId 不是 UUID，或座位不在合法区间。
 *
 * 刻意写成"非法"谓词而不是"合法"谓词：调用方是 `some`，直接表达
 * "只要有一条坏掉，整张表就不可信"，与原始条件逐字对应，避免取反时出错。
 * r 允许为 null/undefined（缺失 requestId 按空串匹配，必然不合法）。
 *
 * @param {object} r 历史请求条目
 * @returns {boolean} 不可信返回 true
 */
function priorRequestMalformed(r) {
  return !UUID.test(r?.requestId || '') || !Number.isInteger(r.seat) || r.seat < 1 || r.seat > MAX_SEAT;
}

/**
 * 校验历史请求表（priorRequests）。
 *
 * 缺省即合法 —— 老记录没有这个字段，不做兼容性惩罚。出现时必须同时满足：
 * 是数组、长度不超过上限、每条形态合法、requestId 互不重复，且**不得包含本次 requestId**
 * （包含自己说明记录被改过，会让"这次是否已经计费"的判定错乱）。
 * 检查顺序与原实现一致：先逐条形态，再查重，最后查自引用。
 *
 * @param {object} record 已确认非空的记录
 * @returns {boolean} 合法返回 true
 */
function priorRequestsValid(record) {
  const prior = record.priorRequests;
  if (prior === undefined) return true;
  if (!Array.isArray(prior) || prior.length > MAX_PRIOR_REQUESTS) return false;
  // 逐条形态：只要有一条坏掉，整张表就不可信（具名断言便于复用与定位）
  if (prior.some(priorRequestMalformed)) return false;
  // 查重：集合大小与条数一致，说明没有重复的 requestId
  if (new Set(prior.map(r => r.requestId)).size !== prior.length) return false;
  // 自引用：本次 requestId 不得出现在历史里
  if (prior.some(r => r.requestId === record.requestId)) return false;
  return true;
}

/**
 * 校验终态记录内嵌的评审：必须能通过 reviewCopy，且三处关键字段与外壳一致。
 *
 * 先调 `reviewCopy` 是刻意的：它同时充当"内嵌评审完整性"的守门人，不合法会抛错，
 * 由调用方按损坏处理；字段一致性检查则防止外壳与内嵌副本互相矛盾
 * （例如外壳说 done 而内嵌还是 running），那种记录不能作为缓存命中的依据。
 *
 * @param {object} record 状态非 running 的记录
 * @returns {boolean} 内外一致返回 true
 * @throws {Error} 内嵌评审不合法时抛 REVIEW_JOB_CORRUPT（code 503）
 */
function reviewMatches(record) {
  reviewCopy(record.review);
  return record.review.status === record.status && record.review.seat === record.seat
    && record.review.contentLocale === record.contentLocale;
}

/**
 * 判断一条作业记录是否可以信任（读取与写入共用同一把尺子）。
 *
 * 三段式：身份 → 引用锚点 → 进度字段，任一不通过即 false，不做部分修正、不返回半成品。
 * 记录处于终态（done/error）时还必须内嵌一份自洽的评审：那是"已完成"的唯一凭据，
 * 缺失或与外壳矛盾都判损坏，避免把空结果当成缓存命中而漏掉一次应付费的生成。
 * 除内嵌评审的损坏信号被就地吞掉并转为 false 外，本函数不抛异常，
 * 因此调用方可以安全地把它当作纯谓词使用。
 *
 * @param {object} record 待检记录（可为 null/undefined）
 * @param {string} gameId 该记录应归属的对局 id
 * @returns {boolean} 可信返回 true
 */
function valid(record, gameId) {
  if (!identityValid(record, gameId) || !refsValid(record) || !progressValid(record)) return false;
  if (!priorRequestsValid(record)) return false;
  if (record.status !== 'running') {
    try {
      if (!reviewMatches(record)) return false;
    } catch (_) { return false; }
  }
  return true;
}

/**
 * 读取单个候选作业文件并校验；文件不存在视为"没有这个候选"。
 *
 * 三类结果必须分清，语义不能混：
 *  · ENOENT → 返回 null，交给调用方决定是否还有别的候选（缺失是正常状态，不是错误）；
 *  · JSON 语法错误或结构校验失败 → REVIEW_JOB_CORRUPT（记录被改坏，必须让上层看见）；
 *  · 其它 IO 失败 → 沿用底层 errorCode，缺失时归为 REVIEW_JOB_UNAVAILABLE（可能只是暂时不可读）。
 * 超长文件在解析之前就被拒绝，避免把异常大的输入读进内存。
 *
 * @param {string} target 候选文件的绝对路径
 * @param {string} gameId 该记录应归属的对局 id
 * @returns {object|null} 校验通过的记录；文件不存在返回 null
 * @throws {Error} 记录损坏或不可读（均为 503）
 */
function readCandidate(target, gameId) {
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw fail(503, 'REVIEW_JOB_CORRUPT');
    const record = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!valid(record, gameId)) throw fail(503, 'REVIEW_JOB_CORRUPT');
    return record;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw fail(503, e instanceof SyntaxError ? 'REVIEW_JOB_CORRUPT' : e.errorCode || 'REVIEW_JOB_UNAVAILABLE');
  }
}

class ReviewJobStore {
  /**
   * 建立一个以目录为根的作业仓储。
   *
   * 构造即建目录（recursive，已存在不算错）：不做"目录缺失就静默失败"的兜底，
   * 让部署问题在启动时暴露，而不是在计费路径上变成 503。
   * `queues` 只存在于内存，用于同一 gameId 的写入串行化；进程重启即清空，不落盘、不跨进程。
   *
   * @param {string} root 作业文件所在目录
   */
  constructor(root) { this.root = root; this.queues = new Map(); fs.mkdirSync(root, { recursive: true }); }

  /**
   * 把 gameId 映射为作业文件路径，同时充当路径穿越的第一道闸门。
   *
   * 非法 id 一律抛 REVIEW_GAME_INVALID（400，属于调用方错误），不返回 null、也不静默清洗 ——
   * 调用方必须显式处理，避免把可疑 id 拼进路径。
   *
   * @param {unknown} gameId 对局 id
   * @returns {string} 作业文件的绝对路径
   * @throws {Error} errorCode 为 REVIEW_GAME_INVALID（code 400）
   */
  file(gameId) {
    if (typeof gameId !== 'string' || !GAME.test(gameId)) throw fail(400, 'REVIEW_GAME_INVALID');
    return path.join(this.root, gameId + '.json');
  }

  /**
   * 读取对局的作业记录，优先返回修订号更大的那一份。
   *
   * 为什么有两个候选：写入是"先写 .pending、再 rename"两步，rename 之前崩溃会留下更新的 .pending，
   * 那份内容已经 fsync 过、是可恢复的正式结果。因此两个文件都读，按 revision 降序取第一份；
   * **同修订号但内容不同**说明两次写入交错或文件被改，无法判断谁对，直接判 REVIEW_JOB_CORRUPT，
   * 而不是任选一份（任选会把"不确定"伪装成"确定"）。
   * 两份都不存在返回 null —— "没有作业"是正常状态；读取绝不触发模型调用，也绝不修复文件。
   *
   * @param {string} gameId 对局 id
   * @returns {object|null} 最新的合法记录；无记录返回 null
   * @throws {Error} 记录损坏或不可读（503）
   */
  read(gameId) {
    const file = this.file(gameId), copies = [];
    for (const target of [file, file + '.pending']) {
      const record = readCandidate(target, gameId);
      if (record) copies.push(record);
    }
    // A newer fully flushed pending result is recoverable even if rename was interrupted.
    // 按修订号降序排列后取首项；同修订号的歧义在下一条语句单独判定
    copies.sort((a, b) => b.revision - a.revision);
    if (copies.length > 1 && copies[0].revision === copies[1].revision && JSON.stringify(canonical(copies[0])) !== JSON.stringify(canonical(copies[1]))) throw fail(503, 'REVIEW_JOB_CORRUPT');
    return copies[0] || null;
  }

  /**
   * 原子落盘一条作业记录：先写 .pending，fsync 之后 rename 覆盖正式文件。
   *
   * 为什么这样写：同一文件系统内的 rename 是原子的，读取方永远不会看到半截 JSON；
   * fsync 保证内容真的落盘，而不是停在页缓存里。文件以 0600 创建，避免同机其他账号读到评审内容。
   * 任何失败（含 fsync、rename 失败）都统一抛 REVIEW_JOB_UNAVAILABLE（503），
   * 并且**刻意不清理 .pending、不重试、不降级**：写失败意味着"这次是否已经调用过付费模型"无法确定，
   * 此时留下证据比抹掉它安全；上层据此拒绝自动重试，交由用户显式确认。
   *
   * @param {object} record 待写入的记录（写入前会重新自校验）
   * @returns {Promise<void>} 写成功时 resolve
   * @throws {Error} 记录不合法或写入失败（均为 503）
   */
  async write(record) {
    if (!valid(record, record?.gameId)) throw fail(503, 'REVIEW_JOB_CORRUPT');
    const file = this.file(record.gameId), pending = file + '.pending', text = JSON.stringify(record);
    if (Buffer.byteLength(text) > MAX_BYTES) throw fail(503, 'REVIEW_JOB_CORRUPT');
    let handle;
    try {
      handle = await fs.promises.open(pending, 'w', 0o600);
      await handle.writeFile(text); await handle.sync(); await handle.close(); handle = null;
      await fs.promises.rename(pending, file);
    } catch (_) {
      // 关闭句柄失败不覆盖原始错误：这里的吞掉是刻意的，保证对外仍抛 REVIEW_JOB_UNAVAILABLE
      if (handle) await handle.close().catch(() => {});
      // Do not erase uncertain writes or interpret a partial file as permission to call again.
      throw fail(503, 'REVIEW_JOB_UNAVAILABLE');
    }
  }

  /**
   * 把针对同一 gameId 的操作排成串行队列。
   *
   * 语义（不可改动）：
   *  · 入队前先校验 gameId 形态（复用 file()），非法 id 直接抛错，不污染队列表；
   *  · 队列里只保留"最后一个操作"的 Promise，因此 Map 不随请求数无限增长；
   *  · 前一个操作**失败不影响后一个**：先挂一个吞掉拒绝的 catch，再串本次操作，
   *    排队只保证顺序，不传播上一次的错误；
   *  · 返回本次操作的 Promise，其 reject 由调用方处理；表项清理放在 finally 里，
   *    且只在"队尾仍是自己"时才删，避免把后来者的排队句柄一起删掉。
   *
   * @param {string} gameId 对局 id
   * @param {() => Promise<any>} operation 需要独占执行的异步操作
   * @returns {Promise<any>} 本次操作的结果
   */
  serialize(gameId, operation) {
    this.file(gameId);
    const prior = this.queues.get(gameId) || Promise.resolve();
    // 前序失败刻意吞掉：排队只保证顺序，不传播上一次的错误
    const current = prior.catch(() => {}).then(operation); this.queues.set(gameId, current);
    // 仅当自己仍是队尾时才清理表项，否则会删掉后来者的排队句柄
    return current.finally(() => { if (this.queues.get(gameId) === current) this.queues.delete(gameId); });
  }
}
module.exports = { ReviewJobStore, sourceHash, reviewCopy, fail, UUID };
