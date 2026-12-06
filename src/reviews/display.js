'use strict';
// Read-only projection. An old rule review can be reformatted from its saved facts, never replayed or overwritten.
const { Game } = require('../engine/game/game');
const { ROLES } = require('../engine/rules/roles');
const { reviewFacts } = require('../engine/resolution/review');
const { ruleDisplayTexts } = require('../ai/agent/persona/coach');

/**
 * 展示文案字段的长度判据：只接受字符串，且长度不超过 32000 字符。
 * 约定：不 trim、不做类型转换 —— 纯空白串在这一步仍算"有值"，是否采纳由调用点自己决定；
 * 上限是为了挡住被污染的存档把整页拖垮，而不是内容质量判断。
 * @param {unknown} value 待判定的值
 * @returns {boolean} 是否为可用的文案字符串
 */
const validText = value => typeof value === 'string' && value.length <= 32000;

/**
 * 座位清单校验：每名玩家必须有 1–128 的整数座位、座位互不重复、角色在 ROLES 里有定义。
 * 约定：只要有一条不合规就整份判废（返回 null），不做"剔除坏玩家后继续"的修补 ——
 * 少一个座位就会让重排出的记录与当时的事实不符。
 * @param {Array<object>} players 存档里的玩家数组
 * @returns {Set<number>|null} 合规时返回座位集合；任一条不合规返回 null
 */
function validSeats(players) {
  const seats = new Set();
  for (const p of players) {
    if (!p || !Number.isInteger(p.seat) || p.seat < 1 || p.seat > 128 || seats.has(p.seat) || !ROLES[p.role]) return null;
    seats.add(p.seat);
  }
  return seats;
}

/**
 * 事件数组校验：每条事件必须是有非空字符串 type、非负整数 day 的对象，data 若存在必须是普通对象。
 * 约定：只判定"能不能用来重排"，不修正、不过滤坏事件 —— 有一条不合规整份快照即不可用，
 * 因为静默跳过坏事件会重排出一份"看起来对、其实缺了一环"的记录。
 * @param {Array<object>} events 存档里的事件数组
 * @returns {boolean} 是否全部合规
 */
function eventsValid(events) {
  // 逐条核对：坏事件被跳过会让重排出的记录与当时事实不符，所以宁可整份不可用
  return !events.some(e => !e || typeof e.type !== 'string' || !Number.isInteger(e.day) || e.day < 0 || e.data != null && (typeof e.data !== 'object' || Array.isArray(e.data)));
}

/**
 * 把存档快照包装成只读的"对局替身"，供规则文案重排使用。
 * 约定：入参必须是对局已结束、玩家与事件都合规的存档，否则返回 null（宁可不展示，也不基于半份事实重排）；
 * 替身只补两样东西：按座位查人的 player（查不到给 null，不抛错）与借用原型上的两个纯函数分类器
 * categoryOf/factionOf；其余字段原样展开，因此重排过程**不会**改动存档对象本身。
 * @param {object|undefined} source 存档里的对局对象
 * @param {Array<object>|undefined} events 事件数组（通常就是 source.events）
 * @returns {object|null} 可用的对局替身；不合格 null
 */
function snapshot(source, events) {
  if (source?.finished !== true || !Array.isArray(source.players) || !source.players.length || !Array.isArray(events)) return null;
  if (!validSeats(source.players)) return null;
  if (!eventsValid(events)) return null;
  // 组装替身：player 按座位查人，categoryOf/factionOf 直接借原型上的纯函数，crush 缺省为空对象
  const game = { ...source, events, player: seat => source.players.find(p => p.seat === seat) || null,
    categoryOf: Game.prototype.categoryOf, factionOf: Game.prototype.factionOf, crush: source.crush || {} };
  return game;
}

/**
 * 判定一条评审记录是否具备投影资格：必须是对象，且状态在 running/done/error 白名单内。
 * 约定：不合格返回 null 由调用方原样透传，而不是抛错 —— 投影是读路径，坏记录只该"看不见"，
 * 不该让整个列表接口失败；白名单以外的状态（含未来的新状态）一律不投影。
 * @param {unknown} review 评审记录
 * @returns {string|null} 合规的状态字面值；不合格 null
 */
function projectableStatus(review) {
  if (!review || typeof review !== 'object') return null;
  return ['running', 'done', 'error'].includes(review.status) ? review.status : null;
}

/**
 * 白名单取值：值不在 allowed 里（含 null/undefined/类型不符）一律回落 null。
 * 约定：不外泄未知取值，也不做大小写或近义归一 —— 展示层只认写入端写下的字面值。
 * @param {unknown} value 原值
 * @param {string[]} allowed 允许的字面值清单
 * @returns {string|null} 允许的值，或 null
 */
function pickEnum(value, allowed) {
  return allowed.includes(value) ? value : null;
}

/**
 * 内容语言归一：只认 en-US，其余（含缺失、空串）一律 zh-CN。
 * @param {unknown} value 记录上写的语言
 * @param {unknown} fallback 记录没写时的回落来源（对局语言）
 * @returns {'en-US'|'zh-CN'} 归一后的语言
 */
function normalizeLocale(value, fallback) {
  return (value || fallback) === 'en-US' ? 'en-US' : 'zh-CN';
}

/**
 * 构造展示投影的固定骨架：逐字段规范化，未通过判据的字段回落为 null 或空串。
 * 约定：返回的是**新对象**（只读投影），不挂载任何引擎方法、不修改入参记录；
 * 字段名与取值口径是展示层契约的一部分，非法/缺失一律显式给 null 或空串，不省略键。
 * @param {object} review 评审记录
 * @param {object|undefined} game 对局（只用于取回落语言）
 * @returns {object} 投影骨架
 */
function reviewSkeleton(review, game) {
  return {
    status: review.status,
    mode: pickEnum(review.mode, ['rule', 'ai']),
    text: validText(review.text) ? review.text : '',
    seat: Number.isInteger(review.seat) ? review.seat : null,
    at: Number.isFinite(review.at) ? review.at : null,
    contentLocale: normalizeLocale(review.contentLocale, game?.contentLocale),
    fallbackReason: validText(review.fallbackReason) ? review.fallbackReason : null,
    fallbackReasonCode: pickEnum(review.fallbackReasonCode, ['mock', 'provider']),
    displayTexts: null,
  };
}

/**
 * 已落盘状态归一：只有 pending/failed/recovery 需要透出，其余（含缺失、未知值）按已保存 saved 处理。
 * @param {unknown} value 调用方传入的 persistence
 * @returns {string} 归一后的状态字面值
 */
function persistenceOf(value) {
  return ['pending', 'failed', 'recovery'].includes(value) ? value : 'saved';
}

/**
 * 采纳记录里已保存的展示文案：按语言逐个收下非空字符串（纯空白视为没有）。
 * 约定：不覆盖、不改写、不翻译文案内容；返回新对象，调用方后续只往里补缺的语言。
 * @param {object} review 评审记录
 * @returns {Record<string, string>} 已采纳的文案（可能为空对象）
 */
function savedTexts(review) {
  const copy = {};
  // 逐个语言采纳：只有非空字符串才算"有"，纯空白等同没有（避免把一串空格当成译文展示）
  for (const locale of ['zh-CN', 'en-US']) if (validText(review.displayTexts?.[locale]) && review.displayTexts[locale].trim()) copy[locale] = review.displayTexts[locale];
  return copy;
}

/**
 * 用保存的事实重建规则文案，并把缺失的语言补进 copy。
 * 约定：全过程只读 —— 不重放对局、不写回存档、不改事件，只按存档里的事实重新排版一次；
 * 快照不可用（未结束／座位或事件不合规）或该座位查不到评审事实时返回 false，由调用方标记
 * "展示不可用"，而不是编一份文案出来。已有保存文案的语言不覆盖（当时保存的比重新推导更可信）。
 * @param {object|undefined} game 对局
 * @param {Array<object>|undefined} events 事件数组
 * @param {number|null} seat 评审座位
 * @param {Record<string, string>} copy 已采纳文案（本函数就地补缺）
 * @returns {boolean} 是否真的重建出了文案
 */
function rebuildRuleTexts(game, events, seat, copy) {
  const saved = snapshot(game, events);
  const facts = saved && saved.player(seat) && reviewFacts(saved, seat);
  if (!facts) return false;
  const rebuilt = ruleDisplayTexts(facts, saved);
  // 逐个语言补缺：已保存文案的语言原样保留，只补没有的那一种
  for (const locale of ['zh-CN', 'en-US']) if (!copy[locale]) copy[locale] = rebuilt[locale];
  return true;
}

/**
 * 规则文案的兜底补齐：优先用保存的事实重建；重建不出、或重建过程抛错，就把投影标记为"展示不可用"。
 * 约定：任何异常都在这里收敛（读路径不因单条旧记录整体失败），不外抛、不写日志；
 * 只置 displayUnavailable 让前端显示"无法还原"，而不是留空白或伪造一份文案。
 * @param {object} out 投影骨架（就地补 displayOrigin／displayUnavailable）
 * @param {object|undefined} game 对局
 * @param {Array<object>|undefined} events 事件数组
 * @param {Record<string, string>} copy 已采纳文案
 */
function fillFromSavedFacts(out, game, events, copy) {
  try {
    if (rebuildRuleTexts(game, events, out.seat, copy)) out.displayOrigin = 'saved-facts';
    else out.displayUnavailable = true;
  } catch (_) {
    // 旧记录叠加引擎异常：按"展示不可用"处理，不改状态、不阻断其它记录
    out.displayUnavailable = true;
  }
}

/**
 * 收尾：写回展示文案（一种语言都没有时显式置 null）并补 mock 回落原因码。
 * 约定：只补不覆盖 —— 记录自己带的 fallbackReasonCode 优先，mock 只在它缺失时才补上。
 * @param {object} out 投影骨架（就地收尾）
 * @param {Record<string, string>} copy 最终文案
 * @param {boolean} mock 是否 mock 模式（只影响回落原因码）
 */
function finalizeProjection(out, copy, mock) {
  out.displayTexts = Object.keys(copy).length ? copy : null;
  if (!out.fallbackReasonCode && mock) out.fallbackReasonCode = 'mock';
}

/**
 * 构造投影的初始形态：骨架 → 已保存的展示文案副本 → 落盘状态。
 * 约定：三步顺序与展示契约一致（骨架先定型，displayCopy 只在记录真的带了该字段时才出现，
 * persistence 只对已完成状态透出）；全部就地写在新对象上，不触碰入参记录。
 * @param {object} review 评审记录
 * @param {object|undefined} game 对局
 * @param {unknown} persistence 调用方传入的落盘状态
 * @returns {object} 投影骨架（含可选的 displayCopy／persistence）
 */
function buildProjection(review, game, persistence) {
  const out = reviewSkeleton(review, game);
  if (review.displayCopy != null) out.displayCopy = require('./display-copy').normalize(review.displayCopy);
  if (out.status === 'done') out.persistence = persistenceOf(persistence);
  return out;
}

/**
 * 规则点评分支：先收下记录里已保存的两种语言文案，缺哪一种才去按保存的事实重建，最后统一收尾。
 * 约定：只读、不改记录；重建不出（或重建抛错）时由 `fillFromSavedFacts` 标记展示不可用，
 * 本函数不因此提前返回 —— 收尾必须照常执行（否则 displayTexts 会漏写、mock 原因码也补不上）。
 * @param {object} out 投影骨架（就地补 displayOrigin／displayUnavailable／displayTexts／fallbackReasonCode）
 * @param {object} review 评审记录
 * @param {{game?: object, events?: Array<object>, mock?: boolean}} opts 对局、事件与 mock 标记
 * @returns {object} 收尾后的投影
 */
function withRuleTexts(out, review, opts) {
  const copy = savedTexts(review);
  if (!copy['en-US'] || !copy['zh-CN']) fillFromSavedFacts(out, opts.game, opts.events, copy);
  finalizeProjection(out, copy, opts.mock);
  return out;
}

/**
 * 把一条评审记录投影成前端可用的只读视图（展示层唯一出口）。
 *
 * 约定：
 *   · 只读 —— 不重放对局、不写回存档、不覆盖记录；同一个输入任何时候投影出同一个结果（幂等）。
 *   · 坏记录不抛错：记录不是对象、状态不在白名单内时返回 null，由调用方决定怎么显示。
 *   · 字段口径固定：非法/缺失一律显式 null 或空串，不外泄未知取值（见 `reviewSkeleton`）。
 *   · 规则文案优先用记录里已保存的两种语言；缺哪一种才去按保存的事实重建，重建不出则置
 *     displayUnavailable，绝不编造文案；重建过程抛错同样收敛为"展示不可用"。
 *   · mock 只在记录自身没有回落原因码时补 'mock'，不覆盖已有原因。
 *   · 非"规则且已完成"的记录在此就返回骨架（running/error/AI 点评不补文案），不进入重建路径。
 *
 * @param {object} review 评审记录（存档或运行中的一条）
 * @param {{game?: object, events?: Array<object>, mock?: boolean, persistence?: string}} [opts] 对局、事件（默认取对局上的）、mock 标记、落盘状态
 * @returns {object|null} 只读投影；记录不合格 null
 */
function projectReview(review, { game, events = game?.events, mock = false, persistence = 'saved' } = {}) {
  if (!projectableStatus(review)) return null;
  const out = buildProjection(review, game, persistence);
  if (out.mode !== 'rule' || out.status !== 'done') return out;
  return withRuleTexts(out, review, { game, events, mock });
}

module.exports = { projectReview, snapshot };
