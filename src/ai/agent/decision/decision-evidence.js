/** Deterministic turn/evidence contract. Only seat-authorized events enter this index. */
'use strict';
const { ROLES } = require('../../../engine/rules/roles');
const Speech = require('../speech-guard');
const VERSION = 'decision-evidence-2';
const PUBLIC_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);
const INTENTS = ['report', 'question', 'challenge', 'recommend', 'conceal'];
const OMIT = new Set(['await_input', 'ai_thinking', 'ai_reasoning', 'llm_error', 'ai_status', 'vote_progress', 'game_paused']);
const PRIVATE_RESULTS = new Set(['seer_check', 'witch_info', 'witch_action', 'night_guard', 'night_dream',
  'wolf_kill', 'wolf_kill_vote', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush', 'deal', 'teammates',
  'gargoyle_check', 'gravedigger_info']);
const MAX_RECORDS = 12;

/**
 * 归一化一组座位号：只保留正整数并去重（顺序按首次出现）。
 *
 * @param {*} values 候选座位（非数组时视为空）
 * @returns {number[]} 规范化座位号
 */
const seats = values => [...new Set((Array.isArray(values) ? values : []).filter(n => Number.isInteger(n) && n > 0))];

/**
 * 该事件对该座位是否可见（可见性门）。
 *
 * `visibleTo === 'all'` 是公开事件；数组形态要求**包含**该座位。这是"只有本人有权看到的事件
 * 才能进入证据索引"的唯一判据，任何新增来源都必须过这道门。
 *
 * @param {object} e 事件
 * @param {number} seat 座位号
 * @returns {boolean} 是否可见
 */
const authorized = (e, seat) => e.visibleTo === 'all' || Array.isArray(e.visibleTo) && e.visibleTo.includes(seat);

/**
 * 判定索引行的"类别"：宣称（未证实）／玩家陈述／私密结果／引擎事件。
 *
 * 类别决定提示词里怎么描述这条记录，也影响模型对"这算不算证据"的理解。
 *
 * @param {string} type 事件类型
 * @returns {string} 类别
 */
function categoryOf(type) {
  if (type === 'claim') return 'unverified_claim';
  if (['speech', 'wolf_propose'].includes(type)) return 'player_statement';
  if (PRIVATE_RESULTS.has(type)) return 'private_result';
  return 'engine_event';
}

/**
 * 宣称类事件的细节：只保留白名单内的 kind／value，其余归为 'other'／'unknown'。
 *
 * 白名单化是刻意的：宣称内容来自玩家、不可信，不能让任意字段直接进提示词。
 *
 * @param {object} d 事件 data
 * @returns {object} 细节
 */
function claimDetail(d) {
  return {
    kind: ['seer','witch','guard','hunter','villager','other'].includes(d.kind) ? d.kind : 'other',
    subject: Number.isInteger(d.subject) ? d.subject : 0,
    value: ['self','wolf','good','save','poison'].includes(d.value) ? d.value : 'unknown',
  };
}

/**
 * 查验/情报类细节：验人结果、石像鬼查验、掘墓人情报。
 *
 * @param {object} row 索引行（就地修改）
 * @param {object} event 引擎事件
 * @param {object} d 事件 data
 * @returns {void}
 */
function attachInfoDetail(row, event, d) {
  if (event.type === 'seer_check') row.check = { target: d.target, result: d.isWolf ? 'wolf' : 'good' };
  if (event.type === 'gargoyle_check') row.check = { target: d.target, role: ROLES[d.role] ? d.role : 'unknown' };
  if (event.type === 'gravedigger_info') row.gravedigger = { target: d.target, isWolf: typeof d.isWolf === 'boolean' ? d.isWolf : null };
}

/**
 * 公开结算类细节：死亡名单、身份揭示、警长当选。
 *
 * @param {object} row 索引行（就地修改）
 * @param {object} event 引擎事件
 * @param {object} d 事件 data
 * @returns {void}
 */
function attachPublicDetail(row, event, d) {
  // 死者座位：只取 seat 字段，死因等隐藏信息不进索引
  if (event.type === 'deaths') row.seats = seats((d.deaths || []).map(item => item.seat));
  if (event.type === 'role_reveal') row.reveal = { seat: d.seat, role: ROLES[d.role] ? d.role : 'unknown' };
  if (event.type === 'sheriff_elected') row.seat = d.seat;
}

/**
 * 按事件类型把"细节字段"附加到索引行上。
 *
 * 字段名、赋值顺序与类型分支即**索引契约**（提示词按这些字段渲染），不要调整。
 * 每个分支只取明确定义的字段，绝不做 `...d` 展开。
 *
 * @param {object} row 索引行（就地修改）
 * @param {object} event 引擎事件
 * @param {object} d 事件 data
 * @returns {void}
 */
function attachDetail(row, event, d) {
  // Never copy arbitrary payload/text or hidden role/death-cause fields into a fact summary.
  if (event.type === 'claim') { row.claim = claimDetail(d); return; }
  attachInfoDetail(row, event, d);
  attachPublicDetail(row, event, d);
}

/**
 * 把一条引擎事件投影成"证据索引行"（**不含**原始载荷与隐藏字段）。
 *
 * 只挑明确定义的字段进索引：身份/死因/任意 data 一律不复制，避免把隐藏信息带进提示词。
 *
 * @param {object} event 引擎事件
 * @returns {object} 索引行
 */
function record(event) {
  const d = event.data || {}, scope = event.visibleTo === 'all' ? 'public' : 'private';
  const row = { id: event.seq, day: event.day, phase: event.phase, type: event.type, actor: event.actor, scope, category: categoryOf(event.type) };
  attachDetail(row, event, d);
  return row;
}

const TASK_ROUND_MAP = { speech: 'day', pk_speech: 'exile_pk', lastwords: 'lastwords' };
const TIE_CODE_MAP = { sheriff_pk: 'sheriff_tie', exile_pk: 'exile_tie' };
const ROUND_LABELS_EN = { campaign: 'Sheriff campaign', sheriff_pk: 'Sheriff tie-break', day: 'daytime speeches', exile_pk: 'exile tie-break', lastwords: 'last words' };
const ROUND_LABELS_ZH = { campaign: '警上竞选首轮', sheriff_pk: '警长竞选平票 PK', day: '白天发言', exile_pk: '放逐平票 PK', lastwords: '遗言' };
const ROUND_NOTES_EN = {
  campaign: 'The Sheriff ballot, result and today’s exile vote have NOT happened.',
  sheriff_pk: 'Use only indexed results from the first Sheriff ballot; the tie-break ballot has NOT happened.',
  day: 'Today’s exile ballot and outcome have NOT happened. Campaign and last-words speeches are not this round.',
  exile_pk: 'The first exile result belongs to the record; the runoff result does NOT exist yet.',
};
const ROUND_NOTES_ZH = {
  campaign: '竞选未结束；本轮警长投票、当选结果和今天放逐投票尚未发生。',
  sheriff_pk: '首轮警长票型只以证据索引为准；PK 重投尚未发生。警长票不是放逐票。',
  day: '今天放逐投票及其结果尚未发生；警上和遗言不算本轮白天发言。',
  exile_pk: '首轮放逐票型以记录为准；PK 重投及结果尚未发生。',
};

/** 读取原始可见事件列表（优先使用注入值，否则调用 `game.visibleEvents`） */
function readVisibleEvents(game, player, visibleEvents) {
  if (visibleEvents) return visibleEvents;
  return typeof game.visibleEvents === 'function' ? game.visibleEvents(player.seat, 0) : [];
}

/** 推导当前轮次、上下文与平票系统事件码 */
function resolveRoundContext(request) {
  let round = TASK_ROUND_MAP[request.task] || request.task;
  if (request.task === 'sheriff_speech') {
    const isPk = request.speechRound === 'sheriff_pk' || request.canWithdraw === false;
    round = isPk ? 'sheriff_pk' : 'campaign';
  }
  const isPkRound = round === 'sheriff_pk' || round === 'exile_pk';
  const context = round === 'campaign' ? 'sheriff' : isPkRound ? 'pk' : round;
  return { round, context, tieCode: TIE_CODE_MAP[round] || null };
}

/** 过滤出对当前座位合法且在截止游标与当前天数内的事件 */
function filterAuthorizedEvents(raw, seat, visibleUntilSeq, day) {
  return raw.filter(
    // 可见性门 + seq 合法性 + 时间边界：任一不满足即不进索引
    e => authorized(e, seat) && Number.isInteger(e.seq) && e.seq > 0
      && e.seq <= visibleUntilSeq && e.day <= day && !OMIT.has(e.type));
}

/** 计算本轮起点游标（取当前阶段事件或对应平票系统事件的最后一条） */
function computeRoundStart(events, day, phase, tieCode) {
  const markers = events.filter(
    // 匹配当前天/阶段的阶段标记或平票系统事件
    e => e.day === day && e.phase === phase
      && (e.type === 'phase' || tieCode && e.type === 'system' && e.data?.code === tieCode));
  return markers.length ? markers[markers.length - 1].seq : 0;
}

/** 推导本轮发言顺序（请求显式顺序 → 昨日顺序 → 竞选上警顺序） */
function resolveSpeechOrder(request, game, events, ctx) {
  let order = seats(request.speechOrder);
  if (!order.length && ctx.round === 'day') order = seats(game.lastSpeechOrder);
  if (!order.length && ctx.round === 'campaign') {
    order = seats(events
      // 过滤本轮上警事件
      .filter(e => e.day === ctx.day && e.phase === ctx.phase && e.seq >= ctx.roundStart && e.type === 'sheriff_run' && e.data?.run)
      // 提取上警者座位号
      .map(e => e.actor));
  }
  return order;
}

/** 从已过滤事件中挑选进入索引的记录（私密结果优先，最多 4 条，其余从最新补齐） */
function selectRecords(events) {
  const priority = events
    // 筛选私密结果事件
    .filter(e => PRIVATE_RESULTS.has(e.type)).slice(-4);
  const selected = new Set(priority
    // 收集优先入选的事件 seq
    .map(e => e.seq));
  for (let i = events.length - 1; i >= 0 && selected.size < MAX_RECORDS; i--) {
    selected.add(events[i].seq);
  }
  return events
    // 按原序保留已选中的事件
    .filter(e => selected.has(e.seq))
    // 投影为精简索引行
    .map(record);
}

/** 提取本人发起的合法预言家查验记录 */
function extractPrivateChecks(events, seat) {
  return events
    // 仅收本人发起且目标与结论均合法的查验事件
    .filter(e => e.type === 'seer_check' && e.actor === seat && Number.isInteger(e.data?.target) && typeof e.data?.isWolf === 'boolean')
    // 投影为 {id, day, target, result}
    .map(e => ({ id: e.seq, day: e.day, target: e.data.target, result: e.data.isWolf ? 'wolf' : 'good' }));
}

/** 组装证据合同的基础元数据字段 */
function buildContractMeta(game, player, request, ctx) {
  const maxVisibleSeq = ctx.raw
    // 仅统计当前座位可见的事件
    .filter(e => authorized(e, player.seat))
    // 取最大 seq 作为冻结上界
    .reduce((max, e) => Math.max(max, e.seq || 0), 0);
  return {
    version: VERSION,
    gameId: game.id,
    ownerProfileId: game.ownerProfileId || null,
    seat: player.seat,
    day: ctx.day,
    phase: ctx.phase,
    task: request.task,
    round: ctx.round,
    roundStart: ctx.roundStart,
    contentLocale: game.contentLocale || 'zh-CN',
    rulesetId: game.rulesetId || 'legacy-1.5.2',
    rulesetVersion: game.rulesetVersion || '1',
    rulesDigest: game.rulesDigest || null,
    visibleUntilSeq: Math.min(ctx.visibleUntilSeq, maxVisibleSeq),
    role: player.role,
  };
}

/**
 * 构造"回合与证据边界"合同（决策与发言共用的冻结事实集）。
 *
 * @param {object} game 对局
 * @param {object} player 本人（含 seat/role）
 * @param {object} request 决策请求（task/speechOrder 等）
 * @param {{visibleEvents?: Array, visibleUntilSeq?: number}} [opts] 可注入的可见事件与截止游标
 * @returns {object} 证据合同
 */
function build(game, player, request, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  const raw = readVisibleEvents(game, player, visibleEvents);
  const day = Number(game.day) || 0, phase = game.phase || 'unknown';
  const events = filterAuthorizedEvents(raw, player.seat, visibleUntilSeq, day);
  const { round, context, tieCode } = resolveRoundContext(request);
  const roundStart = computeRoundStart(events, day, phase, tieCode);
  const said = seats(events
    // 筛选本轮已发生的匹配上下文发言
    .filter(e => e.day === day && e.phase === phase && e.seq >= roundStart && e.type === 'speech' && (e.data?.context || 'day') === context)
    // 提取发言者座位号
    .map(e => e.actor));
  const order = resolveSpeechOrder(request, game, events, { round, day, phase, roundStart });
  const records = selectRecords(events);
  const meta = buildContractMeta(game, player, request, { day, phase, round, roundStart, visibleUntilSeq, raw });
  return {
    ...meta,
    previousSpeakers: seats(events
      // 筛选往轮发言或狼人提议且本轮未发言的记录
      .filter(e => ['speech', 'wolf_propose'].includes(e.type) && !said.includes(e.actor))
      // 提取往轮发言者座位号
      .map(e => e.actor)),
    hasOwnVote: events.some(
      // 检查本人是否已投过票
      e => e.type === 'vote_cast' && e.actor === player.seat),
    privateChecks: extractPrivateChecks(events, player.seat),
    said,
    order,
    waiting: order.filter(
      // 排除本人及本轮已发言者
      s => s !== player.seat && !said.includes(s)),
    records,
    omitted: events.length - records.length,
  };
}

/** 格式化座位号列表（英文逗号分隔；中文「N号」顿号连接；空列表返回 none/无） */
function formatSeatList(values, en) {
  if (!values.length) return en ? 'none' : '无';
  return en ? values.join(', ') : values
    // 中文座位加「号」后缀
    .map(s => `${s}号`).join('、');
}

/**
 * 渲染提示词头部的两行（本轮时间边界 + 本轮已发言）。
 *
 * @param {object} c 证据合同
 * @param {boolean} en 是否英文
 * @returns {string[]} 头部行数组
 */
function renderHeaderLines(c, en) {
  const saidText = formatSeatList(c.said, en);
  if (en) {
    const label = ROUND_LABELS_EN[c.round] || c.phase;
    return [
      `[TURN AND EVIDENCE] Day ${c.day} · ${label}; seat ${c.seat}, task ${c.task}; authorized cutoff seq ${c.visibleUntilSeq}. Rules ${c.rulesetId}/${c.rulesetVersion}.`,
      `Already spoke in this round: ${saidText}. Historical speeches require their original day and round.`,
    ];
  }
  const label = ROUND_LABELS_ZH[c.round] || c.phase;
  return [
    `【本轮时间与证据边界】第${c.day}天 · ${label}，现在轮到${c.seat}号；任务 ${c.task}；可见截止 seq ${c.visibleUntilSeq}；规则 ${c.rulesetId}/${c.rulesetVersion}。`,
    `本轮已发言：${saidText}。历史发言可引用，但须注明此前轮次。`,
  ];
}

/**
 * 追加警长竞选演讲的专属约束行（首夜查验、预言家报验、狼人悍跳）。
 *
 * @param {string[]} lines 输出行数组（就地追加）
 * @param {object} c 证据合同
 * @param {object} player 本人
 * @param {boolean} en 是否英文
 * @returns {void}
 */
function appendSheriffSpeechNotes(lines, c, player, en) {
  if (c.task !== 'sheriff_speech') return;
  if (c.day === 1) {
    lines.push(en ? 'No public speech or ballot existed before the first check. A first check cannot be motivated by today’s speech or campaign.'
      : '首夜前没有本局公开发言或票型。首验理由只能是当时的座位偏好等，不能是今天“上警积极/发言强势”。');
  }
  if (player.role === 'seer') {
    lines.push(en ? 'Report checks only as recorded in your private results; withholding is allowed, altering or inventing checks is not.'
      : '报查验须符合“你确知”；可藏信息，不能改报或多报。');
  }
  if (ROLES[player.role]?.team === 'wolf') {
    lines.push(en ? 'Wolves may bluff a role or a check, but not invent real speech order, ballots or causality.'
      : '狼人仍可悍跳、报假查验；但须符合夜次与因果，不能编造他人已发言/投票。');
  }
}

/**
 * 追加公开任务正文部分（待发言座位、未发生轮次提示、因果规则与警长演讲提示）。
 *
 * @param {string[]} lines 输出行数组（就地追加）
 * @param {object} c 证据合同
 * @param {object} player 本人
 * @param {boolean} en 是否英文
 * @returns {void}
 */
function appendPublicBodyLines(lines, c, player, en) {
  if (c.order.length) {
    const waitingText = formatSeatList(c.waiting, en);
    lines.push(en ? `Other seats yet to speak: ${waitingText}. Names, personality and campaigning are not speech evidence.`
      : `本轮其他尚未发言者：${waitingText}。上警/昵称/性格不是发言证据，不许编造后置位观点。`);
  }
  const roundNote = (en ? ROUND_NOTES_EN : ROUND_NOTES_ZH)[c.round];
  if (roundNote) lines.push(roundNote);
  lines.push(en ? 'Later speech/campaign/votes cannot explain an earlier night choice. Claims are unverified; beliefs and plans are not engine facts. Quote only text actually supplied, not an omitted record. Missing evidence permits a specific question or uncertainty.'
    : '过去行动的理由仅限当时已知信息，不能用今天上警/发言/投票解释昨夜选人。宣称未经证实；信念与计划不是引擎事实。原话须确实提供，省略记录不能编造原话；缺证据可具体提问或表达不确定。');
  appendSheriffSpeechNotes(lines, c, player, en);
}

/**
 * 格式化单条证据索引行。
 *
 * @param {object} r 索引行对象
 * @returns {string} 管道分隔的单行文本
 */
function formatRecordRow(r) {
  const head = `${r.id}|${r.day}/${r.phase}|${r.actor || 0}|${r.scope}/${r.category}|${r.type}`;
  if (r.check) return `${head}|${r.check.target}:${r.check.result}`;
  if (r.claim) return `${head}|${r.claim.kind}:${r.claim.subject}:${r.claim.value}`;
  if (r.reveal) return `${head}|${r.reveal.seat}:${r.reveal.role}`;
  if (r.seats) return `${head}|${r.seats.join(',')}`;
  if (r.seat) return `${head}|${r.seat}`;
  return head;
}

/**
 * 追加索引正文、未列入条数与输出格式约束。
 *
 * @param {string[]} lines 输出行数组（就地追加）
 * @param {object} c 证据合同
 * @param {boolean} en 是否英文
 * @returns {void}
 */
function appendFooterLines(lines, c, en) {
  lines.push(en ? 'INDEX rows=id|day/phase|speaker|scope/category|type|detail. Statements/claims are not proof. Private results stay private; IDs stay out of speech.'
    : '索引行=id|天/阶段|座位|可见性/类别|类型|详情。发言/宣称不是身份实锤；私密结果只供自己判断，正文不报编号。');
  lines.push(c.records.map(formatRecordRow).join('\n'),
    en ? `Unindexed records: ${c.omitted}.` : `未列入索引：${c.omitted} 条。`);
  if (PUBLIC_TASKS.has(c.task)) {
    lines.push(en ? `Alongside the task fields return intent (${INTENTS.join('|')}) and evidenceIds (0–6 DISTINCT IDs from this index). [] is valid when unsure or bluffing; never forge support. Give no reasoning trace.`
      : `在任务字段之外返回 intent（${INTENTS.join('|')}）和 evidenceIds（本索引中 0–6 个不重复 ID）。不确定或伪装可填 []，不伪造证据；不输出思考链。`);
  }
  lines.push(en ? 'Direct timeline assertions and your private checks are checked after generation. Attribute quotations; a quote is not proof. If rejected, rewrite a complete answer rather than truncating it.'
    : `直接时序断言和本人查验会在输出后检查；引用注明来源，不当作实锤。公开正文最多 ${Speech.MAX_ZH_CHARS} 字符，改写完整答案，不截断。`);
}

/**
 * 把证据合同渲染成发给模型的提示词（**本函数的输出文本即契约，改动需逐字节核对**）。
 *
 * 中英双语按 `contentLocale` 分支；`PUBLIC_TASKS` 之外的任务只回第一行（时间与边界）。
 * 各轮次的"尚未发生"提示决定模型不能引用未来事件，属于防幻觉的关键约束。
 *
 * @param {object} contract 证据合同
 * @param {object} player 本人（含 role）
 * @returns {string} 提示词文本
 */
function render(contract, player) {
  const en = contract.contentLocale === 'en-US';
  const lines = renderHeaderLines(contract, en);
  if (!PUBLIC_TASKS.has(contract.task)) return lines[0];
  appendPublicBodyLines(lines, contract, player, en);
  appendFooterLines(lines, contract, en);
  return lines.join('\n');
}

/**
 * 校验模型返回的 `intent` 与 `evidenceIds`，再交给发言守卫做文本检查。
 *
 * 三条硬约束：`intent` 必须在枚举内；`evidenceIds` 必须是最多 6 个元素的数组；
 * 每个 id 必须**不重复**且**确实出现在本次冻结索引里**——引用隐藏、未来或省略的记录一律拒绝。
 * 非公开任务直接返回 null（不做这两项校验）。
 *
 * @param {object} payload 模型输出
 * @param {object} contract 证据合同
 * @returns {string|null} 错误说明（null 表示通过；文本类问题由 Speech.error 返回）
 */
function validate(payload, contract) {
  if (!PUBLIC_TASKS.has(contract.task) || !payload || typeof payload !== 'object') return null;
  const en = contract.contentLocale === 'en-US';
  if (!INTENTS.includes(payload.intent)) return en ? 'Return a valid intent from the task contract.' : '请返回任务合同中的有效 intent。';
  if (!Array.isArray(payload.evidenceIds) || payload.evidenceIds.length > 6) return en ? 'Return evidenceIds as an array of at most 6 IDs; [] is allowed.' : 'evidenceIds 须为最多 6 个 ID 的数组；无证据可填 []。';
  return evidenceIdsError(payload.evidenceIds, contract, en) || Speech.error(payload, contract);
}

/**
 * 校验 `evidenceIds` 的取值：不重复，且全部来自本次冻结索引。
 *
 * 调用点在数组形态检查**之后**，因此 `contract.records` 一定已可安全读取。
 *
 * @param {number[]} ids 模型给出的证据 id
 * @param {object} contract 证据合同
 * @param {boolean} en 是否英文对局
 * @returns {string|null} 错误说明；null 表示通过
 */
function evidenceIdsError(ids, contract, en) {
  // 允许的 id 集合来自本次冻结索引；不在其中一律视为伪造证据
  const allowed = new Set(contract.records.map(r => r.id));
  // 去重后长度不变＝无重复；再逐个确认都在冻结索引里
  if (new Set(ids).size !== ids.length || ids.some(id => !Number.isInteger(id) || !allowed.has(id))) return en
    ? 'Evidence IDs must be distinct and supplied in this frozen visible index; never cite hidden, future or omitted records.'
    : '证据 ID 须不重复且来自本次冻结可见索引，不能引用隐藏、未来或未提供的记录。';
  return null;
}
module.exports = { VERSION, SPEECH_GUARD_VERSION: Speech.VERSION, PUBLIC_TASKS, INTENTS, MAX_RECORDS, build, render, validate };
