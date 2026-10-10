/**
 * context-snapshot.js — 局面快照、公开宣称与记忆检索线索生成器
 *
 * 负责渲染实时局面快照（含座位状态、私密已知、公开脊柱与有界宣称）、
 * L1 纪要格式化及决策线索检索查询（memoryQuery）。
 *
 * 本文件产出的文本会**逐字**进入发给模型的提示词，因此所有分区顺序、分隔符、
 * 省略号与空值写法都是对外契约：只允许做等价拆分，不得改变任何一个字符。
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

/** 检索线索关注的焦点事件类型：投票/放逐/出局/开枪/翻牌/警徽流转 */
const QUERY_FOCUS_EVENTS = new Set([
  'vote_reveal', 'vote_cast', 'exile', 'deaths', 'shoot', 'role_reveal', 'idiot_save', 'badge_pass',
]);

/** 检索线索最多覆盖的座位数（超出按集合迭代顺序截断） */
const QUERY_MAX_SEATS = 5;

/** 决策任务 → 英文检索词表（未列出的任务不产出检索词） */
const ENGLISH_TERMS = {
  vote: ['vote', 'ballot'], pk_vote: ['vote', 'ballot'], sheriff_vote: ['vote', 'ballot', 'sheriff'],
  speech: ['speech', 'said', 'claim'], pk_speech: ['speech', 'said', 'claim'], sheriff_speech: ['speech', 'claim', 'sheriff'],
  seer_check: ['check', 'seer'], witch: ['antidote', 'poison', 'save'], night_guard: ['guard', 'protect'],
  wolf_kill: ['attack', 'kill'], wolf_chat: ['attack', 'kill'], night_dream: ['dream'],
  gargoyle_check: ['check', 'gargoyle', 'role'], gravedigger_confirm: ['gravedigger', 'exile', 'camp'],
};

/** 决策任务 → 中文检索词（未列出的任务不产出检索词） */
const TASK_LABEL = {
  vote: '投票', pk_vote: '投票', sheriff_vote: '投票', speech: '发言', pk_speech: '发言',
  sheriff_speech: '发言', seer_check: '查验', witch: '用药', night_guard: '守护', wolf_kill: '刀口',
  wolf_chat: '刀口', night_dream: '摄梦', gargoyle_check: '验人', gravedigger_confirm: '守墓',
};

/**
 * 取英文快照里附带的英文名后缀（名字为空或与中文重名时返回空串，避免重复显示）
 * @param {object} p - 座位玩家
 * @returns {string} 形如" · Name"的后缀；不适用时为空串
 */
function safeNameEn(p) {
  const name = p.englishName || p.name || '';
  return name && !/\p{Script=Han}/u.test(name) ? ` · ${name}` : '';
}

/**
 * 渲染单个座位在英文快照中的状态片段（警长 / 翻牌 / 出局标记按固定顺序拼接）
 * @param {object} p - 座位玩家
 * @param {number} selfSeat - 视角玩家座位号
 * @returns {string} 单个座位的英文状态文本
 */
function seatLineEn(p, selfSeat) {
  const bits = [`Seat ${p.seat}${safeNameEn(p)}${p.seat === selfSeat ? ' (You)' : ''}`];
  if (p.isSheriff) bits.push('👑Sheriff');
  if (p.role && p.revealed) bits.push(`Revealed:${roleName(p.role, 'en-US')}`);
  if (!p.alive) bits.push('Eliminated');
  else if (p.seat === selfSeat) bits.push('Alive');
  return bits.join(' ');
}

/**
 * 渲染单个座位在中文快照中的状态片段（与英文版同一标记顺序）
 * @param {object} p - 座位玩家
 * @param {number} selfSeat - 视角玩家座位号
 * @returns {string} 单个座位的中文状态文本
 */
function seatLineZh(p, selfSeat) {
  const bits = [`${p.seat}号${p.name}${p.seat === selfSeat ? '（你）' : ''}`];
  if (p.isSheriff) bits.push('👑警长');
  if (p.role && p.revealed) bits.push(`已翻牌:${roleName(p.role)}`);
  if (!p.alive) bits.push('出局');
  else if (p.seat === selfSeat) bits.push('存活');
  return bits.join(' ');
}

/**
 * 渲染玩家视角下的座位状态与快照头部摘要
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 座位列表摘要
 */
function renderSeatsSummary(game, player, isEn) {
  // 逐座位渲染：英文走英文分段，其余走中文分段；分隔符随语言切换
  return game.players.map((p) => (isEn ? seatLineEn(p, player.seat) : seatLineZh(p, player.seat))).join(isEn ? '; ' : '；');
}

/**
 * 渲染公开宣称分区（物理隔离于硬事实，自认身份与查验/用药分别处理）
 * @param {Array<object>} events - 可见事件列表
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 宣称区文本
 */
function renderClaimsSection(events, isEn) {
  // 自认身份（无 subject）每座位只留最近一次；带 subject 的查验/用药另计额度
  const claimEvents = events.filter((e) => e.type === 'claim');
  const selfLatest = new Map();
  const verified = [];
  for (const e of claimEvents) {
    const d = e.data || {};
    if (!d.subject) selfLatest.set(e.actor, e);
    else verified.push(e);
  }
  // 单条宣称渲染为固定缩进行：天数取 data.day，缺失时回落到事件所在天
  const lineOf = (e) => (isEn
    ? `  · Day ${(e.data && e.data.day) || e.day} Seat ${e.actor} ${renderClaim(e.data || {}, 'en-US')}`
    : `  · 第${(e.data && e.data.day) || e.day}天 ${e.actor}号 ${renderClaim(e.data || {})}`);
  // 自认身份按事件序号升序排列，保证与旧输出逐字一致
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
 * 渲染快照头部（当前时刻行，含"正在发言"提示与"以本快照为准"声明）
 * @param {object} game - 对局实例
 * @param {object} request - 决策请求
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 头部行
 */
function snapshotHead(game, request, isEn) {
  const Content = require('../../../web/shared/content-locale');
  const phaseName = isEn ? Content.phase(game.phase, {}, 'en-US') : (PHASE_LABEL[game.phase] || game.phase);
  const speech = request && request.task === 'speech';
  return isEn
    ? `[Game Snapshot] Current time: Day ${game.day} · ${phaseName}${speech ? ' (Speeches in progress)' : ''} - Only this snapshot defines "now" as authoritative fact.`
    : `【局面快照】当前时刻：第 ${game.day} 天 · ${phaseName}${speech ? '（正在逐个发言）' : ''} —— 一切以本快照为准，这是"现在"的唯一事实。`;
}

/**
 * 渲染"你确知（私密）"分区（含分区标题；无私密信息时给占位行）
 * @param {Array<string>} secret - 私密事实条目
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 分区文本
 */
function knownBody(secret, isEn) {
  // 每条私密事实渲染为「两空格 + 圆点」缩进行；无内容时用占位行，避免标题下留空
  const body = secret.length ? secret.map((s) => `  · ${s}`).join('\n') : (isEn ? '  · (No private information yet)' : '  · （暂无私密信息）');
  return (isEn ? 'What you know (private):\n' : '你确知（私密）：\n') + body;
}

/**
 * 渲染"你不知道（不要臆测）"分区（含分区标题；非预言家额外列出"查验结果"一条）
 * @param {object} player - 目标玩家
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 分区文本
 */
function unknownBlock(player, isEn) {
  const items = isEn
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
  // 每条「不知」渲染为「两空格 + 圆点」缩进行，紧接在分区标题之后
  return (isEn ? 'What you do not know (do not assume):\n' : '你不知道（不要臆测）：\n') + items.map((s) => `  · ${s}`).join('\n');
}

/**
 * 渲染单条信念条目（英文：Seat N 带符号分数）
 * @param {string} s - 座位号
 * @param {number} v - 分数
 * @returns {string} 条目文本
 */
function beliefItemEn(s, v) { return `Seat ${s} ${v > 0 ? '+' : ''}${v}`; }

/**
 * 渲染单条信念条目（中文：N号 带符号分数）
 * @param {string} s - 座位号
 * @param {number} v - 分数
 * @returns {string} 条目文本
 */
function beliefItemZh(s, v) { return `${s}号${v > 0 ? '+' : ''}${v}`; }

/**
 * 渲染"你当前的信念"分区（无有效怀疑度时返回空串，整段不出现）
 * @param {object|null} suspicion - 怀疑度评分映射
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 分区文本；无有效条目时为空串
 */
function beliefSection(suspicion, isEn) {
  // 只保留有限数值的怀疑度条目；非有限值（NaN/±Infinity）视为"未评分"直接丢弃
  const entries = suspicion ? Object.entries(suspicion).filter(([, v]) => Number.isFinite(v)) : [];
  if (!entries.length) return '';
  // 逐条渲染后用语言对应的分隔符拼接（英文逗号 / 中文顿号）
  const body = entries.map(([s, v]) => (isEn ? beliefItemEn(s, v) : beliefItemZh(s, v))).join(isEn ? ', ' : '、');
  return isEn
    ? `Your current beliefs (subject to error, not engine facts or private checks; +100 strongly suspected wolf / 0 unknown / -100 strongly inclined good; updated during reflection): ${body}`
    : `你当前的信念（可错，不是引擎事实或私密查验；+100 极怀疑狼 / 0 未知 / -100 极倾向好人，随反思更新）：${body}`;
}

/**
 * 渲染公开硬事实时间线的每日脊柱分区（代码生成，永不裁剪；无结论时返回空串）
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {Array<number>} days - 升序天号列表
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 脊柱分区文本
 */
function spineSection(game, ledger, days, isEn) {
  const spine = [];
  for (const d of days) {
    const s = daySpine(game, ledger.byDay.get(d) || []);
    if (s) spine.push(isEn ? `  Day ${d} conclusion: ${s}` : `  第${d}天·结论：${s}`);
  }
  return spine.length
    ? (isEn ? `Public hard facts timeline:\n  Daily spine (code-generated, never trimmed):\n${spine.join('\n')}` : `公开硬事实时间线：\n  每日脊柱（代码生成，永不裁剪）：\n${spine.join('\n')}`)
    : '';
}

/**
 * 渲染某一天的逐条公开事实明细块（当天无可见事实时返回空串，不占预算）
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {number} d - 天号
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 明细块
 */
function dayDetail(game, ledger, d, isEn) {
  const f = dayFacts(game, ledger.byDay.get(d) || []);
  return f.length ? (isEn ? `  Day ${d}:\n${f.join('\n')}` : `  第${d}天：\n${f.join('\n')}`) : '';
}

/**
 * 渲染"哪些天的明细被折叠"提示行（无折叠时返回空串）
 * @param {Array<number>} folded - 被折叠的天号（升序）
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 折叠提示行
 */
function foldedNoteOf(folded, isEn) {
  if (!folded.length) return '';
  return isEn
    ? `  (Day ${folded[0]}~${folded[folded.length - 1]} details folded; conclusions remain in the daily spine above)`
    : `  （第${folded[0]}~${folded[folded.length - 1]}天的逐条明细已折叠；结论仍在上面的每日脊柱里）`;
}

/**
 * 挑出"有事件但未装入明细"的天号（用于生成折叠提示，返回顺序与 days 一致）
 * @param {Array<number>} days - 升序天号列表
 * @param {Array<number>} keptDays - 已装入明细的天号
 * @param {object} ledger - 聚合账本
 * @returns {Array<number>} 被折叠的天号
 */
function foldedDays(days, keptDays, ledger) {
  // 有事件却没被装入明细的日子才算被折叠
  return days.filter((d) => !keptDays.includes(d) && (ledger.byDay.get(d) || []).length);
}

/**
 * 计算逐条明细分区：从最新一天倒序尝试装入，超预算的整天跳过（保留天序）
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {Array<number>} days - 升序天号列表
 * @param {{room: number, isEn: boolean}} ctx - 明细预算（token）与语言
 * @returns {{detailBlocks: Array<string>, detailTokens: number, foldedNote: string}} 明细块、占用 token 与折叠提示
 */
function detailPlan(game, ledger, days, ctx) {
  const { room, isEn } = ctx;
  const detailBudget = room === Infinity ? Infinity : Math.floor(room * 0.5);
  const keptDays = [];
  let detailTokens = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const block = dayDetail(game, ledger, days[i], isEn);
    if (!block) continue;
    const cost = estimateTokens(block);
    if (detailTokens + cost > detailBudget) continue;
    keptDays.unshift(days[i]);
    detailTokens += cost;
  }
  // keptDays 里都是非空块，filter 只为与旧输出保持同一形状
  const detailBlocks = keptDays.map((d) => dayDetail(game, ledger, d, isEn)).filter(Boolean);
  return { detailBlocks, detailTokens, foldedNote: foldedNoteOf(foldedDays(days, keptDays, ledger), isEn) };
}

/**
 * 组装公开硬事实时间线：有脊柱时脊柱在首，其后是逐条明细与折叠提示
 * @param {string} spineBlock - 每日脊柱分区（可为空串）
 * @param {Array<string>} detailBlocks - 逐条明细块
 * @param {string} foldedNote - 折叠提示行（可为空串）
 * @param {boolean} isEn - 是否为英文环境
 * @returns {string} 时间线文本；全空时为空串
 */
function factTimeline(spineBlock, detailBlocks, foldedNote, isEn) {
  if (spineBlock) return [spineBlock, ...detailBlocks, foldedNote].filter(Boolean).join('\n');
  if (!detailBlocks.length) return '';
  const inner = [...detailBlocks, foldedNote].filter(Boolean).join('\n');
  return isEn ? `Public hard facts timeline:\n${inner}` : `公开硬事实时间线：\n${inner}`;
}

/**
 * 渲染自上次行动以来的新增事件原始行（噪声类型与空白行一并剔除）
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {number} lastSeq - 上次已呈现到的序列号
 * @returns {Array<string>} 新增事件行
 */
function freshLinesOf(game, ledger, lastSeq) {
  // 先按序列号与噪声类型过滤：只有"上次行动之后且非噪声"的事件才算新事件
  const fresh = ledger.events.filter((e) => e.seq > lastSeq && !NOISE_TYPES.has(e.type));
  // 逐条渲染；渲染结果为空白的事件不进入上下文
  return fresh.map((e) => {
    const line = spotlightEvent(game, e, renderEvent(game, e, game.contentLocale));
    return line && line.trim() ? line : '';
  }).filter(Boolean);
}

/**
 * 从最新往回挑出预算内放得下的行（装不下的更早行直接丢弃，保持原顺序）
 * @param {Array<string>} lines - 候选行
 * @param {number} room - 可用 token 预算
 * @returns {Array<string>} 保留的行（原顺序）
 */
function keepLatestLines(lines, room) {
  const kept = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = estimateTokens(lines[i]) + 1;
    if (used + cost > room) continue;
    kept.unshift(lines[i]);
    used += cost;
  }
  return kept;
}

/**
 * 组装新增事件分区（完整放得下时全列，否则只列最近若干条，再否则整段省略）
 * @param {Array<string>} lines - 新增事件行
 * @param {{budget: number|undefined, fixedTokens: number, detailTokens: number, isEn: boolean}} ctx - 预算上下文
 * @returns {string} 分区文本；无新事件时为空串
 */
function freshSection(lines, ctx) {
  if (!lines.length) return '';
  const { budget, fixedTokens, detailTokens, isEn } = ctx;
  const head2 = isEn ? 'New events since your last action (not in the transcript above):' : '自你上次行动后的新事件（此前实录中未出现的部分）：';
  // 完整清单（每条前缀「  ◆ 」），先按预算整段试探
  const full = `${head2}\n${lines.map((l) => '  ◆ ' + l).join('\n')}`;
  const freshRoom = budget != null ? Math.max(0, budget - fixedTokens - detailTokens) : Infinity;
  if (estimateTokens(full) <= freshRoom) return full;
  const kept = keepLatestLines(lines, freshRoom);
  if (!kept.length) return isEn ? `New events since your last action: ${lines.length} total, omitted due to budget (see transcript above).` : `自你上次行动后的新事件：共 ${lines.length} 条，预算不足未展开（见上方实录）。`;
  // 只列最近若干条时，头部要注明总条数并提示更早的见上方实录
  const body = kept.map((l) => '  ◆ ' + l).join('\n');
  return isEn
    ? `${head2} ${lines.length} total, showing latest ${kept.length} (earlier events in transcript above):\n${body}`
    : `${head2}共 ${lines.length} 条，此处只列最近 ${kept.length} 条（更早的见上方实录）：\n${body}`;
}

/**
 * 按固定顺序拼装快照分区（顺序即提示词中的呈现顺序；空串分区整段消失）
 * @param {object} parts - 各分区文本与语言标记（spineBlock 位在完整输出时换成 factSection，freshText 仅完整输出时有）
 * @returns {Array<string>} 非空分区列表
 */
function structuralParts(parts) {
  return [
    parts.head,
    parts.isEn ? `Seats and status: ${parts.seatLine}` : `座位与状态：${parts.seatLine}`,
    parts.youKnow,
    parts.belief,
    parts.notKnow,
    parts.spineBlock,
    parts.claimSection,
    parts.freshText,
  ].filter(Boolean);
}

/**
 * 渲染局面快照：时钟 + 座位 + 确知/不知 + 公开硬事实 + 新事件清单
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {object} ledger - 聚合账本
 * @param {...*} rest - [request, lastSeq=0, suspicion=null, opts={}]（位置契约与旧签名一致）
 * @returns {string} 快照完整文本
 */
function renderSnapshot(game, player, ledger, ...rest) {
  const [request, lastSeq = 0, suspicion = null, opts = {}] = rest;
  const isEn = String(game.contentLocale || '').startsWith('en');
  const head = snapshotHead(game, request, isEn);
  const seatLine = renderSeatsSummary(game, player, isEn);
  const youKnow = knownBody(privateLedger(game, player, ledger.events), isEn);
  const belief = beliefSection(suspicion, isEn);
  const notKnow = unknownBlock(player, isEn);
  // 按天号升序排列：脊柱与明细都必须按时间顺序呈现
  const days = [...ledger.byDay.keys()].sort((a, b) => a - b);
  const spineBlock = spineSection(game, ledger, days, isEn);
  const claimSection = renderClaimsSection(ledger.events, isEn);
  // 固定分区按固定顺序拼装；essentialOnly 到此为止，不计算预算、也不生成新事件段
  const structural = structuralParts({ head, seatLine, youKnow, belief, notKnow, spineBlock, claimSection, isEn });
  if (opts.essentialOnly) return structural.join('\n');
  const budget = opts.tokenBudget;
  const fixedTokens = estimateTokens(structural.join('\n'));
  const room = budget != null ? Math.max(0, budget - fixedTokens) : Infinity;
  const detail = detailPlan(game, ledger, days, { room, isEn });
  const factSection = factTimeline(spineBlock, detail.detailBlocks, detail.foldedNote, isEn);
  const freshText = freshSection(freshLinesOf(game, ledger, lastSeq), { budget, fixedTokens, detailTokens: detail.detailTokens, isEn });
  return structuralParts({ head, seatLine, youKnow, belief, notKnow, spineBlock: factSection, claimSection, freshText, isEn }).join('\n');
}

/**
 * 拼接 L1 纪要文本（按天升序）
 * @param {Map<number, string>} digests - 每日纪要映射
 * @param {string} [locale='zh-CN'] - 语言
 * @returns {string} 纪要文本
 */
function renderDigests(digests, locale = 'zh-CN') {
  // 按天号升序排列：纪要必须按时间顺序拼接
  const days = [...digests.keys()].sort((a, b) => a - b);
  if (!days.length) return '';
  const isEn = String(locale).startsWith('en');
  const parts = [isEn ? '## Past daily reflections (L1 memory)' : MEMORY_HEADER];
  // 每天一段：标题随语言切换，正文原样取自纪要映射
  for (const d of days) parts.push(isEn ? `◆ Day ${d} digest:\n${digests.get(d)}` : `◆ 第${d}天纪要：\n${digests.get(d)}`);
  return parts.join('\n');
}

/**
 * 收集检索线索的候选座位：决策候选席（数量不超过半数时才采纳）与怀疑度绝对值最高的 3 席
 * @param {object} game - 对局实例
 * @param {object} request - 决策请求
 * @param {object|null} suspicion - 怀疑度映射
 * @returns {Set<number>} 候选座位号集合
 */
function clueSeats(game, request, suspicion) {
  const seats = new Set();
  const cands = request.candidates || [];
  if (cands.length && cands.length <= Math.max(4, Math.floor(game.players.length / 2))) {
    for (const s of cands) seats.add(Number(s));
  }
  // 怀疑度按绝对值降序取前 3 席：正负都算"有看法"，绝对值越大越相关
  const sus = Object.entries(suspicion || {}).filter(([, v]) => Number.isFinite(v)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 3);
  for (const [s] of sus) seats.add(Number(s));
  return seats;
}

/**
 * 把当天焦点事件（投票/放逐/出局/开枪/翻牌/警徽）的参与者座位并入线索集合
 * @param {Array<object>} dayEvents - 当天事件
 * @param {Set<number>} seats - 座位集合（就地追加）
 * @returns {void}
 */
function addFocusEventSeats(dayEvents, seats) {
  for (const e of dayEvents) {
    if (!QUERY_FOCUS_EVENTS.has(e.type)) continue;
    if (e.actor) seats.add(Number(e.actor));
    const t = e.data && (e.data.target != null ? e.data.target : e.data.to);
    if (t) seats.add(Number(t));
  }
}

/**
 * 组装针对当前决策任务的 L1 记忆检索线索
 * @param {object} game - 对局实例
 * @param {object} player - 目标玩家
 * @param {object} request - 决策请求
 * @param {...*} rest - [ledger, suspicion]（位置契约与旧签名一致）
 * @returns {{seats: Set<number>, terms: Array<string>, nowDay: number}} 检索线索
 */
function memoryQuery(game, player, request, ...rest) {
  const [ledger, suspicion] = rest;
  const today = game.day || 0;
  const seats = clueSeats(game, request, suspicion);
  addFocusEventSeats(ledger.byDay.get(today) || [], seats);
  seats.delete(player.seat);
  // 只保留有效座位号（>0），并按集合迭代顺序截断到上限，避免线索无限膨胀
  const focused = new Set([...seats].filter((s) => s > 0).slice(0, QUERY_MAX_SEATS));
  const terms = [];
  if (game.contentLocale === 'en-US') terms.push(...(ENGLISH_TERMS[request.task] || []));
  else if (TASK_LABEL[request.task]) terms.push(TASK_LABEL[request.task]);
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
