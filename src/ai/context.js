/**
 * context.js — AI 上下文组装器（局面快照 + 分层记忆）
 *
 * 三层记忆（每次决策 = 一次性组装，不再 append-only 重放全部历史）：
 *   L1 纪要层：过去每天的反思摘要（agent 持有，跨天惰性生成；LLM 生成，失败降级为事实骨架）
 *   L2 实录层：昨天 + 今天的全部可见事件逐字实录（窗口滚动，当日只增）
 *   快照+任务：局面快照（代码实时计算，零幻觉）+ 当前任务指令
 *
 * 组装顺序 = 缓存前缀稳定性优先级：稳定（system/L1/昨日）在前，易变（快照）最后。
 * 隔离原则：一切"知道什么"只从 game.visibleEvents(seat) 聚合，隔离性由构造保证。
 * 时间原则：时钟/天数/阶段全部由代码给出并标注 ◆ 新事件，模型不再自行拼时间线。
 */
'use strict';
const { renderEvent, PHASE_LABEL } = require('../engine/render');
const { spotlightEvent } = require('./spotlight');
const { estimateTokens } = require('./tokens');
const { selectMemory, MEMORY_HEADER } = require('./memory');
const { renderClaim } = require('../engine/claims');

/** 公开宣称分区最多保留的"查验/用药"条数（自认身份每座位只留最近一次，不占这个额度） */
const CLAIM_KEEP = 12;

const NOISE_TYPES = new Set(['await_input', 'ai_thinking', 'llm_error', 'ai_reasoning', 'vote_progress', 'ai_status']);
// 快速任务：低思考强度即可胜任的结构化决策（配合局面快照，无需自行拼时间线）
// lastwords：遗言是一次性短内容，high 档推理曾出现 7k tokens/286s 的极差体验，策略菜单已由提示词托底
const FAST_TASKS = new Set([
  'wolf_propose', 'wolf_chat', 'wolf_kill', 'night_guard', 'seer_check', 'witch',
  'sheriff_run', 'sheriff_vote', 'vote', 'pk_vote', 'shoot', 'badge_pass',
  'direction', 'explode_check', 'duel_check', 'lastwords',
  'night_dream', 'crow_curse', 'wolfbeauty_charm', 'admirer_crush',
  'gargoyle_check', 'gravedigger_confirm',
]);

/** 任务分层：发言类用主思考强度，快速任务用 fastEffort */
function taskEffort(task, cfg) {
  return FAST_TASKS.has(task) ? (cfg.fastEffort || 'low') : (cfg.reasoningEffort || 'low');
}
/** 任务分层输出上限：快速任务压低上限降低最坏延迟；发言档封顶 12000 压思考失控的极值尾巴（实测最长 218s） */
function taskMaxTokens(task, cfg) {
  if (FAST_TASKS.has(task)) return cfg.fastMaxTokens || 8000;
  return Math.min(cfg.maxTokens || 16000, 12000);
}

/**
 * 分任务模型（A2）：快速任务可用更小更快的模型（cfg.modelFast），留空则统一用主模型。
 *
 * 为什么值：快速任务（夜晚行动/投票/警竞）决策空间很小，却占掉一半以上的调用次数；
 * 用大模型跑它们主要是在等首字。它们的输出都要过 enum 校验，模型再弱也不会让引擎出错。
 * 发言类必须留在主模型上 —— 那是玩家唯一会逐字阅读的东西。
 */
function taskModel(task, cfg) {
  const fast = cfg && cfg.modelFast;
  return FAST_TASKS.has(task) && fast ? fast : (cfg && cfg.model);
}

/**
 * 分任务软超时（A3）：发言类给足、结构化微决策压死。
 *
 * 旧配置只有一个 6 分钟的全局上限，等于"每个任务都可能等 6 分钟"——
 * 实测一次卡住的发言就能让整局观感变成死机。cfg.timeoutMs 保留为硬上限兜底（取 min）。
 * 反思/纪要类不在 FAST_TASKS 里，按发言档给足（它们在日切后台跑，但同样不该无限等）。
 */
function taskTimeoutMs(task, cfg) {
  const slow = Number(cfg.slowTimeoutMs) > 0 ? Number(cfg.slowTimeoutMs) : 90000;
  const fast = Number(cfg.fastTimeoutMs) > 0 ? Number(cfg.fastTimeoutMs) : 30000;
  const hard = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 360000;
  return Math.min(FAST_TASKS.has(task) ? fast : slow, hard);
}

/** 聚合某玩家视角的全部可见事件 → 结构化账本（隔离性由 visibleEvents 保证） */
function aggregate(game, player, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  // day 0 = 发牌阶段：身份在 system、队友在私密账本中另行给出，事件本身不进任何上下文分区
  const events = (visibleEvents || game.visibleEvents(player.seat, 0))
    .filter((e) => e.seq <= visibleUntilSeq && !NOISE_TYPES.has(e.type) && e.day !== 0);
  const byDay = new Map(); // day -> [events]
  for (const e of events) {
    const d = e.day;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(e);
  }
  return { events, byDay };
}

function roleName(rid, locale) {
  if (locale && String(locale).startsWith('en')) {
    const Content = require('../../web/shared/content-locale');
    const { ROLES } = require('../engine/roles');
    return Content.roleName(rid, ROLES[rid], 'en-US');
  }
  const { ROLES } = require('../engine/roles');
  return (ROLES[rid] && ROLES[rid].name) || rid;
}

/** 私密账本：从自己的可见事件里提取"你确知"的硬信息 */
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

/** 公开硬事实时间线（某一天的行，确定性渲染） */
function dayFacts(game, dayEvents) {
  const lines = [];
  for (const e of dayEvents) {
    if (NOISE_TYPES.has(e.type)) continue;
    if (e.type === 'speech' || e.type === 'phase') continue; // 发言进实录层，阶段标题由分区头承担
    if (e.type === 'claim') continue; // 宣称不是硬事实，单独成区（见 claimSection）
    const line = spotlightEvent(game, e, renderEvent(game, e, game?.contentLocale));
    if (line && line.trim()) lines.push(`  ${line}`);
  }
  return lines;
}

/**
 * 每天的"决定性结论"压成一行 —— 硬事实**脊柱**。
 *
 * 为什么需要它：逐条明细会随天数无限增长，长局里必然要被裁；而"第 3 天到底是谁被票走的"
 * 这种结论是**不能因为对局长就消失**的。所以事实分两层（和卡框的粗/细档同理）：
 *   · 脊柱（本函数）：一天一行，代码生成，永不裁剪；
 *   · 明细（`dayFacts`）：逐条事件行，只保最近几天。
 * 只用引擎自己发过的事件，不做任何推断。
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
      // 一天可能有多轮亮票（平票 PK）；只留最后 3 轮 —— 结论以最终那轮为准，
      // 否则"每天一行"会被同一天的多次 PK 撑爆（实测 20 轮亮票 ≈ 2600 token）。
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
  // 硬上限：脊柱是"永不裁剪"的，所以它自己必须有界（否则预算约束形同虚设）
  let out = '';
  for (const p of parts) {
    if (out && (out + sep + p).length > 120) return isEn ? `${out}; ... (${parts.length} total)` : `${out}；…（共 ${parts.length} 条）`;
    out = out ? `${out}${sep}${p}` : p;
  }
  return out;
}

/** 局面快照：时钟 + 座位 + 确知/不知 + 公开硬事实 + 新事件清单（易变区，放最末保证缓存前缀稳定） */
function renderSnapshot(game, player, ledger, request, lastSeq = 0, suspicion = null, opts = {}) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const Content = require('../../web/shared/content-locale');
  const phaseName = isEn ? Content.phase(game.phase, {}, 'en-US') : (PHASE_LABEL[game.phase] || game.phase);
  const head = isEn
    ? `[Game Snapshot] Current time: Day ${game.day} · ${phaseName}${request && request.task === 'speech' ? ' (Speeches in progress)' : ''} - Only this snapshot defines "now" as authoritative fact.`
    : `【局面快照】当前时刻：第 ${game.day} 天 · ${phaseName}${request && request.task === 'speech' ? '（正在逐个发言）' : ''} —— 一切以本快照为准，这是"现在"的唯一事实。`;
  const seatLine = game.players
    .map((p) => {
      if (isEn) {
        const name = p.englishName || p.name || '';
        const safe = name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : '';
        const bits = [`Seat ${p.seat}${safe}${p.seat === player.seat ? ' (You)' : ''}`];
        if (p.isSheriff) bits.push('👑Sheriff');
        if (p.role && p.revealed) bits.push(`Revealed:${roleName(p.role, 'en-US')}`);
        if (!p.alive) bits.push('Eliminated');
        else if (p.seat === player.seat) bits.push('Alive');
        return bits.join(' ');
      }
      const bits = [`${p.seat}号${p.name}${p.seat === player.seat ? '（你）' : ''}`];
      if (p.isSheriff) bits.push('👑警长');
      if (p.role && p.revealed) bits.push(`已翻牌:${roleName(p.role)}`);
      if (!p.alive) bits.push('出局');
      else if (p.seat === player.seat) bits.push('存活');
      return bits.join(' ');
    })
    .join(isEn ? '; ' : '；');
  const secret = privateLedger(game, player, ledger.events);
  const susEntries = suspicion ? Object.entries(suspicion).filter(([, v]) => Number.isFinite(v)) : [];
  const belief = susEntries.length
    ? (isEn
        ? `Your current beliefs (subject to error, not engine facts or private checks; +100 strongly suspected wolf / 0 unknown / -100 strongly inclined good; updated during reflection): ${susEntries.map(([s, v]) => `Seat ${s} ${v > 0 ? '+' : ''}${v}`).join(', ')}`
        : `你当前的信念（可错，不是引擎事实或私密查验；+100 极怀疑狼 / 0 未知 / -100 极倾向好人，随反思更新）：${susEntries.map(([s, v]) => `${s}号${v > 0 ? '+' : ''}${v}`).join('、')}`)
    : '';
  const youKnow = secret.length ? secret.map((s) => `  · ${s}`).join('\n') : (isEn ? '  · (No private information yet)' : '  · （暂无私密信息）');
  const notKnow = [];
  if (isEn) {
    notKnow.push('True roles of unrevealed players - at night you receive only explicit system events, and know nothing else');
    if (player.role !== 'seer') notKnow.push('Anyone else’s check results (unless explicitly claimed by them)');
    notKnow.push('Events not recorded in the log - if it is not in the log, it did not happen');
  } else {
    notKnow.push('未翻牌玩家的真实身份——夜里你只获得系统明确告诉你的信息，其余一概不知');
    if (player.role !== 'seer') notKnow.push('任何人的查验结果（除非对方主动声称）');
    notKnow.push('已经过去的时间里"本应发生但日志中没有"的事——日志里没有就是没发生');
  }
  const days = [...ledger.byDay.keys()].sort((a, b) => a - b);
  // ① 脊柱：每天一行结论，永不裁剪（事实不能因为对局长就消失）
  const spine = [];
  for (const d of days) {
    const s = daySpine(game, ledger.byDay.get(d) || []);
    if (s) spine.push(isEn ? `  Day ${d} conclusion: ${s}` : `  第${d}天·结论：${s}`);
  }
  const spineBlock = spine.length
    ? (isEn
        ? `Public hard facts timeline:\n  Daily spine (code-generated, never trimmed):\n${spine.join('\n')}`
        : `公开硬事实时间线：\n  每日脊柱（代码生成，永不裁剪）：\n${spine.join('\n')}`)
    : '';
  // 公开宣称（B2）：与硬事实**物理隔开** —— "某人说过什么"是事实，"他说的内容"不是。
  // 有界策略：每个座位只留**最近一次**自认身份 + 最近 N 条查验/用药宣称，其余折叠并写明条数；
  // 不设界的话，从第 3 天起账本就会变成上下文里最大的噪声源。
  const claimEvents = ledger.events.filter((e) => e.type === 'claim');
  const selfLatest = new Map();
  const verified = [];
  for (const e of claimEvents) {
    const d = e.data || {};
    if (!d.subject) selfLatest.set(e.actor, e); // subject=0：自认身份
    else verified.push(e);
  }
  const lineOf = (e) => (isEn
    ? `  · Day ${(e.data && e.data.day) || e.day} Seat ${e.actor} ${renderClaim(e.data || {}, 'en-US')}`
    : `  · 第${(e.data && e.data.day) || e.day}天 ${e.actor}号 ${renderClaim(e.data || {})}`);
  const selfLines = [...selfLatest.values()].sort((a, b) => (a.seq || 0) - (b.seq || 0)).map(lineOf);
  const recentClaims = verified.slice(-CLAIM_KEEP);
  const claimLines = [...selfLines, ...recentClaims.map(lineOf)];
  const claimNote = verified.length > recentClaims.length
    ? (isEn ? `  (Earlier ${verified.length - recentClaims.length} claims omitted)` : `  （更早的 ${verified.length - recentClaims.length} 条宣称已省略）`)
    : '';
  const claimSection = claimLines.length
    ? (isEn
        ? 'Public claims (unverified: the following is only what someone claimed, not proof of truth; judge veracity yourself):\n' + [...claimLines, claimNote].filter(Boolean).join('\n')
        : '公开宣称（未经证实：以下只是"某人这样说过"，不代表为真，真假要你自己判断）：\n' + [...claimLines, claimNote].filter(Boolean).join('\n'))
    : '';
  // ② 结构区（时钟/座位/确知/脊柱）是快照的**下限**，任何预算下都不裁 —— 先量出它的体积
  const structural = [
    head,
    isEn ? `Seats and status: ${seatLine}` : `座位与状态：${seatLine}`,
    (isEn ? 'What you know (private):\n' : '你确知（私密）：\n') + youKnow,
    belief,
    (isEn ? 'What you do not know (do not assume):\n' : '你不知道（不要臆测）：\n') + notKnow.map((s) => `  · ${s}`).join('\n'),
    spineBlock,
    // 宣称区进结构区：它是"谁说过什么"的唯一索引，被裁掉就等于把 AI 的判断依据抽走
    claimSection,
  ].filter(Boolean);
  if (opts.essentialOnly) return structural.join('\n');
  const budget = opts.tokenBudget;
  const fixedTokens = estimateTokens(structural.join('\n'));
  const room = budget != null ? Math.max(0, budget - fixedTokens) : Infinity;
  // ③ 明细：从最新的一天往前放，放不下就整段丢
  //    （最新一天在放得下时总是保留 —— 那是正在讨论的现场）
  const detailOf = (d) => {
    const f = dayFacts(game, ledger.byDay.get(d) || []);
    return f.length ? (isEn ? `  Day ${d}:\n${f.join('\n')}` : `  第${d}天：\n${f.join('\n')}`) : '';
  };
  const detailBudget = room === Infinity ? Infinity : Math.floor(room * 0.5);
  const keptDays = [];
  let detailTokens = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const block = detailOf(days[i]);
    if (!block) continue;
    const cost = estimateTokens(block);
    if (detailTokens + cost > detailBudget) continue;
    keptDays.unshift(days[i]);
    detailTokens += cost;
  }
  const detailBlocks = keptDays.map(detailOf).filter(Boolean);
  const folded = days.filter((d) => !keptDays.includes(d) && (ledger.byDay.get(d) || []).length);
  const foldedNote = folded.length
    ? (isEn
        ? `  (Day ${folded[0]}~${folded[folded.length - 1]} details folded; conclusions remain in the daily spine above)`
        : `  （第${folded[0]}~${folded[folded.length - 1]}天的逐条明细已折叠；结论仍在上面的每日脊柱里）`)
    : '';
  // ④ 事实区 = 脊柱 + 预算内的明细 + 折叠说明（明细必须真的拼进来：只算不拼等于白算）
  const factSection = spineBlock
    ? [spineBlock, ...detailBlocks, foldedNote].filter(Boolean).join('\n')
    : (detailBlocks.length ? (isEn ? `Public hard facts timeline:\n${[...detailBlocks, foldedNote].filter(Boolean).join('\n')}` : `公开硬事实时间线：\n${[...detailBlocks, foldedNote].filter(Boolean).join('\n')}`) : '');
  const fresh = ledger.events.filter((e) => e.seq > lastSeq && !NOISE_TYPES.has(e.type));
  const freshLines = fresh.map((e) => {
    const line = spotlightEvent(game, e, renderEvent(game, e, game.contentLocale));
    return line && line.trim() ? line : '';
  }).filter(Boolean);
  let freshText = '';
  if (freshLines.length) {
    const head2 = isEn ? 'New events since your last action (not in the transcript above):' : '自你上次行动后的新事件（此前实录中未出现的部分）：';
    const full = `${head2}\n${freshLines.map((l) => '  ◆ ' + l).join('\n')}`;
    // 新事件这栏会随"一次爆发"而增长（例如同轮几十条发言）；超预算时保**最近**的几条，
    // 并如实写明丢了几条 —— 反正更早的那些就在上方实录里，不写清楚反而让人以为"只有这些"。
    const freshRoom = budget != null ? Math.max(0, budget - fixedTokens - detailTokens) : Infinity;
    if (estimateTokens(full) <= freshRoom) {
      freshText = full;
    } else {
      const kept = [];
      let used = 0;
      for (let i = freshLines.length - 1; i >= 0; i--) {
        const cost = estimateTokens(freshLines[i]) + 1;
        if (used + cost > freshRoom) continue;
        kept.unshift(freshLines[i]);
        used += cost;
      }
      freshText = kept.length
        ? (isEn ? `${head2} ${freshLines.length} total, showing latest ${kept.length} (earlier events in transcript above):\n${kept.map((l) => '  ◆ ' + l).join('\n')}` : `${head2}共 ${freshLines.length} 条，此处只列最近 ${kept.length} 条（更早的见上方实录）：\n${kept.map((l) => '  ◆ ' + l).join('\n')}`)
        : (isEn ? `New events since your last action: ${freshLines.length} total, omitted due to budget (see transcript above).` : `自你上次行动后的新事件：共 ${freshLines.length} 条，预算不足未展开（见上方实录）。`);
    }
  }
  return [head, isEn ? `Seats and status: ${seatLine}` : `座位与状态：${seatLine}`, (isEn ? 'What you know (private):\n' : '你确知（私密）：\n') + youKnow, belief, (isEn ? 'What you do not know (do not assume):\n' : '你不知道（不要臆测）：\n') + notKnow.map((s) => `  · ${s}`).join('\n'), factSection, claimSection, freshText]
    .filter(Boolean)
    .join('\n');
}

/** L2 实录：days 数组内每天的可见事件逐字渲染（完全稳定，不掺任何易变标记） */
function renderTranscript(game, ledger, days) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const out = [];
  for (const d of days) {
    const evs = ledger.byDay.get(d) || [];
    if (!evs.length) continue;
    out.push(isEn ? `──── Day ${d} Transcript ────` : `──── 第${d}天实录 ────`);
    for (const e of evs) {
      if (NOISE_TYPES.has(e.type)) continue;
      const line = spotlightEvent(game, e, renderEvent(game, e, game?.contentLocale));
      if (line && line.trim()) out.push(line);
    }
  }
  return out.join('\n');
}

/** L1 纪要拼接（day→digest 有序）——不做检索，供测试与非预算路径使用 */
function renderDigests(digests, locale = 'zh-CN') {
  const days = [...digests.keys()].sort((a, b) => a - b);
  if (!days.length) return '';
  const isEn = String(locale).startsWith('en');
  const parts = [isEn ? '## Past daily reflections (L1 memory)' : MEMORY_HEADER];
  for (const d of days) parts.push(isEn ? `◆ Day ${d} digest:\n${digests.get(d)}` : `◆ 第${d}天纪要：\n${digests.get(d)}`);
  return parts.join('\n');
}

/**
 * 当前决策的「检索线索」：我正在盘谁的票 + 手头的话题 + 今日的强事实座位。
 *
 * 两个刻意的收窄（P2-5 实现时踩过）：
 *   ① **不把今天的发言者全塞进线索**。今日发言已经逐字躺在 L2 实录里，
 *      让 L1 记忆再去重复提供它们毫无价值；线索一宽，"相关度"就退化成常数、检索等于没检索。
 *   ② 候选过多（超过半数座位）时也不当作线索——那说明这个决定本来就没有区分度。
 * 只由**已经进入该玩家上下文的信息**构成（候选/怀疑度/今日账本），不引入新信息、不破坏隔离。
 */
const QUERY_FOCUS_EVENTS = new Set(['vote_reveal', 'vote_cast', 'exile', 'deaths', 'shoot', 'role_reveal', 'idiot_save', 'badge_pass']);
const QUERY_MAX_SEATS = 5;

function memoryQuery(game, player, request, ledger, suspicion) {
  const seats = new Set();
  const today = game.day || 0;
  const cands = request.candidates || [];
  if (cands.length && cands.length <= Math.max(4, Math.floor(game.players.length / 2))) {
    for (const s of cands) seats.add(Number(s));
  }
  const sus = Object.entries(suspicion || {})
    .filter(([, v]) => Number.isFinite(v))
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 3);
  for (const [s] of sus) seats.add(Number(s));
  for (const e of ledger.byDay.get(today) || []) {
    if (!QUERY_FOCUS_EVENTS.has(e.type)) continue;
    if (e.actor) seats.add(Number(e.actor));
    const t = e.data && (e.data.target != null ? e.data.target : e.data.to);
    if (t) seats.add(Number(t));
  }
  seats.delete(player.seat); // 关于自己的记忆本来就在快照的私密区，不需要靠它来检索
  // 上限：线索必须比"全体座位"小得多，否则相关度没有区分力
  const focused = new Set([...seats].filter((s) => s > 0).slice(0, QUERY_MAX_SEATS));
  const terms = [];
  const englishTerms={vote:['vote','ballot'],pk_vote:['vote','ballot'],sheriff_vote:['vote','ballot','sheriff'],
    speech:['speech','said','claim'],pk_speech:['speech','said','claim'],sheriff_speech:['speech','claim','sheriff'],
    seer_check:['check','seer'],witch:['antidote','poison','save'],night_guard:['guard','protect'],
    wolf_kill:['attack','kill'],wolf_chat:['attack','kill'],night_dream:['dream'],
    gargoyle_check:['check','gargoyle','role'],gravedigger_confirm:['gravedigger','exile','camp']};
  const taskLabel = { vote: '投票', pk_vote: '投票', sheriff_vote: '投票', speech: '发言', pk_speech: '发言', sheriff_speech: '发言', seer_check: '查验', witch: '用药', night_guard: '守护', wolf_kill: '刀口', wolf_chat: '刀口', night_dream: '摄梦', gargoyle_check: '验人', gravedigger_confirm: '守墓' }[request.task];
  if(game.contentLocale==='en-US')terms.push(...(englishTerms[request.task]||[]));
  else if (taskLabel) terms.push(taskLabel);
  return { seats: focused, terms, nowDay: today };
}

/** 反思失败时的确定性骨架（当天的公开硬事实 + 私密行动） */
function skeletonDigest(game, ledger, day) {
  const evs = ledger.byDay.get(day) || [];
  if (game.contentLocale === 'en-US') {
    const types = new Set(['death', 'deaths', 'role_reveal', 'sheriff_elected', 'sheriff_none', 'vote_result', 'vote_cast',
      'wolf_kill', 'seer_check', 'witch_action', 'night_guard', 'night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush',
      'gargoyle_check', 'gravedigger_info']);
    // ledger is already seat-filtered. Keep only typed facts, never free speech or arbitrary payload text.
    const facts = evs.filter(e => types.has(e.type)).map(e => {
      const data = Object.fromEntries(Object.entries(e.data || {}).filter(([key, value]) =>
        ['target', 'result', 'to', 'seat', 'role', 'cause', 'antidote', 'poison', 'winner'].includes(key)
        && (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' && /^[a-z_]+$/.test(value))));
      if(e.type==='deaths'){
        const seats=[...new Set((Array.isArray(e.data?.deaths)?e.data.deaths:[]).map(item=>item?.seat)
          .filter(seat=>Number.isInteger(seat)&&seat>0&&seat<=game.players.length))];
        if(!seats.length)return null;
        for(const key of Object.keys(data))delete data[key];data.seats=seats;
      }
      if(e.type==='seer_check'){
        const result=typeof e.data?.isWolf==='boolean'?(e.data.isWolf?'wolf':'good')
          :e.data&&!Object.hasOwn(e.data,'isWolf')&&['wolf','good'].includes(e.data.result)?e.data.result:null;
        if(!Number.isInteger(e.data?.target)||e.data.target<1||e.data.target>game.players.length||!result)return null;
        for(const key of Object.keys(data))delete data[key];data.target=e.data.target;data.result=result;
      }
      if(e.type==='gargoyle_check'){
        if(!Number.isInteger(e.data?.target)||e.data.target<1||e.data.target>game.players.length||!e.data?.role)return null;
        for(const key of Object.keys(data))delete data[key];data.target=e.data.target;data.role=e.data.role;
      }
      if(e.type==='gravedigger_info'){
        for(const key of Object.keys(data))delete data[key];data.target=e.data?.target;data.isWolf=e.data?.isWolf;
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

/** 组装各分区（digests / transcript / snapshot / task），供拼装与裁剪共用 */
function assembleParts(game, player, request, state) {
  const ledger = aggregate(game, player, state);
  const today = game.day || 0;
  const days = state.transcriptDays != null ? state.transcriptDays : [today - 1, today].filter((d) => d >= 1);
  // memoryBudget 由调用方给出（trimToBudget 里按剩余预算算）；不传则退回全量拼接（与旧行为逐字一致）
  const mem = selectMemory(state.digests || new Map(), {
    locale:game.contentLocale,
    nowDay: today,
    query: state.memoryBudget != null ? memoryQuery(game, player, request, ledger, state.suspicion) : null,
    budgetTokens: state.memoryBudget != null ? state.memoryBudget : Infinity,
  });
  const digestsText = mem.text;
  const transcriptText = renderTranscript(game, ledger, days);
  const snapshotText = renderSnapshot(game, player, ledger, request, state.lastSeq || 0, state.suspicion || null);
  const { taskInstruction } = require('./prompts');
  const evidence = require('./decision-evidence');
  const contract = state.decisionEvidence || evidence.build(game, player, request, state);
  const isEn = String(game.contentLocale || '').startsWith('en');
  const taskText = isEn
    ? `## Current task (You are Seat ${player.seat})\n${taskInstruction(game, player, request, contract)}`
    : `## 当前任务（你是 ${player.seat}号）\n${taskInstruction(game, player, request, contract)}`;
  return { ledger, digestsText, transcriptText, snapshotText, taskText, memory: mem };
}

/**
 * 组装完整上下文（system 之外的单条 user 消息内容）
 * @returns {{text, sections:{digests,transcript,snapshot}}}
 */
function assemble(game, player, request, state) {
  const P = assembleParts(game, player, request, state);
  return {
    text: [P.digestsText, P.transcriptText, P.snapshotText, P.taskText].filter(Boolean).join('\n\n'),
    sections: { digests: P.digestsText, transcript: P.transcriptText, snapshot: P.snapshotText },
    ledger: P.ledger,
  };
}

/**
 * Strict user allocation: mandatory snapshot/task stay intact; optional complete events
 * and retrieved memories are removed until the allocation fits. Overflow is explicit.
 *
 * 顺序：① 昨日实录降级 → ② 先压旧记忆（按 recency × importance × relevance 检索）
 *      → ③ 实录按天保尾 → ④ 极端兜底。
 *
 * B3 修正了两件事：
 *   · **快照有了独立上限**（预算的 25%）。以前它没有上界，长局里能把可用预算挤到 500，
 *     于是"当天的发言被裁光、十天前的死讯却一条不少"——该留的被裁、该省的留着。
 *   · **②③ 顺序对调**。实录是正在讨论的现场（当天发言链），旧纪要是可检索的历史，
 *     必须先省后者；旧顺序先切实录，恰好把最该留的切掉了。
 * 装得下时（短局常态）**不做任何检索与裁剪**，逐字与旧行为一致。
 */
function trimToBudget(game, player, request, state, budgetTokens) {
  const P = assembleParts(game, player, request, state); // 此处不检索：先量出"全量记忆"的体积
  // 快照的独立上限：以前预算只约束"记忆+实录"，而快照（含**全部天数**的逐条事实）没有上界，
  // 长局里它能把 avail 压到 500 → 当天的发言被裁光、十天前的死讯却一条不少。
  // 超限时重渲染：脊柱仍保留每一天，只折叠早期的逐条明细。
  const snapshotCap = Math.max(0, Math.floor(budgetTokens * 0.25));
  let snapshotText = P.snapshotText;
  if (estimateTokens(snapshotText) > snapshotCap) {
    snapshotText = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, {
      tokenBudget: snapshotCap,
    });
  }
  const essential = renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null, { essentialOnly: true });
  const join = (memoryText, transcript, snapshot) => [memoryText, transcript, snapshot, P.taskText].filter(Boolean).join('\n\n');
  const minimumTokens = estimateTokens(join('', '', essential));
  // Mandatory identity/private facts/legal actions never get cut. If even these do not fit,
  // callers receive explicit overflow and must not submit the returned diagnostic context.
  if (estimateTokens(join('', '', snapshotText)) > budgetTokens) snapshotText = essential;
  // Optional fresh-event duplication must not displace the complete current speech chain.
  const currentTranscript = renderTranscript(game, P.ledger, [game.day || 0]);
  const preferTranscript = estimateTokens(join('', currentTranscript, snapshotText)) > budgetTokens
    && estimateTokens(join('', currentTranscript, essential)) <= budgetTokens;
  if (preferTranscript) snapshotText = essential;
  const fixedTokens = estimateTokens(join('', '', snapshotText));
  const avail = Math.max(0, budgetTokens - fixedTokens);
  const today = game.day || 0;
  let days = state.transcriptDays != null ? state.transcriptDays.slice() : [today - 1, today].filter((d) => d >= 1);
  let digestsText = P.digestsText;
  let transcriptText = P.transcriptText;
  let memory = P.memory;
  let trimmed = preferTranscript;
  const over = () => estimateTokens(digestsText) + estimateTokens(transcriptText) > avail;
  // 1) 昨日实录降级：只留今日逐字（昨日事实仍在快照时间线里）
  if (over() && days.includes(today - 1)) {
    days = [today];
    transcriptText = renderTranscript(game, P.ledger, days);
    trimmed = true;
  }
  // 2) 先压**旧记忆**（可检索、可省），再动实录 —— 旧顺序反了：
  //    实录是正在讨论的现场（当天的发言链），旧纪要是可检索的历史，必须先省后者。
  if (over() && state.digests && state.digests.size) {
    // Historical guesses may use only what remains after the current transcript.
    // A fixed 40% quota would displace complete current-day speeches even when
    // those speeches fit after dropping old memory. Separators count as well.
    const memoryBudget = Math.max(0, Math.min(Math.floor(avail * 0.4), avail - estimateTokens(transcriptText) - 2));
    memory = selectMemory(state.digests, {
      locale:game.contentLocale,
      nowDay: today,
      query: memoryQuery(game, player, request, P.ledger, state.suspicion),
      budgetTokens: memoryBudget,
      strictBudget: true,
    });
    digestsText = memory.text;
    trimmed = true;
  }
  // 3) 实录按天保尾：先丢最旧的那一天（不从句中切），保证当天的发言链完整
  if (over() && transcriptText && days.length > 1) {
    const blocks = days.map((d) => ({ d, text: renderTranscript(game, P.ledger, [d]) })).filter((b) => b.text);
    const kept = [];
    let used = estimateTokens(digestsText);
    for (let i = blocks.length - 1; i >= 0; i--) {
      const cost = estimateTokens(blocks[i].text);
      if (kept.length && used + cost > avail) break;
      kept.unshift(blocks[i]);
      used += cost;
    }
    const isEn = String(game.contentLocale || '').startsWith('en');
    const droppedDays = blocks.length - kept.length;
    transcriptText = (droppedDays ? (isEn ? `(${droppedDays} earlier days of transcript omitted due to budget)\n` : `（更早的 ${droppedDays} 天实录已因预算省略）\n`) : '') + kept.map((b) => b.text).join('\n');
    days = kept.map((b) => b.d);
    trimmed = true;
  }
  // 4) Extreme cases still keep only COMPLETE events, including spotlight delimiters.
  // Never manufacture a partial quotation by slicing the final characters of a speech.
  if (over() && transcriptText) {
    const selected = trimTranscript(game, P.ledger, days, Math.max(0, avail - estimateTokens(digestsText)));
    transcriptText = selected.text;
    trimmed = true;
  }
  // Account for separators and omission notes as well as the content itself.
  if (estimateTokens(join(digestsText, transcriptText, snapshotText)) > budgetTokens && digestsText) {
    memory = selectMemory(state.digests || new Map(), { locale:game.contentLocale, nowDay: today, budgetTokens: 0, strictBudget: true });
    digestsText = ''; trimmed = true;
  }
  if (estimateTokens(join(digestsText, transcriptText, snapshotText)) > budgetTokens && transcriptText) {
    transcriptText = trimTranscript(game, P.ledger, days, Math.max(0, budgetTokens - fixedTokens - 2)).text;
    trimmed = true;
  }
  const text = join(digestsText, transcriptText, snapshotText);
  return {
    text,
    sections: { digests: digestsText, transcript: transcriptText, snapshot: snapshotText },
    // Agent adds system/schema/output/safety to this user-message breakdown.
    sectionTokens: {
      memory: estimateTokens(digestsText),
      transcript: estimateTokens(transcriptText),
      snapshot: estimateTokens(snapshotText),
      task: estimateTokens(P.taskText),
      total: estimateTokens(text),
    },
    tokens: estimateTokens(text),
    trimmed,
    overBudget: estimateTokens(text) > budgetTokens,
    minimumTokens,
    budgetTokens,
    // 记忆检索的可观测结果（上帝面板/评测可直接看到"这一轮检索掉了几条"）
    memory: { kept: memory.kept, total: memory.total, omitted: memory.omitted, retrieved: memory.retrieved },
    ledger: P.ledger,
  };
}

/** Tail selection by complete authorized event, never by characters or sentence fragments. */
function trimTranscript(game, ledger, days, budgetTokens) {
  const isEn = String(game?.contentLocale || '').startsWith('en');
  const rows = ledger.events.filter(event => days.includes(event.day)).map(event => ({ event,
    text: spotlightEvent(game, event, renderEvent(game, event, game?.contentLocale)) })).filter(row => row.text?.trim());
  const kept = [];
  const includedDays = new Set();
  const sampleNote = isEn ? `(${rows.length} complete events omitted due to budget; no truncated speeches below)\n` : `（预算已省略 ${rows.length} 条完整事件；以下没有截断发言）\n`;
  let used = estimateTokens(sampleNote) + 4;
  const build = selected => {
    const events = selected.map(row => row.event);
    const byDay = new Map();
    for (const event of events) { if (!byDay.has(event.day)) byDay.set(event.day, []); byDay.get(event.day).push(event); }
    const note = selected.length < rows.length ? (isEn ? `(${rows.length - selected.length} complete events omitted due to budget; no truncated speeches below)\n` : `（预算已省略 ${rows.length - selected.length} 条完整事件；以下没有截断发言）\n`) : '';
    return note + renderTranscript(game, { events, byDay }, days);
  };
  for (let i = rows.length - 1; i >= 0; i--) {
    const dayHeader = isEn ? `──── Day ${rows[i].event.day} Transcript ────\n` : `──── 第${rows[i].event.day}天实录 ────\n`;
    const row = rows[i], cost = estimateTokens(row.text) + 2 + (includedDays.has(row.event.day) ? 0
      : estimateTokens(dayHeader) + 2);
    if (used + cost <= budgetTokens) { kept.unshift(row); includedDays.add(row.event.day); used += cost; }
  }
  let text = build(kept);
  while (kept.length && estimateTokens(text) > budgetTokens) { kept.shift(); text = build(kept); }
  return { text: estimateTokens(text) <= budgetTokens ? text : '', kept: kept.length, omitted: rows.length - kept.length };
}

function minimumTokens(game, player, request, state) {
  const P = assembleParts(game, player, request, state);
  return estimateTokens([renderSnapshot(game, player, P.ledger, request, state.lastSeq || 0, state.suspicion || null,
    { essentialOnly: true }), P.taskText].filter(Boolean).join('\n\n'));
}

module.exports = {
  FAST_TASKS, NOISE_TYPES, taskEffort, taskMaxTokens, taskTimeoutMs, taskModel, estimateTokens, aggregate,
  renderSnapshot, renderTranscript, renderDigests, skeletonDigest, dayFacts, daySpine,
  privateLedger, memoryQuery, assemble, assembleParts, trimToBudget, trimTranscript, minimumTokens,
};
