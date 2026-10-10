/**
 * render.js — 事件 → 中文文本渲染（AI 上下文与前端兜底显示共用）
 * 注意：渲染永远只用于"已通过可见性过滤"的事件，本模块不做权限判断。
 *
 * ## 分组渲染的结构约定（为满足函数规模门槛而做的机械拆分）
 * `renderEvent` 原先是一个覆盖全部事件类型的巨型 switch。现在按**事件域**拆成若干分组渲染器：
 * 每个分组只认自己那几类事件，命中就返回文本，不命中就返回哨兵 `UNHANDLED`。
 * 分组之间的事件类型互不重叠，因此"按固定顺序取第一个非哨兵结果"与原先单个 switch 的
 * 首次命中语义完全一致；`default: e.text || ''` 的兜底留在 `renderEvent` 的最后一步。
 * 拆分的唯一目的是让每个函数都落进圈复杂度 ≤10、有效行 ≤60 的门槛，**输出文本逐字节不变**。
 */
'use strict';
const { ROLES } = require('../rules/roles');
const Display = require('../../../web/shared/game-locale');

const TASK_META = {
  speech: { label: '发言', needText: true },
  lastwords: { label: '留遗言', needText: true },
  pk_speech: { label: 'PK 发言', needText: true },
  sheriff_speech: { label: '警长竞选演讲', needText: true },
  wolf_propose: { label: '狼队频道表态', needText: true },
  night_guard: { label: '选择守护目标', needTarget: true },
  night_dream: { label: '选择摄梦目标', needTarget: true },
  wolfbeauty_charm: { label: '选择魅惑目标', needTarget: true },
  crow_curse: { label: '选择诅咒目标', needTarget: true },
  admirer_crush: { label: '选择暗恋对象', needTarget: true },
  wolf_kill: { label: '投票选择今晚的刀口', needTarget: true },
  seer_check: { label: '选择查验目标', needTarget: true },
  gargoyle_check: { label: '选择查验具体身份目标', needTarget: true },
  gravedigger_confirm: { label: '确认放逐结果', special: 'confirm' },
  witch: { label: '使用药剂', special: 'witch' },
  sheriff_run: { label: '是否上警竞选警长', special: 'bool' },
  sheriff_vote: { label: '投票选出警长', needTarget: true },
  badge_pass: { label: '移交警徽或撕毁', needTarget: true },
  direction: { label: '决定今天发言方向', special: 'direction' },
  vote: { label: '投票放逐', needTarget: true },
  pk_vote: { label: 'PK 投票', needTarget: true },
  shoot: { label: '开枪带走一人', needTarget: true },
};

const PHASE_LABEL = {
  setup: '开局', night: '夜晚', dawn: '天亮', sheriff: '警长竞选',
  speech: '白天发言', vote: '放逐投票', pk: 'PK 环节', over: '结算',
};

/**
 * 分组渲染器的"我不认这个类型"哨兵。
 * 约定：必须与"渲染出空串"区分开——空串是合法渲染结果（例如 system 事件没有 text），
 * 若用空串表示未命中，调度器就会继续问下一个分组，从而改变输出。用唯一符号做哨兵最稳。
 */
const UNHANDLED = Symbol('render.unhandled');

/**
 * 按座位号在玩家列表里精确匹配玩家对象。
 * 约定：座位号用全等比较（数字与字符串不互通）；找不到返回 undefined，
 * 由调用方各自给出兜底文案，本函数不构造"未知玩家"。
 *
 * @param {object} game 对局（players 缺失时按空名单处理）
 * @param {number} seat 座位号
 * @returns {object|undefined} 玩家对象
 */
function findPlayerBySeat(game, seat) {
  // 逐个比对座位号：这里不做类型转换，避免 '3' 与 3 被当成同一座位
  return (game.players || []).find((x) => x.seat === seat);
}

/**
 * 英文界面的座位称呼：`Seat 3 · Alice`。
 * 约定：只有玩家名不含汉字时才追加 ` · 名字`，否则只给 `Seat N`，避免英文文案里混进汉字昵称；
 * 玩家不存在时同样只给座位号。
 *
 * @param {number} seat 座位号
 * @param {object|undefined} p 玩家对象
 * @returns {string} 英文显示名
 */
function seatNameEn(seat, p) {
  const enName = p ? (p.englishName || p.name) : '';
  const safe = enName && !/\p{Script=Han}/u.test(enName) ? ` · ${enName}` : '';
  return `Seat ${seat}${safe}`;
}

/**
 * 座位显示名：中文为「3号 张三」，英文为 `Seat 3 · Alice`。
 * 约定：座位号为空（0/undefined/null）时返回空串，调用方据此拼出"无人/空守/弃票"等文案；
 * localeArg 只认字符串，非字符串时回落到对局自身的 contentLocale，再没有就按中文渲染。
 *
 * @param {object} game 对局
 * @param {number} seat 座位号
 * @param {string} [localeArg] 语言标识
 * @returns {string} 显示名
 */
function seatName(game, seat, localeArg) {
  if (!seat) return '';
  const locale = typeof localeArg === 'string' ? localeArg : game?.contentLocale;
  const p = findPlayerBySeat(game, seat);
  if (locale && String(locale).startsWith('en')) return seatNameEn(seat, p);
  return p ? `${seat}号 ${p.name}` : `${seat}号`;
}

/**
 * 死因 → 人读文本（明牌局的死亡播报用它）。
 * 约定：localeArg 只认字符串，非字符串按中文处理；英文查共享词表的 CAUSE_EN，
 * 两种语言都查不到时原样返回 cause（不猜、不吞）。
 *
 * @param {string} cause 死因代号
 * @param {string} [localeArg] 语言标识
 * @returns {string} 死因文本
 */
function causeLabel(cause, localeArg) {
  const locale = typeof localeArg === 'string' ? localeArg : 'zh-CN';
  if (String(locale).startsWith('en')) {
    return Display.CAUSE_EN?.[cause] || cause;
  }
  return {
    wolf_kill: '被狼人袭击', poison: '被毒杀', vote_out: '被投票放逐',
    shot: '被开枪带走', explode_self: '自爆', explode_target: '被自爆带走',
    duel_win: '被骑士决斗出局', duel_fail: '决斗失败以死谢罪',
    dream: '被连续摄梦而亡', dream_follow: '因摄梦人出局连带出局', charm_follow: '殉情出局',
  }[cause] || cause;
}

/**
 * 乌鸦诅咒的加票数（摄梦/诅咒类私密播报用）。
 * 约定：事件自带 voteBonus 优先，其次取对局规则 crowVoteBonus，最后 0.5（与规则默认值一致）；
 * 事件与规则都缺失时按 0.5 展示，不做额外校验。
 *
 * @param {object} d 事件载荷
 * @param {object} game 对局
 * @returns {number} 加票数
 */
function crowBonusOf(d, game) {
  return d.voteBonus ?? game.rules?.crowVoteBonus ?? 0.5;
}

/**
 * 亮票明细：`3号→5号(×1.5)，4号→弃票`。
 * 约定：权重恰为 1 时省略 `(×n)`（避免满屏 ×1）；票与票之间用中文逗号分隔；空票返回空串。
 *
 * @param {Array<{seat: number, target: number, weight: number}>} votes 亮票记录
 * @returns {string} 明细文本
 */
function voteDetailText(votes) {
  // 每张票按「投票人→目标（权重）」拼一段，权重为 1 不显示倍数
  return votes.map((v) => `${v.seat}号→${v.target ? v.target + '号' : '弃票'}${v.weight !== 1 ? `(×${v.weight})` : ''}`).join('，');
}

/**
 * 票数统计：`3号:2票，弃票:1票`。
 * 约定：座位号 0 是引擎约定的弃票，显示为"弃票"；键序沿用对象自身的整数键升序，不额外排序。
 *
 * @param {Record<string, number>} tally 票数表
 * @returns {string} 统计文本
 */
function voteTallyText(tally) {
  // 按对象键序逐项拼「N号:M票」，0 号单独显示为弃票
  return Object.entries(tally).map(([s, n]) => `${s === '0' ? '弃票' : s + '号'}:${n}票`).join('，');
}

/**
 * 乌鸦诅咒的加票说明：`（3号+0.5票，乌鸦诅咒）`。
 * 约定：没有加成（值为假或空对象）时返回空串，调用方据此决定是否显示"票数统计"后的括号。
 *
 * @param {Record<string, number>|undefined} curseBonus 各座位的加票数
 * @returns {string} 说明文本或空串
 */
function voteCurseText(curseBonus) {
  // 无加成或空加成直接返回空串：外层用它做真假判断
  if (!curseBonus || !Object.keys(curseBonus).length) return '';
  // 逐座位拼「N号+加票数」，多个目标用顿号分隔
  return `（${Object.entries(curseBonus).map(([s, bonus]) => s + '号+' + bonus + '票').join('、')}，乌鸦诅咒）`;
}

/**
 * 英文界面的优先渲染。
 * 约定：只有 `speech` / `wolf_propose` 在本模块特判（这两类的中英文标签口径不同，英文要带队伍后缀），
 * 其余类型一律先问共享词表 Display.event；词表命中（非 null/undefined）就用它，
 * 未命中返回 UNHANDLED，交回中文分组兜底（与原实现先试英文、再走 switch 的顺序一致）。
 *
 * @param {object} game 对局
 * @param {object} e 事件
 * @param {string} locale 已规范化的语言标识
 * @returns {string|symbol} 英文文本，或 UNHANDLED
 */
function renderEventEn(game, e, locale) {
  const d = e.data || {};
  if (e.type === 'speech') {
    const tag = { wolf: ' (Wolf team)', lastwords: ' (Last words)', sheriff: ' (Sheriff speech)', pk: ' (Runoff speech)' }[d.context] || '';
    return `${seatName(game, e.actor, locale)}${tag}: ${d.text}`;
  }
  if (e.type === 'wolf_propose') return `${seatName(game, e.actor, locale)} (Wolf team): ${d.text}`;
  const enText = Display.event(game, e, locale);
  return enText != null ? enText : UNHANDLED;
}

/**
 * 分组渲染：开局与系统类事件（阶段标题、夜晚步骤、系统公告）。
 * 约定：阶段标题两侧用 `—— ——`；夜晚步骤带蜡烛前缀与 (第几步/共几步)；
 * 系统公告有标题时加【】，没有标题时原样透出事件文本。
 */
function renderGroupOpening(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'phase': return `—— ${d.title || ''} ——`;
    case 'night_step': return `🕯 ${d.label}（${d.index}/${d.total}）`;
    case 'system': return d.title ? `【${d.title}】${e.text}` : e.text;
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：身份牌、狼队队友、发言类事件。
 * 约定：发言按 context 加中文标签（狼队频道/遗言/警上竞选/PK），无标签时只有"座位：内容"；
 * 队友列表为空时补"（无其他存活狼人）"，而不是留空。
 */
function renderGroupIdentity(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'deal': return `你的身份是：${ROLES[d.role].name}。${ROLES[d.role].description}`;
    // 队友座位逐个转成显示名；空列表时补「无其他存活狼人」
    case 'teammates': return `你的狼队队友：${(d.seats || []).map((s) => seatName(game, s)).join('、') || '（无其他存活狼人）'}`;
    case 'speech': {
      const tag = { wolf: '（狼队频道）', lastwords: '（遗言）', sheriff: '（警上竞选演讲）', pk: '（PK 发言）' }[d.context] || '';
      return `${seatName(game, e.actor)}${tag}：${d.text}`;
    }
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：警长相关事件（上警、退水、当选、流选、移交警徽）。
 * 约定：当选文案要带上本局警长票权数值；badge_pass 无目标座位即视为撕毁警徽。
 */
function renderGroupSheriff(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'sheriff_run': return d.run ? `${seatName(game, e.actor)} 决定上警竞选警长。` : `${seatName(game, e.actor)} 没有上警。`;
    case 'withdraw': return `${seatName(game, e.actor)} 宣布退水，退出警长竞选。`;
    case 'sheriff_elected': return `${seatName(game, e.actor)} 当选警长！警长在放逐投票中算 ${game.rules.sheriffVoteWeight} 票，每天决定发言方向并压轴发言。`;
    case 'sheriff_none': return '警长竞选结束：本局没有产生警长。';
    case 'badge_pass': return d.to ? `${seatName(game, e.actor)}（警长）将警徽移交给了 ${seatName(game, d.to)}。` : `${seatName(game, e.actor)}（警长）撕毁了警徽。`;
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：夜间角色行动的私密播报（守护、摄梦、魅惑、诅咒、暗恋）。
 * 约定：这些都是"只给本人"的文案，统一用第二人称；目标缺失时按各角色语义写"无人（空守）"之类的兜底；
 * 连续第二晚摄梦要追加会致死的警告，诅咒加票数走 crowBonusOf 的三级回落。
 */
function renderGroupNightRoles(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'night_guard': return `你今晚守护了 ${d.target ? seatName(game, d.target) : '无人（空守）'}。`;
    case 'night_dream': return `你今晚摄梦了 ${seatName(game, d.target)}，他是当夜的梦游者${d.consecutive ? '。⚠️ 这是你连续第二晚摄梦此人：他今夜会死亡（女巫救不活）' : ''}。`;
    case 'wolfbeauty_charm': return `你今晚魅惑了 ${seatName(game, d.target)}。你出局时（骑士决斗除外）他将殉情出局。`;
    case 'crow_curse': return `你今晚诅咒了 ${seatName(game, d.target)}，明天的放逐投票中他会额外多 ${crowBonusOf(d, game)} 票。`;
    case 'admirer_crush': return `你暗恋上了 ${seatName(game, d.target)}。你的胜负阵营与他终身绑定（预言家查验你永远是好人）。`;
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：狼队频道事件（表态、投刀、最终刀口）。
 * 约定：投刀与最终刀口在目标缺失时分别写"空刀"与"无人（空刀）"，两者措辞刻意不同，不要统一。
 */
function renderGroupWolf(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'wolf_propose': return `${seatName(game, e.actor)}（狼队频道）：${d.text}`;
    case 'wolf_kill_vote': return `${seatName(game, e.actor)} 投刀：${d.target ? seatName(game, d.target) : '空刀'}`;
    case 'wolf_kill': return `狼队最终决定：今晚袭击 ${d.target ? seatName(game, d.target) : '无人（空刀）'}。`;
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：查验与验尸类结果（预言家、石像鬼、守墓人）。
 * 约定：预言家只给"狼人/好人"二元结论；石像鬼给具体身份名，角色表查不到时回落原始 role 值；
 * 守墓人无放逐座位时明确写"无人被放逐"。
 */
function renderGroupChecks(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'seer_check': return `你查验了 ${seatName(game, d.target)}：${d.isWolf ? '狼人' : '好人'}。`;
    case 'gargoyle_check': return `你查验了 ${seatName(game, d.target)}：具体身份为【${ROLES[d.role]?.name || d.role}】。`;
    case 'gravedigger_info': return d.exiledSeat ? `你得知昨日被放逐的 ${seatName(game, d.exiledSeat)} 为：【${d.isWolf ? '狼人' : '好人'}】。` : '你得知昨日无人被放逐。';
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：女巫信息/用药与天亮死亡播报。
 * 约定：空刀与"无人被袭击"用同一套措辞；用药按"解药在前、毒药在后"顺序拼接，未使用的药剂也要写出来；
 * 死亡播报在明牌局才追加死因括号，暗牌局只给座位号，无人死亡时写平安夜。
 */
function renderGroupWitchAndDeaths(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'witch_info': return d.killTarget ? `今晚被狼人袭击的是 ${seatName(game, d.killTarget)}。` : '今晚是空刀，无人被袭击。';
    case 'witch_action': return `你的用药：${d.antidote ? `对 ${seatName(game, d.killTarget)} 使用了解药。` : '未使用解药。'}${d.poison ? `对 ${seatName(game, d.poison)} 使用了毒药。` : '未使用毒药。'}`;
    case 'deaths': {
      // 逐个死者拼名字；明牌局才追加死因括号，暗牌局只给座位号
      const names = (d.deaths || []).map((x) => `${seatName(game, x.seat)}${game.rules.revealOnDeath ? `（${causeLabel(x.cause)}）` : ''}`).join('、');
      return names ? `天亮了。昨夜死亡：${names}。` : '天亮了。昨夜是平安夜，无人死亡。';
    }
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：放逐投票（本人投票回执 + 全场亮票结果）。
 * 约定：本人回执只写"投给谁/弃票"；亮票结果按"明细。票数统计（诅咒说明）：统计。"的固定顺序拼接，
 * 没有票数统计时整段省略（不留空括号）。
 */
function renderGroupVote(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'vote_cast': return `你投给了 ${d.target ? seatName(game, d.target) : '弃票'}。`;
    case 'vote_reveal': {
      const detail = voteDetailText(d.votes || []);
      const tally = voteTallyText(d.tally || {});
      const curse = voteCurseText(d.curseBonus);
      return `亮票结果：${detail}。${tally ? `票数统计${curse}：${tally}。` : ''}`;
    }
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：身份公开、白痴翻牌、开枪与自爆。
 * 约定：身份名一律查角色表；开枪/自爆在无目标时写"没有开枪"/"天黑了"，不写"带走 0 号"。
 */
function renderGroupEnding(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'role_reveal': return `${seatName(game, d.seat)} 的身份是：${ROLES[d.role].name}。`;
    case 'idiot_save': return `${seatName(game, d.seat)} 是白痴，翻牌免疫本次放逐，之后可以发言但不再有投票权。`;
    case 'shoot': return d.target ? `${seatName(game, e.actor)} 开枪带走了 ${seatName(game, d.target)}！` : `${seatName(game, e.actor)} 没有开枪。`;
    case 'explode': return d.target ? `${seatName(game, e.actor)} 自爆（狼人），并带走了 ${seatName(game, d.target)}！` : `${seatName(game, e.actor)} 自爆（狼人），天黑了！`;
    default: return UNHANDLED;
  }
}

/**
 * 分组渲染：发言方向与终局结算。
 * 约定：发言方向只有 'cw' 算顺时针、其余一律按逆时针（与原实现同一判据）；
 * 结算只认 good/wolf/draw 三种胜方，其余（含中断）统一写"对局终止"，reason 为空时不追加文字。
 */
function renderGroupFinal(game, e) {
  const d = e.data || {};
  switch (e.type) {
    case 'direction': return `${seatName(game, d.by)}（警长）决定今天从 ${seatName(game, d.startSeat)} 开始、${d.direction === 'cw' ? '顺时针' : '逆时针'}方向依次发言。`;
    case 'game_over': return `游戏结束：${d.winner === 'good' ? '好人阵营获胜' : d.winner === 'wolf' ? '狼人阵营获胜' : d.winner === 'draw' ? '平局' : '对局终止'}！${d.reason || ''}`;
    default: return UNHANDLED;
  }
}

/**
 * 中文分组渲染器的调度顺序。
 * 约定：各分组的事件类型互不重叠，所以顺序不影响结果，只影响查找路径与阅读顺序；
 * 顺序刻意与原 switch 的 case 出现顺序一致，便于逐条对照。
 */
const ZH_GROUPS = [
  renderGroupOpening, renderGroupIdentity, renderGroupSheriff, renderGroupNightRoles, renderGroupWolf,
  renderGroupChecks, renderGroupWitchAndDeaths, renderGroupVote, renderGroupEnding, renderGroupFinal,
];

/**
 * 中文分组渲染的总调度：按固定顺序问每个分组"这个类型归你吗"。
 * 约定：返回 UNHANDLED 表示所有分组都不认这个类型，由 `renderEvent` 兜底成事件原文。
 *
 * @param {object} game 对局
 * @param {object} e 事件
 * @returns {string|symbol} 渲染文本，或 UNHANDLED
 */
function renderEventZh(game, e) {
  // 逐个分组询问：第一个非哨兵结果就是最终文本（分组覆盖面互不重叠）
  for (const g of ZH_GROUPS) {
    const out = g(game, e);
    if (out !== UNHANDLED) return out;
  }
  return UNHANDLED;
}

/**
 * 单条事件 → 一行文本。
 * 约定：英文对局先走 `renderEventEn`（本模块只特判发言类，其余查共享词表），未命中再走中文分组；
 * 分组都不认时回落到事件自带的 `text`（没有则空串，调用方据此跳过空行）。
 *
 * @param {object} game 对局
 * @param {object} e 事件
 * @param {string} [localeArg] 语言标识（非字符串时回落对局语言）
 * @returns {string} 渲染文本
 */
function renderEvent(game, e, localeArg) {
  const locale = (typeof localeArg === 'string' ? localeArg : game?.contentLocale) || 'zh-CN';
  if (String(locale).startsWith('en')) {
    const en = renderEventEn(game, e, locale);
    if (en !== UNHANDLED) return en;
  }
  const zh = renderEventZh(game, e);
  return zh !== UNHANDLED ? zh : (e.text || '');
}

/**
 * 事件流的分组标题：中文 `第2天·白天发言`，英文 `Day 2 · Daytime speech`。
 * 约定：缺失 day 记 0、阶段名缺失时回落原始 phase 值，保证同一事件流的标题稳定可比；
 * 英文标题才查共享词表 phaseTitle，中文对局不触碰词表。
 *
 * @param {object} e 事件
 * @param {boolean} isEn 是否英文对局
 * @param {string} locale 语言标识
 * @returns {string} 标题
 */
function eventHeader(e, isEn, locale) {
  if (!isEn) return `第${e.day || 0}天·${PHASE_LABEL[e.phase] || e.phase}`;
  const title = Display.phaseTitle ? Display.phaseTitle(e, locale) : e.phase;
  return `Day ${e.day || 0} · ${title}`;
}

/**
 * 事件流 → AI 阅读文本（按天/阶段分组，组标题只在变化时打一次）。
 * 约定：跳过 await_input / ai_thinking 这类过程事件；渲染为空串的事件不留空行；
 * 行与行之间用换行符连接，不追加结尾换行。
 *
 * @param {object} game 对局
 * @param {Array<object>} events 已按可见性过滤、按发生顺序排列的事件
 * @param {string} [localeArg] 语言标识
 * @returns {string} 多行文本
 */
function renderEventsForAI(game, events, localeArg) {
  const locale = (typeof localeArg === 'string' ? localeArg : game?.contentLocale) || 'zh-CN';
  const isEn = String(locale).startsWith('en');
  const lines = [];
  let lastHeader = '';
  for (const e of events) {
    if (e.type === 'await_input' || e.type === 'ai_thinking') continue;
    const header = eventHeader(e, isEn, locale);
    // 标题变化时才插一行分组标题：同一天同一阶段的事件共用同一个标题
    if (header !== lastHeader) { lines.push(isEn ? `[${header}]` : `【${header}】`); lastHeader = header; }
    const line = renderEvent(game, e, locale);
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

module.exports = { TASK_META, PHASE_LABEL, renderEvent, renderEventsForAI, seatName, causeLabel };
