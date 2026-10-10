/** Device-private, per-match request reservations. No prompts, keys, models or replies. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const RECENT_LIMIT = 100, PENDING_LIMIT = 256;
const KINDS = new Set(['decision', 'reflection', 'lesson', 'coach']);
const COUNTERS = ['revision', 'requests', 'sentRequests', 'legacyRequests', 'succeeded', 'failed', 'cancelled', 'notSent', 'uncertain', 'retries', 'protocolFallbacks', 'unknownUsageRequests'];
const TOKEN_FIELDS = ['promptTokens', 'cachedTokens', 'completionTokens'];
/** 顶层键白名单：状态里只允许这些字段，多出一个私有字段即判非法（防止提示词／密钥混入账本） */
const TOP_KEYS = ['version', ...COUNTERS, 'reported', 'estimated', 'pending', 'recent', 'storageStatus'];
/** 记录公共键：在途记录只有这六个字段 */
const BASE_RECORD_KEYS = ['id', 'kind', 'seat', 'at', 'status', 'sent'];
/** 已收尾记录的键：公共键 + 四个收尾字段（收尾信息不许出现在在途记录里） */
const RECENT_RECORD_KEYS = [...BASE_RECORD_KEYS, 'endedAt', 'httpStatus', 'errorCode', 'usageSource'];
/** 记录状态枚举：一个在途态 + 五种收尾态 */
const RECORD_STATUSES = ['pending', 'success', 'failed', 'cancelled', 'notSent', 'unknown'];
/** 存储状态枚举：纯内存／已落盘／有待补写的落盘 */
const STORAGE_STATUSES = ['memory', 'ready', 'pending'];
/** 已发出且已收尾的三种状态；其余收尾一律归为 failed */
const SENT_STATUSES = ['success', 'failed', 'cancelled'];
/** 收尾状态 → 计数器字段名；未列出的状态按 failed 计 */
const STATUS_COUNTER = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' };
/** 用量来源枚举：未知／部分／估算／提供方 */
const USAGE_SOURCES = ['unknown', 'partial', 'estimated', 'provider'];
/** 错误码形状：1..48 位大写字母、数字或下划线（只存枚举式代号，不存自由文本） */
const ERROR_CODE = /^[A-Z_0-9]{1,48}$/;
/** 单个账本文件大小上限 2 MiB：超过即视为损坏并失败关闭 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 计数器判定：只接受非负安全整数（拒绝 NaN、小数、负数与字符串，避免脏值被累加） */
const count = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** 造一个空用量桶：reported 与 estimated 分开累加，三个 token 字段都从 0 起 */
const tokens = () => ({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 });
/** 键白名单校验：只接受普通对象（非数组），且每个自有键都在允许列表内 */
const only = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every(key => keys.includes(key));
/** 摘要：只用于文件作用域与状态校验和，不参与任何业务语义 */
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

/**
 * 造"账本不可用"错误：本模块全部失败关闭路径的唯一出口。
 *
 * 约定：`code` 只有两种取值 —— 额度耗尽（LLM_GAME_CALL_LIMIT，非致命，换局即可继续）
 * 与账本不可用（LLM_LEDGER_UNAVAILABLE，致命，必须等显式恢复）。两者都
 * `retryable: false`：重试等于再花一次钱，绝不由错误对象暗示自动重试；
 * `local: true` 表示问题出在本机存储，而不是模型侧。
 *
 * @param {string} [code] 错误码，缺省 LLM_LEDGER_UNAVAILABLE
 * @returns {Error} 带 code／kind／local／fatal／retryable 标记的错误对象
 */
function failure(code = 'LLM_LEDGER_UNAVAILABLE') {
  return Object.assign(new Error(code === 'LLM_GAME_CALL_LIMIT'
    ? 'The match request allowance is exhausted. No additional model request was sent.'
    : 'The local request ledger is unavailable. No additional model request was sent.'),
  { code, kind: 'storage', local: true, fatal: code !== 'LLM_GAME_CALL_LIMIT', retryable: false });
}

/**
 * 造一份全新的内存账本（version 1）。
 *
 * 口径：旧版 llmStats 的 calls+compressions 只记为 `legacyRequests`（**下界**）——
 * 旧版的失败与重试无法重建，宁可少记也不虚构；`requests` 与它相等，
 * 于是"总请求数 = 旧版下界 + 各状态之和 + 在途数"在没有在途请求时天然成立。
 * 新账本 pending／recent 为空、storageStatus 为 memory（尚未落盘）。
 *
 * @param {{calls?: number, compressions?: number}} [stats] 旧版 llmStats 快照
 * @returns {object} 合法的新账本状态
 */
function initial(stats = {}) {
  const state = Object.fromEntries(COUNTERS.map(key => [key, 0])); // 所有计数器一律从 0 起
  // Legacy success counts are a LOWER bound; old failures/retries cannot be reconstructed.
  state.legacyRequests = (count(stats.calls) ? stats.calls : 0) + (count(stats.compressions) ? stats.compressions : 0);
  state.requests = state.legacyRequests;
  return { version: 1, ...state, reported: tokens(), estimated: tokens(), pending: [], recent: [], storageStatus: 'memory' };
}

/**
 * 顶层形状校验：键白名单 + 版本号 + 存储状态枚举 + 全部计数器为非负安全整数。
 *
 * 白名单先行的意义：任何未登记的字段（提示词、密钥、模型名）都会让整份状态判非法，
 * 于是"偷偷多写一个字段"不能靠合法 JSON 蒙混过关。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 合法返回 true
 */
function countersOk(state) {
  return only(state, TOP_KEYS)
    && state.version === 1
    && STORAGE_STATUSES.includes(state.storageStatus)
    // 每个计数器都必须是非负安全整数，否则后续累加会引入 NaN 或精度丢失
    && COUNTERS.every(key => count(state[key]));
}

/**
 * 用量桶形状校验：reported 与 estimated 都只能含三个 token 字段，且取值是非负安全整数。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 合法返回 true
 */
function usageOk(state) {
  // 两个桶共用同一套字段白名单与整数校验，避免只查其中一个
  return [state.reported, state.estimated].every(row => only(row, TOKEN_FIELDS) && TOKEN_FIELDS.every(key => count(row[key])));
}

/**
 * 在途／最近记录必须是数组，且条数不超过各自上限。
 *
 * 上限的作用是防止一份被撑大的文件把内存和序列化时间拖垮；超限即判损坏而不是截断，
 * 因为截断会静默改变"已经花掉多少"的记录。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 合法返回 true
 */
function listsOk(state) {
  return Array.isArray(state.pending) && state.pending.length <= PENDING_LIMIT
    && Array.isArray(state.recent) && state.recent.length <= RECENT_LIMIT;
}

/**
 * 计数器守恒式：请求总数 = 旧版下界 + 各状态之和 + 在途数。
 *
 * 求和顺序与账本口径一致（左结合逐项相加），保证极端大数下的浮点结果不变。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 守恒返回 true
 */
function totalsOk(state) {
  const sum = state.legacyRequests + state.succeeded + state.failed + state.cancelled + state.notSent + state.uncertain + state.pending.length;
  return state.requests === sum && capsOk(state);
}

/**
 * 各分类上限：发出、重试、协议回退、未知用量都不超过总请求数，收尾数不超过发出数。
 *
 * 这些是"物理上不可能"的约束：只要有一条被违反，说明文件被改过或写坏了。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 全部满足返回 true
 */
function capsOk(state) {
  return state.sentRequests <= state.requests && state.retries <= state.requests
    && state.protocolFallbacks <= state.requests && state.unknownUsageRequests <= state.requests
    && state.succeeded + state.failed + state.cancelled <= state.sentRequests;
}

/**
 * 记录键白名单：在途记录不许带收尾字段，已收尾记录必须带齐四个收尾字段。
 *
 * @param {object} row 单条记录
 * @param {boolean} pending 是否在途记录
 * @returns {boolean} 合法返回 true
 */
function recordKeysOk(row, pending) {
  return only(row, pending ? BASE_RECORD_KEYS : RECENT_RECORD_KEYS);
}

/**
 * 记录身份校验：序号落在 (旧版下界, 总请求数] 内且在同批记录中唯一，类别与座位号合法。
 *
 * 序号区间是防篡改的核心：序号只由 begin 单调发放，因此任何超出区间或重复的序号
 * 都说明这份记录不是本账本发出来的。
 *
 * @param {object} row 单条记录
 * @param {object} state 账本状态（提供序号区间）
 * @param {Set<number>} ids 已登记的序号集合
 * @returns {boolean} 合法返回 true
 */
function recordIdentityOk(row, state, ids) {
  return count(row.id) && row.id > state.legacyRequests && row.id <= state.requests && !ids.has(row.id)
    && KINDS.has(row.kind) && count(row.seat) && row.seat <= 100;
}

/**
 * 记录的时间与状态字段校验：at 为非负整数、sent 只允许 true／false／null、status 在枚举内。
 *
 * @param {object} row 单条记录
 * @returns {boolean} 合法返回 true
 */
function recordStateOk(row) {
  return count(row.at) && [true, false, null].includes(row.sent) && RECORD_STATUSES.includes(row.status);
}

/**
 * 在途记录专属校验：状态必须是 pending，且 sent 只能是 true／false。
 *
 * 约定：在途记录的"发没发出去"必须是明确答案（预留时 false，派发后 true）；
 * sent 为 null 只属于崩溃恢复重建出来的收尾记录，出现在在途记录里即判损坏。
 *
 * @param {object} row 在途记录
 * @returns {boolean} 合法返回 true
 */
function recordPendingOk(row) {
  return row.status === 'pending' && row.sent !== null;
}

/**
 * HTTP 状态码判定：允许 null（未知），或 100..599 的整数。
 *
 * @param {*} value 待判定值
 * @returns {boolean} 合法返回 true
 */
function httpOk(value) {
  return value === null || Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * 错误码判定：允许 null，或 1..48 位大写字母、数字、下划线。
 *
 * 之所以卡形状而不是卡长度：错误码会随状态落盘，自由文本会把私密内容带进账本。
 *
 * @param {*} value 待判定值
 * @returns {boolean} 合法返回 true
 */
function errorOk(value) {
  return value === null || typeof value === 'string' && ERROR_CODE.test(value);
}

/**
 * 已收尾记录专属校验：状态不再是 pending，且结束时间、HTTP 码、错误码、用量来源都合法。
 *
 * 约定：endedAt 不早于 at（时钟回拨时也不会写出负时长的记录）。
 *
 * @param {object} row 已收尾记录
 * @returns {boolean} 合法返回 true
 */
function recordEndedOk(row) {
  return row.status !== 'pending' && count(row.endedAt) && row.endedAt >= row.at
    && httpOk(row.httpStatus) && errorOk(row.errorCode) && USAGE_SOURCES.includes(row.usageSource);
}

/**
 * sent 三态与状态自洽：notSent 必未发出、unknown 必未知、成功／失败／取消必已发出。
 *
 * 这条约束让"没发出去"与"发出去了但结果不明"永远不会互相冒充，
 * 而两者对成本的含义完全不同。
 *
 * @param {object} row 单条记录
 * @returns {boolean} 自洽返回 true
 */
function sentConsistentOk(row) {
  return !(row.status === 'notSent' && row.sent !== false)
    && !(row.status === 'unknown' && row.sent !== null)
    && !(SENT_STATUSES.includes(row.status) && row.sent !== true);
}

/**
 * 单条记录校验（在途与已收尾共用）：形状 → 身份 → 时间状态 → 分支专属字段 → sent 自洽。
 *
 * 副作用约定：全部通过后把序号登记进 `ids`，同一次校验里重复序号因此被判非法；
 * 任一项不通过直接返回 false 且不登记，保证坏记录不会被"半接受"。
 *
 * @param {object} row 单条记录
 * @param {boolean} pending 是否在途记录
 * @param {object} state 账本状态
 * @param {Set<number>} ids 已登记的序号集合
 * @returns {boolean} 合法返回 true
 */
function recordOk(row, pending, state, ids) {
  if (!recordKeysOk(row, pending) || !recordIdentityOk(row, state, ids) || !recordStateOk(row)) return false;
  if (pending ? !recordPendingOk(row) : !recordEndedOk(row)) return false;
  if (!sentConsistentOk(row)) return false;
  ids.add(row.id);
  return true;
}

/**
 * 账本状态整体校验：形状、守恒式、以及每一条在途／最近记录。
 *
 * 这是加载与恢复的**唯一门禁**：任何一项不合法都返回 false，调用方据此失败关闭
 * （抛 LLM_LEDGER_UNAVAILABLE，不新增任何外呼）。校验只读不写，不修改传入状态。
 *
 * @param {object} state 待校验的账本状态
 * @returns {boolean} 合法返回 true
 */
function valid(state) {
  if (!countersOk(state) || !usageOk(state) || !listsOk(state) || !totalsOk(state)) return false;
  const ids = new Set();
  // 在途记录：逐条校验并登记序号（重复序号在此被判非法）
  const pendingOk = state.pending.every(row => recordOk(row, true, state, ids));
  // 已收尾记录：同一套规则，但必须带齐收尾字段
  return pendingOk && state.recent.every(row => recordOk(row, false, state, ids));
}

/**
 * 造一条在途记录：kind／seat 非法时回落到最保守取值（decision／0），at 取当前时间。
 *
 * 字段顺序固定为 id→kind→seat→at→status→sent，落盘字节因此可复现。
 *
 * @param {number} id 预留号
 * @param {string} kind 请求类别
 * @param {number} seat 座位号
 * @returns {object} 在途记录
 */
function pendingRow(id, kind, seat) {
  return { id, kind: KINDS.has(kind) ? kind : 'decision', seat: count(seat) && seat <= 100 ? seat : 0, at: Date.now(), status: 'pending', sent: false };
}

/**
 * 结算状态归一：未发出的预留只能是 notSent；已发出的只认三种收尾态，其余归为 failed。
 *
 * 这条规则保证调用方无法用 `{status:'success'}` 把一次根本没派发的预留记成成功。
 *
 * @param {boolean|null} sent 记录上的发出标记
 * @param {string} status 调用方声明的状态
 * @returns {string} 归一后的状态
 */
function settleStatus(sent, status) {
  if (!sent) return 'notSent';
  return SENT_STATUSES.includes(status) ? status : 'failed';
}

/**
 * 收尾状态 → 计数器字段名，未登记的状态一律计入 failed 兜底。
 *
 * @param {string} status 归一后的收尾状态
 * @returns {string} 计数器字段名
 */
function counterKey(status) {
  return STATUS_COUNTER[status] || 'failed';
}

/**
 * 这条已收尾的请求是否"花了钱但不知道花了多少"：已发出，且用量缺失或不完整。
 *
 * 未发出的请求不算 —— 它没有产生任何花费，不该被计入未知用量。
 *
 * @param {boolean|null} sent 记录上的发出标记
 * @param {object|null} usage 本次调用的用量
 * @returns {boolean} 用量只能标为不确定时返回 true
 */
function usageUnknown(sent, usage) {
  return Boolean(sent) && (!usage || usage.incomplete);
}

/**
 * 按字段把一次调用的用量累加进 reported／estimated 两个桶。
 *
 * 口径：来源取 `usage.sources[field]`，缺失时按"整体是否估算"回落；
 * 只有来源明确为 provider 或 estimated、且数值是非负安全整数时才累加 ——
 * 未知、部分、负数、字符串一律不计（不猜、不补 0），保证账本只记有据可查的花费。
 *
 * @param {object} state 账本状态（就地累加）
 * @param {object|null} usage 本次调用的用量
 * @returns {void}
 */
function addUsage(state, usage) {
  if (!usage) return;
  for (const field of TOKEN_FIELDS) {
    const source = usage.sources?.[field] || (usage.estimated ? 'estimated' : 'provider');
    if (count(usage[field]) && (source === 'provider' || source === 'estimated')) {
      state[source === 'provider' ? 'reported' : 'estimated'][field] += usage[field];
    }
  }
}

/**
 * 用量来源四态：无用量 unknown、用量不完整 partial、估算 estimated、其余 provider。
 *
 * @param {object|null} usage 本次调用的用量
 * @returns {string} 来源标记
 */
function usageSource(usage) {
  if (!usage) return 'unknown';
  if (usage.incomplete) return 'partial';
  return usage.estimated ? 'estimated' : 'provider';
}

/**
 * 造一条收尾记录：保留原在途记录的全部字段，再覆盖四个收尾字段。
 *
 * 约定：HTTP 码与错误码非法时写成 null 而不是拒绝结算 —— 记录可以"不知道"，
 * 但绝不允许把自由文本（可能含私密内容）写进账本；字段插入顺序固定，
 * 因此同一状态每次序列化出的字节一致（校验和与差分都依赖这一点）。
 *
 * @param {object} row 原在途记录
 * @param {string} status 归一后的收尾状态
 * @param {{usage?: object|null, httpStatus?: number|null, errorCode?: string|null}} result 结算信息
 * @returns {object} 收尾记录
 */
function settleRecord(row, status, result) {
  return { ...row, status, endedAt: Math.max(Date.now(), row.at),
    httpStatus: httpOk(result.httpStatus) ? result.httpStatus : null,
    errorCode: ERROR_CODE.test(result.errorCode || '') ? result.errorCode : null,
    usageSource: usageSource(result.usage) };
}

/** 单局请求账本控制器：在途预留、结算累加、崩溃待核与原子落盘。 */
class RequestLedger {
  /**
   * 用一份已校验的状态接管账本；构造过程本身可能推进 revision。
   *
   * 崩溃恢复约定：若状态里还有 pending（上个进程带着预留的请求死掉了），**绝不退款** ——
   * 那些请求可能已经真的发出并计费。它们被改写成 sent=null／status=unknown 的收尾记录，
   * 同时计入 uncertain 与 unknownUsageRequests，并让 revision 前进一位；
   * 只要配置了 save，storageStatus 就记为 pending：这份"重建出来的不确定"还不是持久凭证，
   * 下一次派发前必须成功落盘。
   *
   * @param {object} state 已通过 valid 校验的账本状态
   * @param {Function|null} [save] 原子写回调（收到状态即落盘）
   */
  constructor(state, save = null) {
    if (!valid(state)) throw failure();
    this.state = structuredClone(state); this.save = save;
    if (this.state.pending.length) {
      // A process died with reserved work. Never refund possibly paid requests.
      for (const row of this.state.pending) this.state.recent.push({ ...row, sent: null, status: 'unknown', endedAt: Math.max(Date.now(), row.at), httpStatus: null, errorCode: null, usageSource: 'unknown' });
      this.state.uncertain += this.state.pending.length; this.state.unknownUsageRequests += this.state.pending.length;
      this.state.pending = []; this.state.recent = this.state.recent.slice(-RECENT_LIMIT); this.state.revision++;
      if (save) this.state.storageStatus = 'pending'; // Recovered uncertainty is not yet a durable receipt.
    }
  }

  /**
   * 把当前状态原子写盘，并据结果更新 storageStatus。
   *
   * 约定：未配置 save 时是纯内存模式（直接返回，不改 storageStatus）；
   * 写成功才把 storageStatus 置为 ready；写失败置 pending 并抛失败关闭错误 ——
   * pending 表示"账本内容只活在内存里"，它不是成功凭证，下一次派发前必须补写成功。
   *
   * @returns {void}
   */
  persist() {
    if (!this.save) return;
    const next = { ...this.state, storageStatus: 'ready' };
    try { this.save(next); this.state.storageStatus = 'ready'; }
    catch (_) { this.state.storageStatus = 'pending'; throw failure(); }
  }

  /**
   * 预留一次请求额度，并**先落盘再派发**。
   *
   * 顺序与幂等约定：先做额度与在途上限检查（超限抛 LLM_GAME_CALL_LIMIT／不可用），
   * 再自增 requests 拿号、入 pending、按需累加 retries／protocolFallbacks，最后强制落盘；
   * 落盘失败时把这条预留结算为 notSent（**不退款**，额度仍被消耗）再抛错，
   * 于是"没发出去"与"发出去了但没记住"永远不会互相冒充。
   * 达到在途上限或号段耗尽同样失败关闭，避免把序号用成非安全整数。
   *
   * @param {{kind?: string, seat?: number, retry?: boolean, protocolFallback?: boolean}} [meta] 调用元信息
   * @param {number} [limit] 本局请求上限，0 表示不限
   * @returns {number} 本次预留的请求号
   */
  begin({ kind, seat, retry, protocolFallback } = {}, limit = 0) {
    if (limit > 0 && this.state.requests >= limit) throw failure('LLM_GAME_CALL_LIMIT');
    if (this.state.pending.length >= PENDING_LIMIT || this.state.requests >= Number.MAX_SAFE_INTEGER) throw failure();
    const id = ++this.state.requests;
    this.state.pending.push(pendingRow(id, kind, seat));
    this.state.revision++;
    if (retry) this.state.retries++;
    if (protocolFallback) this.state.protocolFallbacks++;
    // Persist BEFORE dispatch, even with decision journaling disabled.
    try { this.persist(); } catch (error) { this.settle(id, { status: 'notSent' }); throw error; }
    return id;
  }

  /**
   * 标记该请求已经真的发往模型（只生效一次）。
   *
   * 约定：幂等 —— 重复调用只累加一次 sentRequests；号不存在（已结算或非法）时静默无操作，
   * 因为迟到的派发确认不该反过来污染已经收尾的账。
   *
   * @param {number} id 预留号
   * @returns {void}
   */
  sent(id) {
    const row = this.state.pending.find(item => item.id === id); // 只认仍在途的预留号
    if (row && !row.sent) { row.sent = true; this.state.sentRequests++; }
  }

  /**
   * 结算一次请求：把在途记录改成收尾记录，并按口径累加计数与用量。
   *
   * 口径与幂等约定：
   *   · 号不在 pending 里（重复结算、已被崩溃恢复收走）直接返回，绝不二次计数；
   *   · 未发出（sent 非 true）一律记 notSent，即使调用方传了 success；
   *   · 用量按**字段**分别累加：只有来源是 provider／estimated 的字段才进账，
   *     provider 进 reported、estimated 进 estimated，未知与部分来源一律不计；
   *   · 已发出却没有完整用量时累加 unknownUsageRequests（宁可标不确定，也不当作 0 花费）；
   *   · 落盘失败被吞掉：付费拿到的回答不会因为回执存不下而被丢弃，
   *     但 storageStatus 会停在 pending，下一次派发前必须补写成功。
   *
   * @param {number} id 预留号
   * @param {{status?: string, usage?: object|null, httpStatus?: number|null, errorCode?: string|null}} [result] 结算信息
   * @returns {void}
   */
  settle(id, { status = 'failed', usage = null, httpStatus = null, errorCode = null } = {}) {
    const index = this.state.pending.findIndex(row => row.id === id); // 只认仍在途的预留号
    if (index < 0) return;
    const [row] = this.state.pending.splice(index, 1);
    status = settleStatus(row.sent, status);
    this.state[counterKey(status)]++; this.state.revision++;
    addUsage(this.state, usage);
    if (usageUnknown(row.sent, usage)) this.state.unknownUsageRequests++;
    this.state.recent.push(settleRecord(row, status, { usage, httpStatus, errorCode }));
    this.state.recent = this.state.recent.slice(-RECENT_LIMIT);
    // A paid answer remains usable when its receipt cannot be saved. Next dispatch
    // must successfully save ALL outstanding state; never discard/repeat that answer.
    try { this.persist(); } catch (_) { /* storageStatus=pending is explicit, not a success certificate */ }
  }
}

/** 多局账本仓库：按局 id 的 SHA-256 分文件、原子写、有界缓存与失败关闭。 */
class RequestLedgerStore {
  /**
   * @param {string} root 账本目录（每局一个 `<sha256(gameId)>.json`）
   * @param {{io?: object, cacheLimit?: number, deviceLedger?: object|null}} [options] 注入的 IO／缓存上限／设备级账本
   */
  constructor(root, { io = fs, cacheLimit = 256, deviceLedger = null } = {}) {
    this.root = root; this.io = io; this.ledgers = new Map();
    this.deviceLedger = deviceLedger;
    this.cacheLimit = count(cacheLimit) && cacheLimit > 0 ? Math.min(cacheLimit, 1024) : 256;
  }

  /**
   * 缓存淘汰：超出上限时按插入顺序删最老的控制器。
   *
   * 约定：正在处理中的（有 pending）与"回执没存成功"（storageStatus=pending）的控制器
   * **绝不淘汰** —— 丢掉它们等于丢掉可能已经花掉的钱的记录。因此 Map 实际大小可能超过上限，
   * 这是有意为之：宁可多占一点内存，也不丢账。
   *
   * @param {string} keep 本次访问的局 id（刚被移到最近位置，不删它）
   * @returns {void}
   */
  trim(keep) {
    for (const [id, ledger] of this.ledgers) {
      if (this.ledgers.size <= this.cacheLimit) break;
      // Never detach active controllers or drop a receipt that failed to save.
      if (id !== keep && !ledger.state.pending.length && ledger.state.storageStatus !== 'pending') this.ledgers.delete(id);
    }
  }

  /**
   * 局 id → 文件路径：只落 SHA-256，文件名里不出现任何可识别对局身份的字面量。
   *
   * @param {string} id 局 id
   * @returns {string} 账本文件绝对路径
   */
  file(id) { return path.join(this.root, `${sha(String(id))}.json`); }

  /**
   * 解析单个候选文件并校验作用域与完整性；文件不存在返回 null，其余异常一律失败关闭。
   *
   * 约定：作用域必须等于本局 id 的 SHA-256，结构必须通过 valid，校验和必须等于
   * 状态 JSON 的 SHA-256 —— 三者缺一即判损坏（哪怕它是一份"合法 JSON"）。
   * 只有 ENOENT（还没写过）算"没有账本"，其余读失败（权限、IO）都不得当作空账本，
   * 否则一次读失败就能把已经花掉的额度重置。
   *
   * @param {string} target 候选文件绝对路径
   * @param {string} scope 期望的作用域摘要
   * @returns {object|null} 校验通过的账本状态；不存在返回 null
   */
  readCandidate(target, scope) {
    let raw;
    try { raw = this.io.readFileSync(target, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw failure(); }
    let record; try { if (raw.length > MAX_FILE_BYTES) throw failure(); record = JSON.parse(raw); } catch (_) { throw failure(); }
    if (record.scope !== scope || !valid(record.state) || record.checksum !== sha(JSON.stringify(record.state))) throw failure();
    return record.state;
  }

  /**
   * 读取单局账本；不存在返回 null。
   *
   * 两个候选依次尝试：原子写目标 `<file>` 与中断残留的 `<file>.pending`，
   * 取 revision 更大的那份 —— revision 更高代表进度更新，崩溃不会让账本回退，
   * 也绝不把两份状态做字段合并（合并会造出一份现实中从未存在过的账）。
   *
   * @param {string} id 局 id
   * @returns {object|null} 账本状态；不存在返回 null
   */
  read(id) {
    const file = this.file(id); let chosen = null;
    // 逐个候选解析；只按 revision 比较，不做字段合并
    for (const target of [file, `${file}.pending`]) {
      const candidate = this.readCandidate(target, sha(String(id)));
      if (candidate && (!chosen || candidate.revision > chosen.revision)) chosen = candidate;
    }
    return chosen;
  }

  /**
   * 原子写一局账本：先写 0600 权限的 `<file>.pending`、fsync、关闭，再 rename 覆盖正本。
   *
   * 约定：任何一步失败都抛失败关闭错误，并在 finally 里关掉已打开的 fd（**不删** .pending，
   * 保留"可能已付费"的证据，供下次恢复时按 revision 择优）。rename 是唯一的可见性切换点，
   * 因此读者要么看到旧正本，要么看到完整新正本，不会读到半截 JSON；
   * 关闭失败不覆盖原始错误，也不影响已写下的内容。
   *
   * @param {string} id 局 id
   * @param {object} state 待写入的账本状态
   * @returns {void}
   */
  write(id, state) {
    const file = this.file(id), pending = `${file}.pending`; let fd;
    try {
      this.io.mkdirSync(this.root, { recursive: true });
      fd = this.io.openSync(pending, 'w', 0o600);
      this.io.writeFileSync(fd, JSON.stringify({ scope: sha(String(id)), state, checksum: sha(JSON.stringify(state)) }));
      this.io.fsyncSync(fd); this.io.closeSync(fd); fd = undefined;
      this.io.renameSync(pending, file);
    } catch (_) { throw failure(); } finally { if (fd !== undefined) { try { this.io.closeSync(fd); } catch (_) { /* Preserve pending evidence. */ } } }
  }

  /**
   * 取（或建立）一局账本控制器，并把它同步回 `game.llmStats.requestLedger`。
   *
   * 选取口径：同进程内已存在的控制器优先（在途请求必须继续由同一个控制器收尾，
   * 否则会出现两份各自计数的账）；否则比较磁盘正本与对局快照，取 revision 更大者作为种子，
   * 相等时用磁盘（磁盘是持久凭证）。快照存在但结构非法则失败关闭，不拿脏快照当种子。
   * 取用后把该局移到 Map 末尾（最近使用），再按上限淘汰。
   *
   * @param {object} game 对局对象（需要 id 与 llmStats）
   * @returns {RequestLedger} 该局的账本控制器
   */
  forGame(game) {
    let ledger = this.ledgers.get(game.id);
    if (!ledger) {
      const saved = this.read(game.id);
      const snapshot = game.llmStats.requestLedger;
      if (snapshot && !valid(snapshot)) throw failure();
      const seed = saved && (!snapshot || saved.revision >= snapshot.revision) ? saved : snapshot || initial(game.llmStats);
      ledger = new RequestLedger(seed, state => this.write(game.id, state)); // 落盘回调：把状态原子写回本局文件
      this.ledgers.set(game.id, ledger);
    }
    this.ledgers.delete(game.id); this.ledgers.set(game.id, ledger); this.trim(game.id);
    game.llmStats.requestLedger = ledger.state; return ledger;
  }
}

/**
 * 取一局账本：有仓库就用仓库（多局共享目录、可跨进程恢复），否则用挂在 game 上的内存账本。
 *
 * 约定：内存模式把控制器挂在 `game._requestLedger` 上，同一局重复调用拿到同一个控制器
 * （在途请求不会被拆到两份账里）；两种模式都把最新状态同步回
 * `game.llmStats.requestLedger`，供视图与签名使用。挂载在 game 上的字段不属于状态本身，
 * 因此不参与持久化与校验。
 *
 * @param {object} game 对局对象
 * @param {object|null} [store] 账本仓库；缺省走内存模式
 * @returns {RequestLedger} 该局账本控制器
 */
function forGame(game, store = null) {
  if (store) return store.forGame(game);
  if (!game._requestLedger) game._requestLedger = new RequestLedger(game.llmStats.requestLedger || initial(game.llmStats));
  game.llmStats.requestLedger = game._requestLedger.state; return game._requestLedger;
}

/**
 * 给 LLM 调用方造一份记账句柄（begin／sent／settle），把物理调用与账本绑定。
 *
 * 约定：
 *   · begin 先检查对局是否已因账本不可用而暂停（暂停后不得再产生任何外呼），
 *     再把 kind 固定进元信息、用本局上限做额度检查；额度耗尽会先终止对局（call_budget），
 *     再把错误抛给调用方 —— "额度用尽"必须在调用栈之外也可见，否则后台任务会一直重试。
 *   · sent／settle 每次都重新取控制器，因此进程内重建的对局仍落在同一个账本上。
 *   · settle 之后额外把这次结算镜像给设备级账本（跨局成本视图）；设备账本异常一律吞掉，
 *     因为它只是展示层，不能反过来影响本局记账结果。
 *
 * @param {object} game 对局对象
 * @param {object} config LLM 配置（读 maxCallsPerGame 与 model）
 * @param {object|null} store 账本仓库
 * @param {string} kind 请求类别（decision／reflection／lesson／coach）
 * @returns {{begin: Function, sent: Function, settle: Function}} 记账句柄
 */
function accountingFor(game, config, store, kind) {
  return {
    /** 预留额度：已暂停或超限时失败关闭，成功返回预留号 */
    begin(meta) {
      try {
        if (game.paused?.code === 'LLM_LEDGER_UNAVAILABLE') throw failure();
        return forGame(game, store).begin({ ...meta, kind }, Number(config.maxCallsPerGame) || 0);
      }
      catch (error) {
        if (error.code === 'LLM_GAME_CALL_LIMIT') game.terminate(error.message, 'call_budget');
        throw error;
      }
    },
    /** 派发确认：把预留号标记为已发出（幂等，重复调用只计一次） */
    sent(id) { forGame(game, store).sent(id); },
    /** 结算：先记本局账，再把结果镜像给设备级账本（镜像失败不影响本局结果） */
    settle(id, result) {
      forGame(game, store).settle(id, result);
      try {
        store?.deviceLedger?.getLedger?.()?.recordExternalSettlement({
          category: kind,
          model: config.model,
          inMatch: true,
          gameId: game.id,
          status: result?.status,
          usage: result?.usage,
          httpStatus: result?.httpStatus,
          errorCode: result?.errorCode,
        });
      } catch (_) {}
    },
  };
}
module.exports = { RequestLedger, RequestLedgerStore, forGame, accountingFor, initial, valid, RECENT_LIMIT, failure };
