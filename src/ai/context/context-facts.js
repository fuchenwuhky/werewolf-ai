/**
 * context-facts.js — AI 上下文事实提取器与结构化硬事实脊柱
 *
 * 负责解析可见事件流中玩家已确知的私密信息（队友/查验/刀口/技能历史）、
 * 按日提取公开硬事实与不可裁剪的每日硬事实脊柱（daySpine），
 * 以及反思失败时的确定性事实骨架（skeletonDigest）。
 */
'use strict';

const { renderEvent } = require('../../engine/render/render');
const { spotlightEvent } = require('../agent/persona/spotlight');

const NOISE_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'vote_progress', 'ai_status']);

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
 * 从玩家可见事件中提取已确知的私密信息（私密账本）
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {Array<object>} events - 可见事件列表
 * @returns {Array<string>} 私密事实条目文本列表
 */
function privateLedger(game, player, events) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const lines = [];
  const role = player.role;
  if (game.wolves().some((w) => w.seat === player.seat)) {
    const formatMate = (w) => {
      const name = w.englishName || w.name;
      const safe = name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : '';
      return isEn ? `Seat ${w.seat}${safe}` : `${w.seat}号${w.name}`;
    };
    const mates = game.matesOf(player).filter((w) => w.alive).map(formatMate);
    const dead = game.matesOf(player).filter((w) => !w.alive).map(formatMate);
    if (isEn) {
      const label = role === 'hiddenwolf' ? 'Known wolf teammates (they do not know you)' : 'Wolf teammates';
      lines.push(`${label}: ${mates.join(', ') || '(none alive)'}${dead.length ? ` (Eliminated: ${dead.join(', ')})` : ''}`);
    } else {
      const label = role === 'hiddenwolf' ? '你已知的狼队队友（他们不知道你）' : '狼队队友';
      lines.push(`${label}：${mates.join('、') || '（无存活）'}${dead.length ? `（已出局：${dead.join('、')}）` : ''}`);
    }
  }
  if (role === 'hiddenwolf') {
    const hasKnife = game.nightWolves().some(p => p.seat === player.seat);
    if (isEn) {
      lines.push(`Hidden wolf attack authority: ${hasKnife ? 'All other wolves eliminated; you took over attacks. Target by system task.' : 'Not taken over yet. Cannot participate in wolf channel or learn attack target.'}`);
    } else {
      lines.push(`隐狼刀权：${hasKnife ? '其他狼人已全部出局，你已接刀；本夜目标只以系统任务为准' : '当前未接刀，不能参与狼聊或得知狼刀目标'}`);
    }
  }
  if (role === 'crow' && game.lastCurseMap[player.seat]) {
    if (isEn) {
      lines.push(`Last night curse target: Seat ${game.lastCurseMap[player.seat]}${game.rules.crowNoRepeat ? ' (cannot repeat tonight)' : ''}`);
    } else {
      lines.push(`上夜诅咒目标：${game.lastCurseMap[player.seat]}号${game.rules.crowNoRepeat ? '（本夜不可再选）' : ''}`);
    }
  }
  if (game.crush && game.crush[player.seat]) {
    const t = game.player(game.crush[player.seat]);
    if (t) {
      if (isEn) {
        const name = t.englishName || t.name;
        const safe = name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : '';
        lines.push(`Bonded Admirer target: Seat ${t.seat}${safe}${t.alive ? '' : ' (eliminated; bond still active)'} - Win condition bonded to them; infer their faction yourself.`);
      } else {
        lines.push(`你的暗恋对象：${t.seat}号${t.name}${t.alive ? '' : '（已出局，绑定依然有效）'}——胜负阵营与他绑定，他的阵营需你自行推断`);
      }
    }
  }
  const kills = [];
  const checks = [];
  const gargoyleChecks = [];
  const gravediggerInfos = [];
  const potions = [];
  const guards = [];
  const dreams = [];
  const charms = [];
  const curses = [];
  for (const e of events) {
    const d = e.data || {};
    if (isEn) {
      if (e.type === 'wolf_kill') kills.push(`Night ${e.day} -> ${d.target ? 'Seat ' + d.target : 'empty attack'}`);
      else if (e.type === 'seer_check') checks.push(`Night ${e.day} checked Seat ${d.target}: ${d.isWolf ? 'wolf' : 'good'}`);
      else if (e.type === 'gargoyle_check') gargoyleChecks.push(`Night ${e.day} checked Seat ${d.target}: ${roleName(d.role, 'en-US')}`);
      else if (e.type === 'gravedigger_info') gravediggerInfos.push(`Night ${e.day} learned previous exile Seat ${d.target || 'none'}: ${d.target ? (d.isWolf ? 'wolf' : 'good') : 'no exile'}`);
      else if (e.type === 'witch_action') potions.push(`Night ${e.day} ${d.antidote ? `antidote on Seat ${d.killTarget}` : 'no antidote'}${d.poison ? `, poison on Seat ${d.poison}` : ''}`);
      else if (e.type === 'night_guard') guards.push(`Night ${e.day} guarded ${d.target ? 'Seat ' + d.target : 'no one'}`);
      else if (e.type === 'night_dream') dreams.push(`Night ${e.day} dreamwalked Seat ${d.target}`);
      else if (e.type === 'wolfbeauty_charm') charms.push(`Night ${e.day} charmed Seat ${d.target}`);
      else if (e.type === 'crow_curse') curses.push(`Night ${e.day} cursed Seat ${d.target}`);
    } else {
      if (e.type === 'wolf_kill') kills.push(`第${e.day}夜→${d.target ? d.target + '号' : '空刀'}`);
      else if (e.type === 'seer_check') checks.push(`第${e.day}夜验 ${d.target}号：${d.isWolf ? '狼人' : '好人'}`);
      else if (e.type === 'gargoyle_check') gargoyleChecks.push(`第${e.day}夜验 ${d.target}号具体身份：${roleName(d.role, 'zh-CN')}`);
      else if (e.type === 'gravedigger_info') gravediggerInfos.push(`第${e.day}夜验前日放逐 ${d.target ? d.target + '号' : '无'}${d.target ? `：${d.isWolf ? '狼人' : '好人'}` : ''}`);
      else if (e.type === 'witch_action') potions.push(`第${e.day}夜 ${d.antidote ? `解药救${d.killTarget}号` : '未救'}${d.poison ? `、毒${d.poison}号` : ''}`);
      else if (e.type === 'night_guard') guards.push(`第${e.day}夜守 ${d.target ? d.target + '号' : '空'}`);
      else if (e.type === 'night_dream') dreams.push(`第${e.day}夜摄梦 ${d.target}号`);
      else if (e.type === 'wolfbeauty_charm') charms.push(`第${e.day}夜魅惑 ${d.target}号`);
      else if (e.type === 'crow_curse') curses.push(`第${e.day}夜诅咒 ${d.target}号`);
    }
  }
  if (isEn) {
    if (kills.length && role !== 'whitewolfking') lines.push(`Wolf attack history: ${kills.join(', ')}`);
    if (checks.length) lines.push(`Seer check history: ${checks.join(', ')}`);
    if (gargoyleChecks.length) lines.push(`Gargoyle check history: ${gargoyleChecks.join(', ')}`);
    if (gravediggerInfos.length) lines.push(`Gravedigger info history: ${gravediggerInfos.join(', ')}`);
    if (potions.length) lines.push(`Potion history: ${potions.join(', ')}`);
    if (guards.length) lines.push(`Guard history: ${guards.join(', ')}`);
    if (dreams.length) lines.push(`Dreamer history: ${dreams.join(', ')} (2 consecutive nights on same player causes death)`);
    if (charms.length) lines.push(`Current charm: ${charms[charms.length - 1]} (each charm overrides previous)`);
    if (curses.length) lines.push(`Curse history: ${curses.join(', ')} (latest curse takes effect next day)`);
  } else {
    if (kills.length && role !== 'whitewolfking') lines.push(`狼队历史刀口：${kills.join('，')}`);
    if (checks.length) lines.push(`查验记录：${checks.join('，')}`);
    if (gargoyleChecks.length) lines.push(`石像鬼查验记录：${gargoyleChecks.join('，')}`);
    if (gravediggerInfos.length) lines.push(`守墓人验尸记录：${gravediggerInfos.join('，')}`);
    if (potions.length) lines.push(`用药记录：${potions.join('，')}`);
    if (guards.length) lines.push(`守护记录：${guards.join('，')}`);
    if (dreams.length) lines.push(`摄梦记录：${dreams.join('，')}（连续两晚同一人则其死亡）`);
    if (charms.length) lines.push(`当前魅惑：${charms[charms.length - 1]}（每次魅惑覆盖之前）`);
    if (curses.length) lines.push(`诅咒记录：${curses.join('，')}（最新诅咒次日生效）`);
  }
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
    const d = e.data || {};
    if (e.type === 'deaths' && Array.isArray(d.deaths) && d.deaths.length) {
      bits.push(isEn ? `Night: Seats ${d.deaths.map((x) => x.seat).join(', ')} eliminated` : `夜里 ${d.deaths.map((x) => `${x.seat}号`).join('、')} 出局`);
    } else if (e.type === 'vote_reveal' && d.tally) {
      const top = Object.entries(d.tally)
        .filter(([k, n]) => k !== '0' && n > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2);
      if (top.length) {
        votes.push(isEn ? `Votes: ${top.map(([s, n]) => `Seat ${s} (${n} votes)`).join(', ')}` : `亮票 ${top.map(([s, n]) => `${s}号${n}票`).join('、')}`);
        if (votes.length > 3) votes.shift();
      }
    } else if (e.type === 'sheriff_elected' && d.seat) {
      bits.push(isEn ? `Sheriff: Seat ${d.seat}` : `警长 ${d.seat}号`);
    } else if (e.type === 'role_reveal' && d.seat) {
      bits.push(isEn ? `Revealed: Seat ${d.seat}=${roleName(d.role, isEn ? 'en-US' : 'zh-CN')}` : `翻牌 ${d.seat}号=${roleName(d.role)}`);
    } else if (e.type === 'idiot_save' && d.seat) {
      bits.push(isEn ? `Idiot revealed: Seat ${d.seat}` : `白痴翻牌 ${d.seat}号`);
    } else if (e.type === 'shoot' && d.target) {
      bits.push(isEn ? `Shot: Seat ${d.target}` : `枪杀 ${d.target}号`);
    } else if (e.type === 'explode') {
      bits.push(isEn ? (d.target ? `Self-reveal takes Seat ${d.target}` : 'Self-reveal') : (d.target ? `自爆带走 ${d.target}号` : '自爆'));
    } else if (e.type === 'duel') {
      bits.push(isEn ? 'Knight duel' : '骑士决斗');
    }
  }
  const parts = [...bits, ...votes];
  const sep = isEn ? '; ' : '；';
  let out = '';
  for (const p of parts) {
    if (out && (out + sep + p).length > 120) return isEn ? `${out}; ... (${parts.length} total)` : `${out}；…（共 ${parts.length} 条）`;
    out = out ? `${out}${sep}${p}` : p;
  }
  return out;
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
    const types = new Set([
      'death', 'deaths', 'role_reveal', 'sheriff_elected', 'sheriff_none', 'vote_result', 'vote_cast',
      'wolf_kill', 'seer_check', 'witch_action', 'night_guard', 'night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush',
      'gargoyle_check', 'gravedigger_info',
    ]);
    const facts = evs.filter(e => types.has(e.type)).map(e => {
      const data = Object.fromEntries(Object.entries(e.data || {}).filter(([key, value]) =>
        ['target', 'result', 'to', 'seat', 'role', 'cause', 'antidote', 'poison', 'winner'].includes(key)
        && (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' && /^[a-z_]+$/.test(value))));
      if (e.type === 'deaths') {
        const seats = [...new Set((Array.isArray(e.data?.deaths) ? e.data.deaths : []).map(item => item?.seat)
          .filter(seat => Number.isInteger(seat) && seat > 0 && seat <= game.players.length))];
        if (!seats.length) return null;
        for (const key of Object.keys(data)) delete data[key];
        data.seats = seats;
      }
      if (e.type === 'seer_check') {
        const result = typeof e.data?.isWolf === 'boolean' ? (e.data.isWolf ? 'wolf' : 'good')
          : e.data && !Object.hasOwn(e.data, 'isWolf') && ['wolf', 'good'].includes(e.data.result) ? e.data.result : null;
        if (!Number.isInteger(e.data?.target) || e.data.target < 1 || e.data.target > game.players.length || !result) return null;
        for (const key of Object.keys(data)) delete data[key];
        data.target = e.data.target;
        data.result = result;
      }
      if (e.type === 'gargoyle_check') {
        if (!Number.isInteger(e.data?.target) || e.data.target < 1 || e.data.target > game.players.length || !e.data?.role) return null;
        for (const key of Object.keys(data)) delete data[key];
        data.target = e.data.target;
        data.role = e.data.role;
      }
      if (e.type === 'gravedigger_info') {
        for (const key of Object.keys(data)) delete data[key];
        data.target = e.data?.target;
        data.isWolf = e.data?.isWolf;
      }
      return `Event ${e.seq}: ${e.type}, actor ${e.actor || 'system'}, ${JSON.stringify(data)}`;
    }).filter(Boolean);
    return `Day ${day} factual fallback. Beliefs are not reconstructed.\n${facts.join('\n') || 'No visible structured facts.'}`;
  }
  const facts = dayFacts(game, evs);
  const mine = [];
  for (const e of evs) {
    if (['wolf_kill', 'seer_check', 'witch_action', 'night_guard', 'vote_cast',
      'night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush',
      'gargoyle_check', 'gravedigger_info'].includes(e.type)) {
      const line = spotlightEvent(game, e, renderEvent(game, e));
      if (line) mine.push(`  ${line}`);
    }
  }
  return [
    `（第${day}天事实骨架）`,
    facts.length ? facts.join('\n') : '  （无公开事实）',
    mine.length ? '我的行动：\n' + mine.join('\n') : '',
  ].filter(Boolean).join('\n');
}

module.exports = {
  NOISE_TYPES,
  roleName,
  privateLedger,
  dayFacts,
  daySpine,
  skeletonDigest,
};
