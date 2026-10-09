/**
 * context-snapshot.js — 局面快照、公开宣称与记忆检索线索生成器
 *
 * 负责渲染实时局面快照（含座位状态、私密已知、公开脊柱与有界宣称）、
 * L1 纪要格式化及决策线索检索查询（memoryQuery）。
 */
'use strict';

const { renderEvent, PHASE_LABEL } = require('../../engine/render/render');
const { spotlightEvent } = require('../agent/persona/spotlight');
const { estimateTokens } = require('../accounting/tokens');
const { MEMORY_HEADER } = require('./memory');
const { renderClaim } = require('../../engine/resolution/claims');
const {
  NOISE_TYPES,
  roleName,
  privateLedger,
  dayFacts,
  daySpine,
} = require('./context-facts');

/** 公开宣称分区最多保留的"查验/用药"条数（自认身份每座位只留最近一次，不占这个额度） */
const CLAIM_KEEP = 12;

const QUERY_FOCUS_EVENTS = new Set([
  'vote_reveal', 'vote_cast', 'exile', 'deaths', 'shoot', 'role_reveal', 'idiot_save', 'badge_pass',
]);
const QUERY_MAX_SEATS = 5;

/**
 * 渲染玩家视角下的座位状态与快照头部摘要
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 座位列表摘要
 */
function renderSeatsSummary(game, player, isEn) {
  return game.players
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
}

/**
 * 渲染公开宣称分区（物理隔离于硬事实，自认身份与查验/用药分别处理）
 * @param {Array<object>} events - 可见事件列表
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 宣称区文本
 */
function renderClaimsSection(events, isEn) {
  const claimEvents = events.filter((e) => e.type === 'claim');
  const selfLatest = new Map();
  const verified = [];
  for (const e of claimEvents) {
    const d = e.data || {};
    if (!d.subject) selfLatest.set(e.actor, e);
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
  if (!claimLines.length) return '';
  return isEn
    ? 'Public claims (unverified: the following is only what someone claimed, not proof of truth; judge veracity yourself):\n' + [...claimLines, claimNote].filter(Boolean).join('\n')
    : '公开宣称（未经证实：以下只是"某人这样说过"，不代表为真，真假要你自己判断）：\n' + [...claimLines, claimNote].filter(Boolean).join('\n');
}

/**
 * 渲染局面快照：时钟 + 座位 + 确知/不知 + 公开硬事实 + 新事件清单
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {object} ledger - 聚合账本
 * @param {object} request - 决策请求
 * @param {number} [lastSeq=0] - 上次序列号
 * @param {object|null} [suspicion=null] - 怀疑度评分映射
 * @param {object} [opts={}] - 可选配置（essentialOnly, tokenBudget）
 * @returns {string} 快照完整文本
 */
function renderSnapshot(game, player, ledger, request, lastSeq = 0, suspicion = null, opts = {}) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const Content = require('../../../web/shared/content-locale');
  const phaseName = isEn ? Content.phase(game.phase, {}, 'en-US') : (PHASE_LABEL[game.phase] || game.phase);
  const head = isEn
    ? `[Game Snapshot] Current time: Day ${game.day} · ${phaseName}${request && request.task === 'speech' ? ' (Speeches in progress)' : ''} - Only this snapshot defines "now" as authoritative fact.`
    : `【局面快照】当前时刻：第 ${game.day} 天 · ${phaseName}${request && request.task === 'speech' ? '（正在逐个发言）' : ''} —— 一切以本快照为准，这是"现在"的唯一事实。`;
  const seatLine = renderSeatsSummary(game, player, isEn);
  const secret = privateLedger(game, player, ledger.events);
  const susEntries = suspicion ? Object.entries(suspicion).filter(([, v]) => Number.isFinite(v)) : [];
  const belief = susEntries.length
    ? (isEn
        ? `Your current beliefs (subject to error, not engine facts or private checks; +100 strongly suspected wolf / 0 unknown / -100 strongly inclined good; updated during reflection): ${susEntries.map(([s, v]) => `Seat ${s} ${v > 0 ? '+' : ''}${v}`).join(', ')}`
        : `你当前的信念（可错，不是引擎事实或私密查验；+100 极怀疑狼 / 0 未知 / -100 极倾向好人，随反思更新）：${susEntries.map(([s, v]) => `${s}号${v > 0 ? '+' : ''}${v}`).join('、')}`)
    : '';
  const youKnow = secret.length ? secret.map((s) => `  · ${s}`).join('\n') : (isEn ? '  · (No private information yet)' : '  · （暂无私密信息）');
  const notKnow = isEn
    ? [
        'True roles of unrevealed players - at night you receive only explicit system events, and know nothing else',
        ...(player.role !== 'seer' ? ['Anyone else’s check results (unless explicitly claimed by them)'] : []),
        'Events not recorded in the log - if it is not in the log, it did not happen',
      ]
    : [
        '未翻牌玩家的真实身份——夜里你只获得系统明确告诉你的信息，其余一概不知',
        ...(player.role !== 'seer' ? ['任何人的查验结果（除非对方主动声称）'] : []),
        '已经过去的时间里"本应发生但日志中没有"的事——日志里没有就是没发生',
      ];
  const days = [...ledger.byDay.keys()].sort((a, b) => a - b);
  const spine = [];
  for (const d of days) {
    const s = daySpine(game, ledger.byDay.get(d) || []);
    if (s) spine.push(isEn ? `  Day ${d} conclusion: ${s}` : `  第${d}天·结论：${s}`);
  }
  const spineBlock = spine.length
    ? (isEn ? `Public hard facts timeline:\n  Daily spine (code-generated, never trimmed):\n${spine.join('\n')}` : `公开硬事实时间线：\n  每日脊柱（代码生成，永不裁剪）：\n${spine.join('\n')}`)
    : '';
  const claimSection = renderClaimsSection(ledger.events, isEn);
  const structural = [
    head,
    isEn ? `Seats and status: ${seatLine}` : `座位与状态：${seatLine}`,
    (isEn ? 'What you know (private):\n' : '你确知（私密）：\n') + youKnow,
    belief,
    (isEn ? 'What you do not know (do not assume):\n' : '你不知道（不要臆测）：\n') + notKnow.map((s) => `  · ${s}`).join('\n'),
    spineBlock,
    claimSection,
  ].filter(Boolean);
  if (opts.essentialOnly) return structural.join('\n');

  const budget = opts.tokenBudget;
  const fixedTokens = estimateTokens(structural.join('\n'));
  const room = budget != null ? Math.max(0, budget - fixedTokens) : Infinity;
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
    ? (isEn ? `  (Day ${folded[0]}~${folded[folded.length - 1]} details folded; conclusions remain in the daily spine above)` : `  （第${folded[0]}~${folded[folded.length - 1]}天的逐条明细已折叠；结论仍在上面的每日脊柱里）`)
    : '';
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

/**
 * 拼接 L1 纪要文本（按天升序）
 * @param {Map<number, string>} digests - 每日纪要映射
 * @param {string} [locale='zh-CN'] - 语言
 * @returns {string} 纪要文本
 */
function renderDigests(digests, locale = 'zh-CN') {
  const days = [...digests.keys()].sort((a, b) => a - b);
  if (!days.length) return '';
  const isEn = String(locale).startsWith('en');
  const parts = [isEn ? '## Past daily reflections (L1 memory)' : MEMORY_HEADER];
  for (const d of days) parts.push(isEn ? `◆ Day ${d} digest:\n${digests.get(d)}` : `◆ 第${d}天纪要：\n${digests.get(d)}`);
  return parts.join('\n');
}

/**
 * 组装针对当前决策任务的 L1 记忆检索线索
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {object} request - 决策请求
 * @param {object} ledger - 聚合账本
 * @param {object|null} suspicion - 怀疑度映射
 * @returns {{seats: Set<number>, terms: Array<string>, nowDay: number}} 检索线索
 */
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
  seats.delete(player.seat);
  const focused = new Set([...seats].filter((s) => s > 0).slice(0, QUERY_MAX_SEATS));
  const terms = [];
  const englishTerms = {
    vote: ['vote', 'ballot'], pk_vote: ['vote', 'ballot'], sheriff_vote: ['vote', 'ballot', 'sheriff'],
    speech: ['speech', 'said', 'claim'], pk_speech: ['speech', 'said', 'claim'], sheriff_speech: ['speech', 'claim', 'sheriff'],
    seer_check: ['check', 'seer'], witch: ['antidote', 'poison', 'save'], night_guard: ['guard', 'protect'],
    wolf_kill: ['attack', 'kill'], wolf_chat: ['attack', 'kill'], night_dream: ['dream'],
    gargoyle_check: ['check', 'gargoyle', 'role'], gravedigger_confirm: ['gravedigger', 'exile', 'camp'],
  };
  const taskLabel = {
    vote: '投票', pk_vote: '投票', sheriff_vote: '投票', speech: '发言', pk_speech: '发言',
    sheriff_speech: '发言', seer_check: '查验', witch: '用药', night_guard: '守护', wolf_kill: '刀口',
    wolf_chat: '刀口', night_dream: '摄梦', gargoyle_check: '验人', gravedigger_confirm: '守墓',
  }[request.task];
  if (game.contentLocale === 'en-US') terms.push(...(englishTerms[request.task] || []));
  else if (taskLabel) terms.push(taskLabel);
  return { seats: focused, terms, nowDay: today };
}

module.exports = {
  CLAIM_KEEP,
  renderSeatsSummary,
  renderClaimsSection,
  renderSnapshot,
  renderDigests,
  memoryQuery,
};
