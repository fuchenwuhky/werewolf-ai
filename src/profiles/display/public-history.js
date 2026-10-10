'use strict';
const crypto = require('node:crypto');
const { EVENT_VISIBILITY } = require('../../engine/rules/visibility');
const { ROLES } = require('../../engine/rules/roles');
const { renderEvent } = require('../../engine/render/render');
const Locale = require('../../../web/shared/game-locale');
const Content = require('../../../web/shared/content-locale');

/** 数值门槛：只接受 0–1000000 的有限数。上限是给脏存档设的护栏，超限按"不可读"丢弃，不截断也不修正 */
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000000;
/** 座位号门槛：只接受 0–128 的整数。0 是合法值（表示"无座位"），是否允许取 0 由各调用点自行判定 */
const seat = value => Number.isInteger(value) && value >= 0 && value <= 128;
/** 文本兜底：非字符串一律当空串，避免 undefined 或对象被渲染进展示层 */
const text = value => typeof value === 'string' ? value : '';
/** 有条件复制：校验器通过才把 from[key] 写进 to[key]，不通过则整个键不写，绝不写入半成品 */
const field = (to, from, key, check) => { if (check(from[key])) to[key] = from[key]; };
/**
 * 列表投影：只有数组且长度不超过 128 才逐项投影，否则整体视为不可读并返回空数组。
 * 回调返回假值的条目会被丢弃，所以返回数组可能短于入参；调用方用长度比对来识别"读不全"。
 */
const list = (value, map) => Array.isArray(value) && value.length <= 128 ? value.map(map).filter(Boolean) : [];
/**
 * 计票表投影：键必须是 1–3 位数字串且是合法座位，值必须是合法票数，最多保留 128 项。
 * 非对象入参按空表处理；越界与非法条目一律丢弃且不抛错，残缺由调用方另行标记，绝不补 0 或重算。
 */
const tally = value => Object.fromEntries(Object.entries(value || {})
  // 过滤回调：键与值都合法才保留，其余整条丢弃（不修正、不补默认值）
  .filter(([key, n]) => /^\d{1,3}$/.test(key) && seat(+key) && number(n))
  .slice(0, 128));

/**
 * 判定事件是否属于"公开历史"：只有对全体可见、既不属于私密/上帝视角、也不属于狼人夜间频道的事件才放行。
 * 纯判定函数：不读取也不修改事件本体，不产生副作用；入参缺失或类型异常时一律判为不可公开（失败即隐藏）。
 *
 * @param {object} e 引擎事件
 * @returns {boolean} 可进入公开历史返回 true，否则 false
 */
function isPublicHistoryEvent(e) {
  if (!isGloballyVisible(e)) return false;
  if (isWolfChannelSpeech(e)) return false;
  return !isWolfOnlySystem(systemCodeOf(e));
}

/**
 * 判定事件的基础可见性：必须有事件对象、visibleTo 为 'all'、type 为字符串，
 * 且该 type 的可见性登记不是 private/god。任一条不成立即不可公开，不做例外放行。
 *
 * @param {object} e 引擎事件
 * @returns {boolean} 基础可见返回 true
 */
function isGloballyVisible(e) {
  return !!e && e.visibleTo === 'all' && typeof e.type === 'string' && !['private', 'god'].includes(EVENT_VISIBILITY[e.type]);
}

/**
 * 判定是否为狼人频道发言：仅当类型是 speech 且 data.context 为 'wolf' 时成立。
 * 狼人夜谈属于私密信息，任何情况下都不得进入公开历史。
 *
 * @param {object} e 引擎事件
 * @returns {boolean} 是狼人频道发言返回 true
 */
function isWolfChannelSpeech(e) {
  return e.type === 'speech' && e.data?.context === 'wolf';
}

/**
 * 取系统事件的规范化 code：优先用事件自带 code，缺失时回退到旧存档文本的本地化解析结果。
 * 非 system 类型固定返回 null（旧文本解析可能得到 undefined，调用方按"不是狼人专属"处理）。
 *
 * @param {object} e 引擎事件
 * @returns {string|null|undefined} 规范化 code；无法识别时返回 null/undefined
 */
function systemCodeOf(e) {
  return e.type === 'system' ? e.data?.code || Locale.legacySystem(text(e.text))?.code : null;
}

/**
 * 判定是否为狼人专属系统事件（夜谈、跳过、额外轮）。这类事件即使对全体可见也不能进入公开历史。
 *
 * @param {string|null|undefined} system 规范化 code
 * @returns {boolean} 属于狼人专属返回 true
 */
function isWolfOnlySystem(system) {
  return ['wolf_discussion', 'wolf_skip', 'wolf_extra_round'].includes(system);
}

/**
 * 把一条引擎事件投影成展示用的安全事件对象与"是否可结构化"标记。
 * 只复制展示必需字段：绝不整对象拷贝 data，也绝不带上玩家角色、记忆或令牌；
 * 无法识别的类型返回 structured=false 且 data 为空对象，由调用方决定是否回退到原文。
 *
 * @param {object} e 引擎事件
 * @param {object} source 对局来源（用于判断是否公开死因）
 * @returns {{event: object, structured: boolean}} 投影结果；event.data 是新建的副本
 */
function displayEvent(e, source) {
  const raw = e.data && typeof e.data === 'object' ? e.data : {}, d = {};
  const structured = fillEventData(e, raw, d, source);
  return { event: { type: e.type, day: number(e.day) ? e.day : 0, phase: text(e.phase),
    actor: seat(e.actor) && e.actor > 0 ? e.actor : null, text: text(e.text), data: d }, structured };
}

/**
 * 按事件类型把字段写进目标副本，并返回该类型是否可结构化。
 * 未登记的类型返回 false（等同于旧实现的 default 分支）；写入顺序与登记顺序一致，保证副本字段顺序稳定。
 *
 * @param {object} e 引擎事件
 * @param {object} raw 事件原始 data（已确认为对象）
 * @param {object} d 投影目标副本（由本函数填充）
 * @param {object} source 对局来源
 * @returns {boolean} 可结构化返回 true
 */
function fillEventData(e, raw, d, source) {
  const build = EVENT_DATA_BUILDERS.get(e.type);
  if (!build) return false;
  return build(d, raw, e, source);
}

/**
 * 事件类型 → 字段投影器。每个投影器只做"校验后复制"，不改动入参、不抛异常、不补默认值；
 * 未登记的类型视为不可结构化。
 */
const EVENT_DATA_BUILDERS = new Map([
  ['phase', phaseData],
  ['night_step', nightStepData],
  ['speech', speechData],
  ['system', systemData],
  ['deaths', deathsData],
  ['role_reveal', roleRevealData],
  ['sheriff_run', sheriffRunData],
  ['withdraw', emptyData],
  ['sheriff_none', emptyData],
  ['ai_status', emptyData],
  ['sheriff_elected', sheriffElectedData],
  ['badge_pass', badgePassData],
  ['direction', directionData],
  ['vote_reveal', voteRevealData],
  ['vote_progress', voteProgressData],
  ['claim', claimData],
  ['idiot_save', idiotSaveData],
  ['duel', shotData],
  ['explode', shotData],
  ['shoot', shotData],
  ['game_over', gameOverData],
  ['game_paused', gamePausedData],
]);

/**
 * phase 事件：标题与阶段码各自独立校验，有任一可用即算可结构化；两样都不可读时整体降级。
 * 计票数只在合法时附带，且只带 count 一个字段。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function phaseData(d, raw) {
  // 标题只接受字符串，其他类型整条丢弃
  field(d, raw, 'title', v => typeof v === 'string');
  // 阶段码限定在已知枚举内，未知码不展示
  field(d, raw, 'code', v => ['setup', 'night', 'dawn', 'sheriff', 'speech', 'vote', 'pk', 'over'].includes(v));
  if (number(raw.params?.count)) d.params = { count: raw.params.count };
  return !!d.title || !!d.code;
}

/**
 * night_step 事件：步骤键、标签、序号、总数四项各自校验；四项齐全才算可结构化。
 * 序号与总数都按数值门槛判定，缺一项即整体降级为不可结构化。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function nightStepData(d, raw) {
  // 步骤键必须是本地化表认得的夜晚步骤
  field(d, raw, 'step', v => Object.hasOwn(Locale.NIGHT_EN, v));
  // 步骤标签只接受字符串
  field(d, raw, 'label', v => typeof v === 'string');
  // 当前步骤序号
  field(d, raw, 'index', number);
  // 步骤总数
  field(d, raw, 'total', number);
  return !!d.step && number(d.index) && number(d.total);
}

/**
 * speech 事件：正文原样保留（非字符串落成空串），上下文限定为白天/警长/加时/遗言。
 * 只有原始正文是字符串且上下文不是狼人频道时才算可结构化，否则交给原文回退。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function speechData(d, raw) {
  d.text = text(raw.text);
  // 发言上下文限定在已知枚举内，未知上下文不展示
  field(d, raw, 'context', v => ['day', 'sheriff', 'pk', 'lastwords'].includes(v));
  return typeof raw.text === 'string' && raw.context !== 'wolf';
}

/**
 * system 事件：只有本地化表认得的 code 才投影参数，认不出的旧事件留给 legacy 文本回退。
 * 参数副本是新建对象：数值参数逐个校验，座位数组逐项校验并截断到 128 项，角色必须是已知角色键或已知角色名。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @param {object} e 引擎事件（用于 legacy 文本回退）
 * @returns {boolean} 可结构化返回 true
 */
function systemData(d, raw, e) {
  if (Object.hasOwn(Locale.SYSTEM_EN, raw.code)) {
    d.code = raw.code;
    const p = raw.params || {}, safe = {};
    // 逐个数值参数：只有合法的 round/total/seat/target/start 才写入副本
    for (const key of ['round', 'total', 'seat', 'target', 'start']) field(safe, p, key, number);
    // 座位数组：逐项校验后截断到 128 项，脏项直接丢弃
    if (Array.isArray(p.seats)) safe.seats = p.seats.filter(seat).slice(0, 128);
    if (typeof p.role === 'string') {
      // 角色必须是已知角色键或已知角色名，其余一律不写入
      if (Object.hasOwn(ROLES, p.role) || Object.values(ROLES).some(r => r.name === p.role)) safe.role = p.role;
    }
    d.params = safe;
  }
  return !!d.code || !!Locale.legacySystem(e.text || '');
}

/**
 * deaths 事件：座位号必留；死因只在本局开启 revealOnDeath 且死因在本地化表内时才附带。
 * 座位非法的条目整条丢弃（不猜测、不补位）；是否可结构化只看原始 deaths 是不是数组。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @param {object} e 引擎事件（本投影器不使用，保留统一签名）
 * @param {object} source 对局来源（读取 revealOnDeath 规则）
 * @returns {boolean} 可结构化返回 true
 */
function deathsData(d, raw, e, source) {
  // 逐条投影死者：座位非法的条目整条丢弃，绝不猜测或补位
  d.deaths = list(raw.deaths, value => seat(value?.seat) && value.seat ? {
    seat: value.seat,
    ...(source.rules?.revealOnDeath === true && Object.hasOwn(Locale.CAUSE_EN, value.cause) ? { cause: value.cause } : {}),
  } : null);
  return Array.isArray(raw.deaths);
}

/**
 * role_reveal 事件：座位号与角色键都必须是已知值，缺一即不可结构化。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function roleRevealData(d, raw) {
  // 座位号
  field(d, raw, 'seat', seat);
  // 角色必须是已知角色键
  field(d, raw, 'role', v => Object.hasOwn(ROLES, v));
  return !!d.seat && !!d.role;
}

/**
 * sheriff_run 事件：参选标记必须是布尔值才算可结构化，非布尔按不可读处理。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function sheriffRunData(d, raw) {
  // 参选标记只接受布尔值
  field(d, raw, 'run', v => typeof v === 'boolean');
  return typeof d.run === 'boolean';
}

/**
 * withdraw／sheriff_none／ai_status 事件：没有任何需要投影的字段，但本身属于可展示事件。
 * 因此固定返回可结构化，且不写入任何字段。
 *
 * @returns {boolean} 恒为 true
 */
function emptyData() {
  return true;
}

/**
 * sheriff_elected 事件：座位号可选，事件自带的 actor 也可作为当选依据；两者皆无才不可结构化。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @param {object} e 引擎事件（actor 作为兜底依据）
 * @returns {boolean} 可结构化返回 true
 */
function sheriffElectedData(d, raw, e) {
  // 当选座位号（可选，缺失时靠 actor 兜底）
  field(d, raw, 'seat', seat);
  return !!(d.seat || e.actor);
}

/**
 * badge_pass 事件：只有接收方座位号合法才算可结构化。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function badgePassData(d, raw) {
  // 警徽移交目标座位号
  field(d, raw, 'to', seat);
  return seat(d.to);
}

/**
 * direction 事件：发起者、起始座位、方向三者齐全才算可结构化；方向限定为顺/逆时针。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function directionData(d, raw) {
  // 发起者座位号
  field(d, raw, 'by', seat);
  // 起始座位号
  field(d, raw, 'startSeat', seat);
  // 方向限定为顺时针/逆时针
  field(d, raw, 'direction', v => ['cw', 'ccw'].includes(v));
  return !!d.by && !!d.startSeat && !!d.direction;
}

/**
 * vote_reveal 事件：逐座位票与汇总票都按"能读多少读多少"投影，读不全时置标记位交给展示层提示。
 * 缺失的权重与总票数一律不猜、不重算，残缺旧存档仍保持可读。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 恒为 true（投票明细残缺也算可结构化）
 */
function voteRevealData(d, raw) {
  // 逐张选票：座位或目标非法即整张丢弃；权重合法才附带
  d.votes = list(raw.votes, v => seat(v?.seat) && v.seat && seat(v.target)
    ? { seat: v.seat, target: v.target, ...(number(v.weight) ? { weight: v.weight } : {}) } : null);
  d.tally = tally(raw.tally);
  d.curseBonus = tally(raw.curseBonus);
  d.ballotsMissing = ballotsMissing(raw, d.votes);
  d.totalsMissing = totalsMissing(raw, d.votes, d.tally);
  // 逐张检查权重是否可读；任一缺失即视为整份记录不完整
  d.incomplete = d.ballotsMissing || d.totalsMissing || d.votes.some(v => !number(v.weight));
  // 旧存档的残缺投票仍可展示，但缺失的权重与总票数一律不猜、不重算
  return true;
}

/**
 * 判定逐座位选票是否被完整记录：原始 votes 不是数组、超过 128 条、或投影后条数变少，都算缺失。
 *
 * @param {object} raw 事件原始 data
 * @param {Array} votes 已投影的选票
 * @returns {boolean} 有缺失返回 true
 */
function ballotsMissing(raw, votes) {
  return !Array.isArray(raw.votes) || raw.votes.length > 128 || votes.length !== raw.votes.length;
}

/**
 * 判定汇总票数是否缺失或不完整：非对象、键值不像座位号与票数、或有明细却没有任何"可读"汇总，都算缺失。
 * 最后一条比的是**投影后的**汇总表：原始键若全被投影丢弃（如 4 位数字键），也等同于没有汇总，
 * 这样"有明细无可用汇总"不会被误判成正常结果。
 *
 * @param {object} raw 事件原始 data
 * @param {Array} votes 已投影的选票
 * @param {object} projected 已投影的汇总表（tally 的产物）
 * @returns {boolean} 缺失或不完整返回 true
 */
function totalsMissing(raw, votes, projected) {
  return !raw.tally || typeof raw.tally !== 'object' || Array.isArray(raw.tally)
    // 汇总里的每个键值都必须像座位号与票数，否则整份汇总不可信
    || Object.entries(raw.tally).some(([key, n]) => /^\d{1,3}$/.test(key) && (!seat(+key) || !number(n)))
    || votes.length > 0 && Object.keys(projected).length === 0;
}

/**
 * vote_progress 事件：已投与总数都合法且已投不超过总数才算可结构化，防止出现负进度或超投。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function voteProgressData(d, raw) {
  // 已收集票数
  field(d, raw, 'done', number);
  // 应收集票数
  field(d, raw, 'total', number);
  return number(d.done) && number(d.total) && d.done <= d.total;
}

/**
 * claim 事件：身份类型、被声称对象与声称值三者齐全才算可结构化。
 * 声称值限定为非空且不超过 16 字的字符串，超长按不可读丢弃。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function claimData(d, raw) {
  // 身份类型限定在已知枚举内
  field(d, raw, 'kind', v => ['seer', 'witch', 'guard', 'hunter', 'villager', 'other'].includes(v));
  // 被声称对象是座位号（0 表示自己，交由展示层解释）
  field(d, raw, 'subject', seat);
  // 声称值限定为非空且不超过 16 字的字符串
  field(d, raw, 'value', v => typeof v === 'string' && v.length > 0 && v.length <= 16);
  return !!d.kind && seat(d.subject) && !!d.value;
}

/**
 * idiot_save 事件：只有座位号合法（含 0 以外的正整数）才算可结构化。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function idiotSaveData(d, raw) {
  // 被救座位号
  field(d, raw, 'seat', seat);
  return !!d.seat;
}

/**
 * duel／explode／shoot 事件：只有目标座位号合法才算可结构化，非法目标一律不展示。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function shotData(d, raw) {
  // 技能目标座位号
  field(d, raw, 'target', seat);
  return seat(d.target);
}

/**
 * game_over 事件：胜方允许为 null（表示没有胜方），只有 winner 键真的写入副本才算可结构化。
 * 结束原因原样落成文本，终止标记与终止原因按各自校验结果附带。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function gameOverData(d, raw) {
  // 胜方限定在已知枚举内（null 是合法取值，表示没有胜方）
  field(d, raw, 'winner', v => ['good', 'wolf', 'draw', 'none', null].includes(v));
  d.reason = text(raw.reason);
  // 终止标记只接受布尔值
  field(d, raw, 'terminated', v => typeof v === 'boolean');
  // 终止原因限定为手动或调用预算
  field(d, raw, 'terminationReason', v => ['manual', 'call_budget'].includes(v));
  return Object.hasOwn(d, 'winner');
}

/**
 * game_paused 事件：暂停原因限定为配额或权限两类，其他取值按不可读丢弃。
 *
 * @param {object} d 投影目标副本
 * @param {object} raw 事件原始 data
 * @returns {boolean} 可结构化返回 true
 */
function gamePausedData(d, raw) {
  // 暂停类型限定为配额/权限两类
  field(d, raw, 'kind', v => ['quota', 'permission'].includes(v));
  return !!d.kind;
}

/**
 * 生成公开历史的辅助文本（旧存档与投票记录的中文/英文补充说明）。
 * 按事件类型分派：投票进度、残缺投票记录、身份声称三类；其余类型返回 null 表示"没有辅助文本"，
 * 由调用方决定是否回退到渲染器。本函数只读取入参，不修改事件本体。
 *
 * @param {object} event 已投影的安全事件
 * @param {string} locale 目标语言标识
 * @returns {string|null} 辅助文本；不适用时返回 null
 */
function auxiliaryText(event, locale) {
  const english = locale === 'en-US';
  if (event.type === 'vote_progress') return voteProgressText(event.data, english);
  if (event.type === 'vote_reveal' && event.data.incomplete) return incompleteVoteText(event.data, english);
  if (event.type !== 'claim') return null;
  return claimText(event, locale);
}

/**
 * 投票进度辅助文本：已投/应投两数直接拼接，不做进度换算，也不判断是否收满。
 *
 * @param {object} d 已投影的事件 data
 * @param {boolean} english 是否输出英文
 * @returns {string} 投票进度说明
 */
function voteProgressText(d, english) {
  return english ? `Votes received: ${d.done}/${d.total}.` : `投票收集：${d.done}/${d.total}。`;
}

/**
 * 残缺投票记录辅助文本：把可读的逐座位票与汇总票列出来，并显式说明哪些部分缺失。
 * 缺失的权重与总票数只描述、不推算补全；调用方保证只在 incomplete 为真时调用。
 *
 * @param {object} d 已投影的事件 data
 * @param {boolean} english 是否输出英文
 * @returns {string} 残缺记录说明
 */
function incompleteVoteText(d, english) {
  // 逐张格式化选票，用分号连接；空数组会得到空串
  const ballots = d.votes.map(v => ballotText(v, english)).join('; ');
  // 汇总票数逐项格式化，用逗号连接；空表得到空串
  const totals = Object.entries(d.tally).map(([target, n]) => `${target}: ${n}`).join(', ');
  const parts = [incompleteHeadline(english), incompleteBallotsLine(ballots, english)];
  if (d.ballotsMissing && ballots) parts.push(english ? 'Some ballots could not be read.' : '部分投票无法读取。');
  if (totals) parts.push(english ? `Recorded totals: ${totals}.` : `已记录总票数：${totals}。`);
  if (d.totalsMissing) parts.push(english ? 'Totals are missing or incomplete; they have not been reconstructed.' : '总票数缺失或不完整，未推算补全。');
  return parts.join(' ');
}

/**
 * 残缺投票记录的开场句：只表达"这份旧记录不完整"，不重复具体缺什么。
 *
 * @param {boolean} english 是否输出英文
 * @returns {string} 开场句
 */
function incompleteHeadline(english) {
  return english ? 'Incomplete archived vote record.' : '旧投票记录不完整。';
}

/**
 * 残缺投票记录的明细行：有可读选票时逐张列出，一张都读不出来时明说"没有可读取的记录"。
 * 空串与空数组同样落到"没有记录"分支，不产生空括号之类的半成品文本。
 *
 * @param {string} ballots 已格式化的选票串
 * @param {boolean} english 是否输出英文
 * @returns {string} 明细行
 */
function incompleteBallotsLine(ballots, english) {
  return ballots ? english ? `Recorded ballots: ${ballots}.` : `已记录投票：${ballots}。`
    : english ? 'No readable individual ballots recorded.' : '没有可读取的逐座位投票记录。';
}

/**
 * 单张选票的可读文本：目标 0 解释为弃票，权重缺失时明写"未记录"而不是猜一个值。
 *
 * @param {object} v 已投影的选票（seat/target/weight）
 * @param {boolean} english 是否输出英文
 * @returns {string} 形如 "3号 → 5号 (权重 2)" 的说明
 */
function ballotText(v, english) {
  const target = v.target === 0 ? english ? 'abstain' : '弃票' : english ? String(v.target) : `${v.target}号`;
  const weight = number(v.weight) ? english ? `weight ${v.weight}` : `权重 ${v.weight}` : english ? 'weight not recorded' : '权重未记录';
  return `${english ? v.seat : `${v.seat}号`} → ${target} (${weight})`;
}

/**
 * 身份声称辅助文本：先解析声称者与角色，再区分"自称本人身份"与"对某座位的判断"两种句式。
 * 所有输出都带"未经证实"语义，展示层不得把它当成已确认事实。
 *
 * @param {object} event 已投影的安全事件
 * @param {string} locale 目标语言标识
 * @returns {string} 身份声称说明
 */
function claimText(event, locale) {
  const d = event.data, english = locale === 'en-US';
  const actor = claimActor(event, english);
  const role = claimRole(d.kind, locale);
  if (d.subject === 0 && d.value === 'self') return english ? `${actor} claims the ${role} role (unverified).` : `${actor}自称${role}（未经证实）。`;
  const subject = claimSubject(d.subject, english);
  const value = claimValue(d.value, english);
  return english ? `${actor} claims ${role} information about ${subject}: ${value} (unverified).` : `${actor}声称${role}信息：${subject} · ${value}（未经证实）。`;
}

/**
 * 声称者称呼：座位号合法且为正整数时用座位号，否则退化为"一名玩家"。
 *
 * @param {object} event 已投影的安全事件
 * @param {boolean} english 是否输出英文
 * @returns {string} 声称者称呼
 */
function claimActor(event, english) {
  return seat(event.actor) && event.actor > 0 ? english ? `Seat ${event.actor}` : `${event.actor}号` : english ? 'A player' : '一名玩家';
}

/**
 * 声称身份名称：'other' 是不公开具体身份的特殊值，其余走角色名本地化；未知身份由角色名兜底处理。
 *
 * @param {string} kind 已校验的声称类型
 * @param {string} locale 目标语言标识
 * @returns {string} 本地化后的身份名
 */
function claimRole(kind, locale) {
  return kind === 'other' ? locale === 'en-US' ? 'other role' : '其他身份' : Content.roleName(kind, ROLES[kind], locale);
}

/**
 * 被声称对象称呼：0 表示自己，缺失时也用"自己"兜底，其余用座位号。
 *
 * @param {number} subject 被声称对象座位号
 * @param {boolean} english 是否输出英文
 * @returns {string} 被声称对象称呼
 */
function claimSubject(subject, english) {
  return subject ? english ? `Seat ${subject}` : `${subject}号` : english ? 'themself' : '自己';
}

/**
 * 声称值文本：已知取值（狼人/好人/救过/毒过）走本地化词表，未知取值原样输出，不丢弃也不报错。
 *
 * @param {string} value 声称值
 * @param {boolean} english 是否输出英文
 * @returns {string} 声称值文本
 */
function claimValue(value, english) {
  const values = english ? { wolf: 'wolf', good: 'good', save: 'saved', poison: 'poisoned' } : { wolf: '狼人', good: '好人', save: '救过', poison: '毒过' };
  return values[value] || value;
}

/**
 * 把一条引擎事件投影成公开历史行（可选附带展示信息）。
 * 不可公开的事件返回 null（调用方据此跳过，而不是产出空行）；入参事件与 source 全程只读，
 * 返回的对象与其中 data 均为新建副本，调用方修改不会回写引擎事件。
 *
 * @param {object} e 引擎事件
 * @param {object} [source] 对局来源（玩家名单与规则开关）
 * @param {boolean} [withPresentation] 是否附带英文展示与哈希信息
 * @returns {object|null} 公开历史行；事件不可公开时返回 null
 */
function projectPublicHistoryRow(e, source = {}, withPresentation = false) {
  if (!isPublicHistoryEvent(e)) return null;
  const game = buildGameView(source);
  const { event, structured } = displayEvent(e, source);
  const original = originalText(e, event, structured, game);
  const row = buildRow(e, original);
  if (withPresentation) {
    row.presentation = presentationOf(event, row, original, resolveEnglish(englishDraft(e, event, structured, game), original));
  }
  return row;
}

/**
 * 构建渲染引擎需要的只读对局视图：只复制展示必需的玩家三字段，以及影响渲染规则的两个开关。
 * 不复制玩家对象本体、角色、记忆或令牌；非对象玩家项直接丢弃，脏存档不会让渲染抛错。
 *
 * @param {object} source 对局来源
 * @returns {object} 供 renderEvent／Locale 使用的对局视图（副本）
 */
function buildGameView(source) {
  const players = (Array.isArray(source.players) ? source.players : [])
    // 过滤回调：只保留真正的对象项，null 与字符串等脏数据丢弃
    .filter(p => p && typeof p === 'object')
    // 投影回调：只取座位号与两种语言的名字，不复制玩家对象本体
    .map(p => ({ seat: p.seat, name: text(p.name), englishName: text(p.englishName) }));
  return { roles: ROLES, players,
    rules: { revealOnDeath: source.rules?.revealOnDeath === true,
      sheriffVoteWeight: number(source.rules?.sheriffVoteWeight) ? source.rules.sheriffVoteWeight : 1.5 } };
}

/**
 * 取该事件的展示原文：优先用事件自带的 text；缺失且可结构化时才尝试重建。
 * 重建过程抛出的异常一律吞掉并保留空串——宁可不显示，也不能凭空编造事实。
 *
 * @param {object} e 引擎事件
 * @param {object} event 已投影的安全事件
 * @param {boolean} structured 事件是否可结构化
 * @param {object} game 对局视图
 * @returns {string} 展示原文（可能是空串）
 */
function originalText(e, event, structured, game) {
  let original = text(e.text);
  if (!original && structured) {
    // 发言正文不在真实引擎事件的 text 里，必须与发言者标签分开取
    try { original = auxiliaryText(event, 'zh-CN') ?? (e.type === 'speech' ? event.data.text : renderEvent(game, event)); } catch (_) { /* 损坏的旧事件保留原文，不臆造事实。 */ }
  }
  return original;
}

/**
 * 组装公开历史行的公共字段。seq 原样转数字（脏值会得到 NaN，保持与旧行为一致，不额外清洗），
 * day 非法回落 0，actor 只接受正座位号，ts 只接受有限数或字符串。
 *
 * @param {object} e 引擎事件
 * @param {string} original 展示原文
 * @returns {object} 历史行（不含展示信息）
 */
function buildRow(e, original) {
  return { seq: Number(e.seq), day: number(e.day) ? e.day : 0, phase: text(e.phase), type: e.type,
    actor: seat(e.actor) && e.actor > 0 ? e.actor : null, text: original,
    ts: (typeof e.ts === 'number' && Number.isFinite(e.ts)) || typeof e.ts === 'string' ? e.ts : null };
}

/**
 * 英文草稿：仅可结构化事件才尝试重建英文，重建抛错按"没有英文"处理。
 * 返回 null 表示重建不可用，由调用方决定回退，不在本函数内做兜底替换。
 *
 * @param {object} e 引擎事件
 * @param {object} event 已投影的安全事件
 * @param {boolean} structured 事件是否可结构化
 * @param {object} game 对局视图
 * @returns {string|null} 英文草稿；不可用时返回 null
 */
function englishDraft(e, event, structured, game) {
  let english = null;
  try { english = structured ? auxiliaryText(event, 'en-US') ?? Locale.event(game, event, 'en-US') : null; } catch (_) { /* 存档载荷非法时只能用原文，不能编造英文。 */ }
  return english;
}

/**
 * 英文定稿：草稿通过合法性检查时原样采用；否则退回原文（原文本身合法时用原文），都不合法则给空串。
 * 只做选择、不修改入参，保证同一输入总是得到同一结果。
 *
 * @param {string|null} draft 英文草稿
 * @param {string} original 展示原文
 * @returns {string} 可展示的英文文本（可能是空串）
 */
function resolveEnglish(draft, original) {
  if (Locale.validEnglishDisplay(draft)) return draft;
  return Locale.validEnglishDisplay(original) ? original : '';
}

/** 发言上下文对应的英文动作标签表；未登记的上下文按普通发言处理（与旧实现的字面量查表语义一致） */
const SPEECH_ACTION = Object.freeze({ sheriff: 'Sheriff speech', pk: 'Runoff speech', lastwords: 'Last words' });

/**
 * 组装展示层附加信息。englishText 与 needsTranslation 成对表达"英文是否可用"：英文为空即标记需要翻译；
 * 两个哈希只针对原文与来源事实，便于跨展示语言复用缓存。
 * 入参是**已投影的安全事件**（data 一定是对象），因此读 context 不会因脏存档的 data 缺失而抛错。
 *
 * @param {object} event 已投影的安全事件
 * @param {object} row 已组装的历史行（只读取身份字段）
 * @param {string} original 展示原文
 * @param {string} english 定稿英文
 * @returns {object} 展示信息副本
 */
function presentationOf(event, row, original, english) {
  const context = event.data.context;
  const action = SPEECH_ACTION[context] || 'Speech';
  return { englishText: english || '',
    englishLabel: eventLabel(event, action),
    kind: eventKind(event),
    needsTranslation: !!original && !english,
    sourceHash: sha256Hex(original),
    sourceEventHash: sourceEventHash(row, context, original) };
}

/**
 * 发言标签：只有发言事件才拼"座位 · 动作"，座位非法时用 Player 兜底；其他类型统一为 Public event。
 * 座位取自已投影事件（非正座位号在投影时已成 null），因此这里不会再出现 0 号位被当成玩家的情况。
 *
 * @param {object} event 已投影的安全事件
 * @param {string} action 已解析的动作标签
 * @returns {string} 展示标签
 */
function eventLabel(event, action) {
  return event.type === 'speech' ? `${seat(event.actor) && event.actor > 0 ? 'Seat ' + event.actor : 'Player'} · ${action}` : 'Public event';
}

/**
 * 展示类别：发言、阶段、其他系统事件三类，未知类型归入 system。
 *
 * @param {object} event 已投影的安全事件
 * @returns {string} 'speech' | 'phase' | 'system'
 */
function eventKind(event) {
  return event.type === 'speech' ? 'speech' : event.type === 'phase' ? 'phase' : 'system';
}

/**
 * 计算文本的 sha256 十六进制指纹，用于判断展示文本与原文是否一致。
 *
 * @param {string} value 待哈希文本
 * @returns {string} 十六进制指纹
 */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * 计算"来源事件指纹"：把行身份与发言上下文、原文一起做 sha256。
 * 只覆盖身份字段，不含时间戳与展示文本，保证同一条事实在不同展示语言下指纹稳定。
 *
 * @param {object} row 已组装的历史行（只读取身份字段）
 * @param {string|undefined} context 发言上下文
 * @param {string} original 展示原文
 * @returns {string} 十六进制指纹
 */
function sourceEventHash(row, context, original) {
  return sha256Hex(JSON.stringify([row.seq, row.day, row.phase, row.type, row.actor, context || null, original]));
}

module.exports = { isPublicHistoryEvent, projectPublicHistoryRow };
