/**
 * context-facts.js — AI 上下文事实提取器与结构化硬事实脊柱
 *
 * 负责解析可见事件流中玩家已确知的私密信息（队友/查验/刀口/技能历史）、
 * 按日提取公开硬事实与不可裁剪的每日硬事实脊柱（daySpine），
 * 以及反思失败时的确定性事实骨架（skeletonDigest）。
 *
 * 本文件是"事件流 → 文本行"的纯确定性转换层：产出的每一行都会被上下文快照原样使用，
 * 因此不改变事件顺序、不增删分隔符、也不做任何裁剪决策（预算与取舍在 context-snapshot.js）。
 */
'use strict';

const { renderEvent } = require('../../engine/render/render');
const { spotlightEvent } = require('../agent/persona/spotlight');

const NOISE_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'vote_progress', 'ai_status']);

/** 事件类型 → 私密账本分区桶键名（未列出的类型不产生私密事实） */
const FACT_BUCKET = {
  wolf_kill: 'kills', seer_check: 'checks', gargoyle_check: 'gargoyleChecks',
  gravedigger_info: 'gravediggerInfos', witch_action: 'potions', night_guard: 'guards',
  night_dream: 'dreams', wolfbeauty_charm: 'charms', crow_curse: 'curses',
};

/** 事件类型 → 该类型私密事实条目的渲染器（键集合必须与 FACT_BUCKET 完全一致） */
const FACT_RENDERER = {
  wolf_kill: factWolfKill, seer_check: factSeerCheck, gargoyle_check: factGargoyleCheck,
  gravedigger_info: factGravediggerInfo, witch_action: factWitchAction, night_guard: factNightGuard,
  night_dream: factNightDream, wolfbeauty_charm: factCharm, crow_curse: factCurse,
};

/** 英文兜底骨架允许出现的事件类型白名单（其余事件不进兜底文本） */
const SKELETON_TYPES_EN = new Set([
  'death', 'deaths', 'role_reveal', 'sheriff_elected', 'sheriff_none', 'vote_result', 'vote_cast',
  'wolf_kill', 'seer_check', 'witch_action', 'night_guard', 'night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush',
  'gargoyle_check', 'gravedigger_info',
]);

/** 英文兜底骨架允许出现的数据字段白名单（自由文本字段一律排除，避免把玩家发言带进提示词） */
const SKELETON_FIELDS_EN = ['target', 'result', 'to', 'seat', 'role', 'cause', 'antidote', 'poison', 'winner'];

/** 反思失败时归入"我的行动"的事件类型（玩家自己发起的动作） */
const MY_ACTION_TYPES = [
  'wolf_kill', 'seer_check', 'witch_action', 'night_guard', 'vote_cast',
  'night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush',
  'gargoyle_check', 'gravedigger_info',
];

/**
 * 中英二选一（英文环境取英文，否则取中文）；两侧都是纯字符串拼接，求值无副作用
 * @param {boolean} isEn - 是否为英文环境
 * @param {string} en - 英文文本
 * @param {string} zh - 中文文本
 * @returns {string} 选中文本
 */
function pick(isEn, en, zh) { return isEn ? en : zh; }

/**
 * 获取角色的展示名称（支持中英本地化）
 * @param {string} rid - 角色 ID
 * @param {string} [locale] - 语言环境代码
 * @returns {string} 角色名
 */
function roleName(rid, locale) {
  if (locale && String(locale).startsWith('en')) {
    const Content = require('../../../web/shared/content-locale');
    const { ROLES } = require('../../engine/rules/roles');
    return Content.roleName(rid, ROLES[rid], 'en-US');
  }
  const { ROLES } = require('../../engine/rules/roles');
  return (ROLES[rid] && ROLES[rid].name) || rid;
}

/**
 * 渲染狼队友座位标签：英文只在"英文名不与中文重名"时附名，中文始终附中文名
 * @param {object} w - 玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 座位标签
 */
function mateLabel(w, isEn) { const name = w.englishName || w.name; return pick(isEn, `Seat ${w.seat}${name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : ''}`, `${w.seat}号${w.name}`); }

/**
 * 判断目标玩家是否属于狼人阵营（按角色分类判定，与是否接刀无关）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @returns {boolean} 是否为狼队成员
 */
function isWolfSide(game, player) { return game.wolves().some((w) => w.seat === player.seat); }

/**
 * 取狼队友的座位标签列表，按存活状态过滤（保持引擎给出的座位顺序）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @param {boolean} alive - true 取存活队友，false 取已出局队友
 * @returns {Array<string>} 座位标签列表
 */
function mateLabels(game, player, isEn, alive) {
  // 按存活状态过滤（存活 / 出局各取一次），再逐条渲染座位标签
  return game.matesOf(player).filter((w) => (alive ? w.alive : !w.alive)).map((w) => mateLabel(w, isEn));
}

/**
 * 渲染狼队友分区行：出局队友只作附注，隐狼额外标注"他们不知道你"
 * @param {Array<string>} mates - 存活队友标签
 * @param {Array<string>} dead - 已出局队友标签
 * @param {string} role - 目标玩家角色 ID
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 分区行
 */
function mateLine(mates, dead, role, isEn) {
  const hidden = role === 'hiddenwolf';
  const label = pick(isEn, hidden ? 'Known wolf teammates (they do not know you)' : 'Wolf teammates', hidden ? '你已知的狼队队友（他们不知道你）' : '狼队队友');
  const head = pick(isEn, `${label}: ${mates.join(', ') || '(none alive)'}`, `${label}：${mates.join('、') || '（无存活）'}`);
  return `${head}${dead.length ? pick(isEn, ` (Eliminated: ${dead.join(', ')})`, `（已出局：${dead.join('、')}）`) : ''}`;
}

/**
 * 渲染狼队友分区（非狼队成员返回空数组，狼队成员固定一行）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {string} role - 目标玩家角色 ID
 * @param {boolean} isEn - 是否为英文环境
 * @returns {Array<string>} 0 或 1 行文本
 */
function wolfMateLines(game, player, role, isEn) {
  if (!isWolfSide(game, player)) return [];
  const mates = mateLabels(game, player, isEn, true);
  const dead = mateLabels(game, player, isEn, false);
  return [mateLine(mates, dead, role, isEn)];
}

/**
 * 渲染隐狼刀权状态行（已接刀 / 未接刀两种措辞；未接刀时明示不能参与狼聊）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 刀权状态行
 */
function hiddenWolfLine(game, player, isEn) {
  // 与玩家同席的夜间狼人存在，即表示其他狼已全部出局、玩家已接刀
  const hasKnife = game.nightWolves().some((p) => p.seat === player.seat);
  return pick(isEn, `Hidden wolf attack authority: ${hasKnife ? 'All other wolves eliminated; you took over attacks. Target by system task.' : 'Not taken over yet. Cannot participate in wolf channel or learn attack target.'}`, `隐狼刀权：${hasKnife ? '其他狼人已全部出局，你已接刀；本夜目标只以系统任务为准' : '当前未接刀，不能参与狼聊或得知狼刀目标'}`);
}

/**
 * 渲染乌鸦上夜诅咒目标行（规则开启"不可重复"时附本夜限制提示）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 诅咒目标行
 */
function crowCurseLine(game, player, isEn) {
  const target = game.lastCurseMap[player.seat];
  return pick(isEn, `Last night curse target: Seat ${target}${game.rules.crowNoRepeat ? ' (cannot repeat tonight)' : ''}`, `上夜诅咒目标：${target}号${game.rules.crowNoRepeat ? '（本夜不可再选）' : ''}`);
}

/**
 * 渲染暗恋者绑定目标分区（目标座位已无人时返回空数组）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {Array<string>} 0 或 1 行文本
 */
function crushLines(game, player, isEn) {
  const t = game.player(game.crush[player.seat]);
  if (!t) return [];
  const name = t.englishName || t.name;
  const safe = name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : '';
  return [pick(isEn, `Bonded Admirer target: Seat ${t.seat}${safe}${t.alive ? '' : ' (eliminated; bond still active)'} - Win condition bonded to them; infer their faction yourself.`, `你的暗恋对象：${t.seat}号${t.name}${t.alive ? '' : '（已出局，绑定依然有效）'}——胜负阵营与他绑定，他的阵营需你自行推断`)];
}

/**
 * 拼装角色相关的私密固定行（狼队友 / 隐狼刀权 / 乌鸦诅咒 / 暗恋绑定，按此顺序）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {Array<string>} 固定行列表
 */
function rolePrivateLines(game, player, isEn) {
  const role = player.role;
  const lines = wolfMateLines(game, player, role, isEn);
  if (role === 'hiddenwolf') lines.push(hiddenWolfLine(game, player, isEn));
  if (role === 'crow' && game.lastCurseMap[player.seat]) lines.push(crowCurseLine(game, player, isEn));
  if (game.crush && game.crush[player.seat]) lines.push(...crushLines(game, player, isEn));
  return lines;
}

/**
 * 渲染"狼刀"私密事实条目（当夜无目标时记为空刀）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factWolfKill(e, d, isEn) { return pick(isEn, `Night ${e.day} -> ${d.target ? 'Seat ' + d.target : 'empty attack'}`, `第${e.day}夜→${d.target ? d.target + '号' : '空刀'}`); }

/**
 * 渲染"预言家查验"私密事实条目（只写狼/好，不写具体身份）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factSeerCheck(e, d, isEn) { return pick(isEn, `Night ${e.day} checked Seat ${d.target}: ${d.isWolf ? 'wolf' : 'good'}`, `第${e.day}夜验 ${d.target}号：${d.isWolf ? '狼人' : '好人'}`); }

/**
 * 渲染"石像鬼查验"私密事实条目（写出本地化后的具体身份名）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factGargoyleCheck(e, d, isEn) { return pick(isEn, `Night ${e.day} checked Seat ${d.target}: ${roleName(d.role, 'en-US')}`, `第${e.day}夜验 ${d.target}号具体身份：${roleName(d.role, 'zh-CN')}`); }

/**
 * 渲染"守墓人验尸"私密事实条目（无放逐目标记"无"，有目标时附狼/好判定）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factGravediggerInfo(e, d, isEn) { return pick(isEn, `Night ${e.day} learned previous exile Seat ${d.target || 'none'}: ${d.target ? (d.isWolf ? 'wolf' : 'good') : 'no exile'}`, `第${e.day}夜验前日放逐 ${d.target ? d.target + '号' : '无'}${d.target ? `：${d.isWolf ? '狼人' : '好人'}` : ''}`); }

/**
 * 渲染"女巫用药"私密事实条目（解药记救了谁，毒药记毒了谁，未用则记未救）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factWitchAction(e, d, isEn) { return pick(isEn, `Night ${e.day} ${d.antidote ? `antidote on Seat ${d.killTarget}` : 'no antidote'}${d.poison ? `, poison on Seat ${d.poison}` : ''}`, `第${e.day}夜 ${d.antidote ? `解药救${d.killTarget}号` : '未救'}${d.poison ? `、毒${d.poison}号` : ''}`); }

/**
 * 渲染"守卫守护"私密事实条目（未指定目标记为空守）
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factNightGuard(e, d, isEn) { return pick(isEn, `Night ${e.day} guarded ${d.target ? 'Seat ' + d.target : 'no one'}`, `第${e.day}夜守 ${d.target ? d.target + '号' : '空'}`); }

/**
 * 渲染"摄梦"私密事实条目
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factNightDream(e, d, isEn) { return pick(isEn, `Night ${e.day} dreamwalked Seat ${d.target}`, `第${e.day}夜摄梦 ${d.target}号`); }

/**
 * 渲染"魅惑"私密事实条目
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factCharm(e, d, isEn) { return pick(isEn, `Night ${e.day} charmed Seat ${d.target}`, `第${e.day}夜魅惑 ${d.target}号`); }

/**
 * 渲染"诅咒"私密事实条目
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 事实条目
 */
function factCurse(e, d, isEn) { return pick(isEn, `Night ${e.day} cursed Seat ${d.target}`, `第${e.day}夜诅咒 ${d.target}号`); }

/**
 * 把一条事件按类型归入对应的私密事实桶（未知类型直接忽略，不产生任何输出）
 * @param {object} e - 事件
 * @param {boolean} isEn - 是否为英文环境
 * @param {object} buckets - 九个事实桶（就地追加）
 * @returns {void}
 */
function collectFact(e, isEn, buckets) {
  const bucket = FACT_BUCKET[e.type];
  if (!bucket) return;
  buckets[bucket].push(FACT_RENDERER[e.type](e, e.data || {}, isEn));
}

/**
 * 拼装"刀口 / 查验 / 石像鬼 / 守墓人"类私密分区行（白狼王不显示狼队刀口）
 * @param {Array<string>} lines - 输出行数组（就地追加）
 * @param {object} b - 事实桶
 * @param {string} role - 目标玩家角色 ID
 * @param {boolean} isEn - 是否为英文环境
 * @returns {void}
 */
function emitInvestigation(lines, b, role, isEn) {
  if (b.kills.length && role !== 'whitewolfking') lines.push(pick(isEn, `Wolf attack history: ${b.kills.join(', ')}`, `狼队历史刀口：${b.kills.join('，')}`));
  if (b.checks.length) lines.push(pick(isEn, `Seer check history: ${b.checks.join(', ')}`, `查验记录：${b.checks.join('，')}`));
  if (b.gargoyleChecks.length) lines.push(pick(isEn, `Gargoyle check history: ${b.gargoyleChecks.join(', ')}`, `石像鬼查验记录：${b.gargoyleChecks.join('，')}`));
  if (b.gravediggerInfos.length) lines.push(pick(isEn, `Gravedigger info history: ${b.gravediggerInfos.join(', ')}`, `守墓人验尸记录：${b.gravediggerInfos.join('，')}`));
}

/**
 * 拼装"用药 / 守护 / 摄梦 / 魅惑 / 诅咒"类私密分区行（魅惑只显示最近一次，诅咒只作历史）
 * @param {Array<string>} lines - 输出行数组（就地追加）
 * @param {object} b - 事实桶
 * @param {boolean} isEn - 是否为英文环境
 * @returns {void}
 */
function emitSkill(lines, b, isEn) {
  if (b.potions.length) lines.push(pick(isEn, `Potion history: ${b.potions.join(', ')}`, `用药记录：${b.potions.join('，')}`));
  if (b.guards.length) lines.push(pick(isEn, `Guard history: ${b.guards.join(', ')}`, `守护记录：${b.guards.join('，')}`));
  if (b.dreams.length) lines.push(pick(isEn, `Dreamer history: ${b.dreams.join(', ')} (2 consecutive nights on same player causes death)`, `摄梦记录：${b.dreams.join('，')}（连续两晚同一人则其死亡）`));
  if (b.charms.length) lines.push(pick(isEn, `Current charm: ${b.charms[b.charms.length - 1]} (each charm overrides previous)`, `当前魅惑：${b.charms[b.charms.length - 1]}（每次魅惑覆盖之前）`));
  if (b.curses.length) lines.push(pick(isEn, `Curse history: ${b.curses.join(', ')} (latest curse takes effect next day)`, `诅咒记录：${b.curses.join('，')}（最新诅咒次日生效）`));
}

/**
 * 把九个私密事实桶按固定分区顺序拼装成输出行（分区顺序即提示词中的呈现顺序）
 * @param {object} b - 事实桶
 * @param {string} role - 目标玩家角色 ID
 * @param {boolean} isEn - 是否为英文环境
 * @returns {Array<string>} 分区行列表
 */
function privateFactLines(b, role, isEn) {
  const lines = [];
  emitInvestigation(lines, b, role, isEn);
  emitSkill(lines, b, isEn);
  return lines;
}

/**
 * 从玩家可见事件中提取已确知的私密信息（私密账本）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {Array<object>} events - 可见事件列表
 * @returns {Array<string>} 私密事实条目文本列表
 */
function privateLedger(game, player, events) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const lines = rolePrivateLines(game, player, isEn);
  const buckets = {
    kills: [], checks: [], gargoyleChecks: [], gravediggerInfos: [], potions: [],
    guards: [], dreams: [], charms: [], curses: [],
  };
  // 逐条事件归类：保持事件原有顺序，未知类型不产生私密事实
  for (const e of events) collectFact(e, isEn, buckets);
  lines.push(...privateFactLines(buckets, player.role, isEn));
  return lines;
}

/**
 * 渲染某单日的公开硬事实行
 * @param {object} game - 对局实例
 * @param {Array<object>} dayEvents - 当天可见事件
 * @returns {Array<string>} 渲染后的文本行列表
 */
function dayFacts(game, dayEvents) {
  const lines = [];
  for (const e of dayEvents) {
    if (NOISE_TYPES.has(e.type)) continue;
    if (e.type === 'speech' || e.type === 'phase') continue;
    if (e.type === 'claim') continue;
    const line = spotlightEvent(game, e, renderEvent(game, e, game?.contentLocale));
    if (line && line.trim()) lines.push(`  ${line}`);
  }
  return lines;
}

/**
 * 渲染"夜间出局座位"脊柱结论位（列出全部出局座位号）
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 结论位文本
 */
function deathsBit(d, isEn) { return pick(isEn, `Night: Seats ${d.deaths.map((x) => x.seat).join(', ')} eliminated`, `夜里 ${d.deaths.map((x) => `${x.seat}号`).join('、')} 出局`); }

/**
 * 渲染"自爆"脊柱结论位（带人自爆写明被带走的座位）
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 结论位文本
 */
function explodeBit(d, isEn) { return pick(isEn, d.target ? `Self-reveal takes Seat ${d.target}` : 'Self-reveal', d.target ? `自爆带走 ${d.target}号` : '自爆'); }

/**
 * 渲染"翻牌"脊柱结论位（中英各自本地化角色名）
 * @param {object} d - 事件数据
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 结论位文本
 */
function roleRevealBit(d, isEn) { return pick(isEn, `Revealed: Seat ${d.seat}=${roleName(d.role, 'en-US')}`, `翻牌 ${d.seat}号=${roleName(d.role)}`); }

/**
 * 收集事件的"身份与警徽"类脊柱结论（警长当选 / 翻牌 / 白痴翻牌 / 骑士决斗）
 * @param {object} e - 事件
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string|null} 结论位文本；不适用时返回 null
 */
function spineIdentityBit(e, isEn) {
  const d = e.data || {};
  if (e.type === 'sheriff_elected' && d.seat) return pick(isEn, `Sheriff: Seat ${d.seat}`, `警长 ${d.seat}号`);
  if (e.type === 'role_reveal' && d.seat) return roleRevealBit(d, isEn);
  if (e.type === 'idiot_save' && d.seat) return pick(isEn, `Idiot revealed: Seat ${d.seat}`, `白痴翻牌 ${d.seat}号`);
  if (e.type === 'duel') return pick(isEn, 'Knight duel', '骑士决斗');
  return null;
}

/**
 * 收集事件的"出局与击杀"类脊柱结论（夜间死亡 / 开枪 / 自爆）
 * @param {object} e - 事件
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string|null} 结论位文本；不适用时返回 null
 */
function spineCasualtyBit(e, isEn) {
  const d = e.data || {};
  if (e.type === 'deaths' && Array.isArray(d.deaths) && d.deaths.length) return deathsBit(d, isEn);
  if (e.type === 'shoot' && d.target) return pick(isEn, `Shot: Seat ${d.target}`, `枪杀 ${d.target}号`);
  if (e.type === 'explode') return explodeBit(d, isEn);
  return null;
}

/**
 * 取亮票前两名（排除 0 号与 0 票；票数相同时按对象键序保持稳定）
 * @param {object} tally - 票数映射
 * @returns {Array<[string, number]>} 前两名票型
 */
function topVotes(tally) {
  // 先滤掉无效项，再按票数降序取前两名
  return Object.entries(tally).filter(([k, n]) => k !== '0' && n > 0).sort((a, b) => b[1] - a[1]).slice(0, 2);
}

/**
 * 渲染一行亮票结论（只列票数最高的两席）
 * @param {Array<[string, number]>} top - 前两名票型
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 亮票结论行
 */
function voteBitText(top, isEn) { return pick(isEn, `Votes: ${top.map(([s, n]) => `Seat ${s} (${n} votes)`).join(', ')}`, `亮票 ${top.map(([s, n]) => `${s}号${n}票`).join('、')}`); }

/**
 * 收集单条事件的亮票结论（最多累计最近三次亮票，超出时丢弃最早一次）
 * @param {object} e - 事件
 * @param {Array<string>} votes - 亮票结论数组（就地追加）
 * @param {boolean} isEn - 是否为英文环境
 * @returns {void}
 */
function spineVoteBit(e, votes, isEn) {
  const d = e.data || {};
  if (e.type !== 'vote_reveal' || !d.tally) return;
  const top = topVotes(d.tally);
  if (!top.length) return;
  votes.push(voteBitText(top, isEn));
  if (votes.length > 3) votes.shift();
}

/**
 * 按顺序拼接脊柱结论位；累计长度超过 120 时截断并注明结论位总数
 * @param {Array<string>} parts - 结论位列表
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 拼接结果
 */
function assembleSpine(parts, isEn) {
  const sep = isEn ? '; ' : '；';
  let out = '';
  for (const p of parts) {
    if (out && (out + sep + p).length > 120) return pick(isEn, `${out}; ... (${parts.length} total)`, `${out}；…（共 ${parts.length} 条）`);
    out = out ? `${out}${sep}${p}` : p;
  }
  return out;
}

/**
 * 生成当天的决定性硬事实结论脊柱（一天一行，代码生成，永不裁剪）
 * @param {object} game - 对局实例
 * @param {Array<object>} dayEvents - 当天事件列表
 * @returns {string} 压缩结论行
 */
function daySpine(game, dayEvents) {
  const isEn = String(game?.contentLocale || '').startsWith('en');
  const votes = [];
  const bits = [];
  for (const e of dayEvents) {
    const bit = spineIdentityBit(e, isEn) || spineCasualtyBit(e, isEn);
    if (bit) bits.push(bit);
    spineVoteBit(e, votes, isEn);
  }
  return assembleSpine([...bits, ...votes], isEn);
}

/**
 * 从事件数据里挑出可安全进提示词的标量字段（数值 / 布尔 / 纯小写标识串）
 * @param {object} e - 事件
 * @returns {object} 过滤后的数据对象
 */
function skeletonData(e) {
  // 字段名与类型双重白名单：自由文本（含玩家发言）一律不进兜底文本
  return Object.fromEntries(Object.entries(e.data || {}).filter(([key, value]) => SKELETON_FIELDS_EN.includes(key)
    && (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' && /^[a-z_]+$/.test(value))));
}

/**
 * 清空对象的自有可枚举键（用于按事件类型重建白名单字段，避免残留未校验字段）
 * @param {object} obj - 目标对象
 * @returns {void}
 */
function clearKeys(obj) {
  // 逐键删除：只处理自有可枚举键
  for (const key of Object.keys(obj)) delete obj[key];
}

/**
 * 归一化 deaths 事件的座位列表：去重并只保留合法座位号
 * @param {object} e - 事件
 * @param {object} game - 对局实例
 * @returns {Array<number>|null} 合法座位号列表；一个都没有时返回 null
 */
function skeletonDeathSeats(e, game) {
  const raw = Array.isArray(e.data?.deaths) ? e.data.deaths : [];
  // 先取座位号，再去重并过滤掉非整数与越界值（含 undefined）
  const seats = [...new Set(raw.map((item) => item?.seat).filter((seat) => Number.isInteger(seat) && seat > 0 && seat <= game.players.length))];
  return seats.length ? seats : null;
}

/**
 * 取 seer_check 的查验结果（布尔 isWolf 优先，其次显式 result 字段）
 * @param {object} d - 事件数据
 * @returns {string|null} 'wolf' / 'good'；无法判定时返回 null
 */
function seerResultOf(d) {
  if (typeof d?.isWolf === 'boolean') return d.isWolf ? 'wolf' : 'good';
  if (d && !Object.hasOwn(d, 'isWolf') && ['wolf', 'good'].includes(d.result)) return d.result;
  return null;
}

/**
 * 归一化 seer_check 事件：目标必须是合法座位号且结果可判定，否则该事件不进骨架
 * @param {object} e - 事件
 * @param {object} game - 对局实例
 * @returns {{target: number, result: string}|null} 归一化结果；不合法时返回 null
 */
function skeletonSeerResult(e, game) {
  const result = seerResultOf(e.data);
  if (!Number.isInteger(e.data?.target) || e.data.target < 1 || e.data.target > game.players.length || !result) return null;
  return { target: e.data.target, result };
}

/**
 * 归一化 gargoyle_check 事件：目标必须是合法座位号且带角色字段，否则该事件不进骨架
 * @param {object} e - 事件
 * @param {object} game - 对局实例
 * @returns {{target: number, role: string}|null} 归一化结果；不合法时返回 null
 */
function skeletonGargoyle(e, game) {
  if (!Number.isInteger(e.data?.target) || e.data.target < 1 || e.data.target > game.players.length || !e.data?.role) return null;
  return { target: e.data.target, role: e.data.role };
}

/**
 * 按事件类型把数据归一化为骨架允许的形状；返回 false 表示该事件整条剔除
 * @param {object} e - 事件
 * @param {object} game - 对局实例
 * @param {object} data - 已按字段白名单过滤的数据对象（就地改写）
 * @returns {boolean} 是否保留该事件
 */
function normalizeSkeletonData(e, game, data) {
  if (e.type === 'deaths') {
    const seats = skeletonDeathSeats(e, game);
    if (!seats) return false;
    clearKeys(data);
    data.seats = seats;
  } else if (e.type === 'seer_check') {
    const r = skeletonSeerResult(e, game);
    if (!r) return false;
    clearKeys(data);
    data.target = r.target;
    data.result = r.result;
  } else if (e.type === 'gargoyle_check') {
    const r = skeletonGargoyle(e, game);
    if (!r) return false;
    clearKeys(data);
    data.target = r.target;
    data.role = r.role;
  } else if (e.type === 'gravedigger_info') {
    clearKeys(data);
    data.target = e.data?.target;
    data.isWolf = e.data?.isWolf;
  }
  return true;
}

/**
 * 把一条事件渲染成英文兜底骨架里的一行；事件不合法时返回 null（由调用方剔除）
 * @param {object} e - 事件
 * @param {object} game - 对局实例
 * @returns {string|null} 骨架行
 */
function skeletonLineEn(e, game) {
  const data = skeletonData(e);
  if (!normalizeSkeletonData(e, game, data)) return null;
  return `Event ${e.seq}: ${e.type}, actor ${e.actor || 'system'}, ${JSON.stringify(data)}`;
}

/**
 * 反思失败时的确定性事实骨架兜底
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {number} day - 天数
 * @returns {string} 事实骨架纯文本
 */
function skeletonDigest(game, ledger, day) {
  const evs = ledger.byDay.get(day) || [];
  if (game.contentLocale === 'en-US') {
    // 英文分支：只输出白名单类型与白名单字段，并明示"不重建信念"
    const facts = evs.filter((e) => SKELETON_TYPES_EN.has(e.type)).map((e) => skeletonLineEn(e, game)).filter(Boolean);
    return `Day ${day} factual fallback. Beliefs are not reconstructed.\n${facts.join('\n') || 'No visible structured facts.'}`;
  }
  const facts = dayFacts(game, evs);
  const mine = [];
  for (const e of evs) {
    if (MY_ACTION_TYPES.includes(e.type)) {
      const line = spotlightEvent(game, e, renderEvent(game, e));
      if (line) mine.push(`  ${line}`);
    }
  }
  return [`（第${day}天事实骨架）`, facts.length ? facts.join('\n') : '  （无公开事实）', mine.length ? '我的行动：\n' + mine.join('\n') : ''].filter(Boolean).join('\n');
}

module.exports = {
  NOISE_TYPES,
  roleName,
  privateLedger,
  dayFacts,
  daySpine,
  skeletonDigest,
};
