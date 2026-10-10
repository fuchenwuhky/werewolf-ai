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

/**
 * 构造"回合与证据边界"合同（决策与发言共用的冻结事实集）。
 *
 * 关键约定：
 *   · 只收**该座位可见**、seq 合法、不晚于可见截止、不晚于当前天数、且不在省略名单里的事件；
 *   · `visibleUntilSeq` 是**冻结**的可见边界（取声明值与实际最大 seq 的较小者），保证模型不能引用未来事件；
 *   · 记录按"私密结果优先 + 最近的若干条"挑选，上限 `MAX_RECORDS`；其余计入 `omitted`；
 *   · `round`/`context`/`tieCode` 由任务类型推导，决定本轮"哪些事还没发生"。
 *
 * @param {object} game 对局
 * @param {object} player 本人（含 seat/role）
 * @param {object} request 决策请求（task/speechOrder 等）
 * @param {{visibleEvents?: Array, visibleUntilSeq?: number}} [opts] 可注入的可见事件与截止游标
 * @returns {object} 证据合同
 */
function build(game, player, request, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  const raw = visibleEvents || (typeof game.visibleEvents === 'function' ? game.visibleEvents(player.seat, 0) : []);
  // 可见性门 + seq 合法性 + 时间边界：任一不满足即不进索引（这是唯一的准入判据）
  const events = raw.filter(e => authorized(e, player.seat) && Number.isInteger(e.seq) && e.seq > 0
    && e.seq <= visibleUntilSeq && e.day <= (Number(game.day) || 0) && !OMIT.has(e.type));
  const day = Number(game.day) || 0, phase = game.phase || 'unknown';
  const round = request.task === 'sheriff_speech' ? request.speechRound === 'sheriff_pk' || request.canWithdraw === false ? 'sheriff_pk' : 'campaign'
    : request.task === 'speech' ? 'day' : request.task === 'pk_speech' ? 'exile_pk' : request.task === 'lastwords' ? 'lastwords' : request.task;
  const context = round === 'campaign' ? 'sheriff' : ['sheriff_pk', 'exile_pk'].includes(round) ? 'pk' : round;
  const tieCode = round === 'sheriff_pk' ? 'sheriff_tie' : round === 'exile_pk' ? 'exile_tie' : null;
  // 本轮起点标记：阶段事件，或本轮的平票系统事件
  const markers = events.filter(e => e.day === day && e.phase === phase
    && (e.type === 'phase' || tieCode && e.type === 'system' && e.data?.code === tieCode));
  const roundStart = markers.length ? markers[markers.length - 1].seq : 0;
  // 本轮已发言者：同一天同一阶段、起点之后、且上下文匹配的发言
  const said = seats(events.filter(e => e.day === day && e.phase === phase && e.seq >= roundStart
  // （续）取这些发言的发言人座位（去重）
    && e.type === 'speech' && (e.data?.context || 'day') === context).map(e => e.actor));
  let order = seats(request.speechOrder);
  if (!order.length && round === 'day') order = seats(game.lastSpeechOrder);
  // 竞选轮没有显式顺序时，用「上警」事件的顺序兜底
  if (!order.length && round === 'campaign') order = seats(events.filter(e => e.day === day && e.phase === phase
  // （续）取上警者座位（去重）
    && e.seq >= roundStart && e.type === 'sheriff_run' && e.data?.run).map(e => e.actor));
  // 私密结果优先入选（最多 4 条）：它们最影响本人判断
  const priority = events.filter(e => PRIVATE_RESULTS.has(e.type)).slice(-4);
  // （续）取它们的 seq 作为「已选」集合
  const selected = new Set(priority.map(e => e.seq));
  // 从最新往回补足到上限：私密结果已优先入选，这里补齐最近的一般事件
  for (let i = events.length - 1; i >= 0 && selected.size < MAX_RECORDS; i--) selected.add(events[i].seq);
  // 按 seq 取出索引行（顺序即事件顺序）
  const records = events.filter(e => selected.has(e.seq)).map(record);
  return { version: VERSION, gameId: game.id, ownerProfileId: game.ownerProfileId || null, seat: player.seat,
    day, phase, task: request.task, round, roundStart, contentLocale: game.contentLocale || 'zh-CN',
    rulesetId: game.rulesetId || 'legacy-1.5.2', rulesetVersion: game.rulesetVersion || '1', rulesDigest: game.rulesDigest || null,
  // 冻结可见边界：取声明值与实际最大可见 seq 的较小者，保证模型不能引用未来事件
    visibleUntilSeq: Math.min(visibleUntilSeq, raw.filter(e => authorized(e, player.seat)).reduce((max, e) => Math.max(max, e.seq || 0), 0)),
  // 往轮发言人：说过话/狼人提议过、但本轮尚未发言的座位
    role: player.role, previousSpeakers: seats(events.filter(e => ['speech', 'wolf_propose'].includes(e.type) && !said.includes(e.actor)).map(e => e.actor)),
  // 本人是否已投过票
    hasOwnVote: events.some(e => e.type === 'vote_cast' && e.actor === player.seat),
  // 本人查验记录：只收本人发起、且目标与结论都合法的 seer_check
    privateChecks: events.filter(e => e.type === 'seer_check' && e.actor === player.seat && Number.isInteger(e.data?.target) && typeof e.data?.isWolf === 'boolean')
  // （续）投影成 {id, day, target, result}
      .map(e => ({ id: e.seq, day: e.day, target: e.data.target, result: e.data.isWolf ? 'wolf' : 'good' })),
  // 待发言：顺序里尚未发言的其他座位
    said, order, waiting: order.filter(s => s !== player.seat && !said.includes(s)),
    records, omitted: events.length - records.length };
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
  const en = contract.contentLocale === 'en-US', c = contract;
  // 座位列表的本地化：英文逗号分隔，中文用「N号」顿号连接；空列表给"无/none"
  const list = values => values.length ? en ? values.join(', ') : values.map(s => `${s}号`).join('、') : en ? 'none' : '无';
  const labels = en ? { campaign: 'Sheriff campaign', sheriff_pk: 'Sheriff tie-break', day: 'daytime speeches', exile_pk: 'exile tie-break', lastwords: 'last words' }
    : { campaign: '警上竞选首轮', sheriff_pk: '警长竞选平票 PK', day: '白天发言', exile_pk: '放逐平票 PK', lastwords: '遗言' };
  const lines = en ? [
    `[TURN AND EVIDENCE] Day ${c.day} · ${labels[c.round] || c.phase}; seat ${c.seat}, task ${c.task}; authorized cutoff seq ${c.visibleUntilSeq}. Rules ${c.rulesetId}/${c.rulesetVersion}.`,
    `Already spoke in this round: ${list(c.said)}. Historical speeches require their original day and round.`,
  ] : [
    `【本轮时间与证据边界】第${c.day}天 · ${labels[c.round] || c.phase}，现在轮到${c.seat}号；任务 ${c.task}；可见截止 seq ${c.visibleUntilSeq}；规则 ${c.rulesetId}/${c.rulesetVersion}。`,
    `本轮已发言：${list(c.said)}。历史发言可引用，但须注明此前轮次。`,
  ];
  if (!PUBLIC_TASKS.has(c.task)) return lines[0];
  if (c.order.length) lines.push(en ? `Other seats yet to speak: ${list(c.waiting)}. Names, personality and campaigning are not speech evidence.`
    : `本轮其他尚未发言者：${list(c.waiting)}。上警/昵称/性格不是发言证据，不许编造后置位观点。`);
  if (c.round === 'campaign') lines.push(en ? 'The Sheriff ballot, result and today’s exile vote have NOT happened.' : '竞选未结束；本轮警长投票、当选结果和今天放逐投票尚未发生。');
  if (c.round === 'sheriff_pk') lines.push(en ? 'Use only indexed results from the first Sheriff ballot; the tie-break ballot has NOT happened.' : '首轮警长票型只以证据索引为准；PK 重投尚未发生。警长票不是放逐票。');
  if (c.round === 'day') lines.push(en ? 'Today’s exile ballot and outcome have NOT happened. Campaign and last-words speeches are not this round.' : '今天放逐投票及其结果尚未发生；警上和遗言不算本轮白天发言。');
  if (c.round === 'exile_pk') lines.push(en ? 'The first exile result belongs to the record; the runoff result does NOT exist yet.' : '首轮放逐票型以记录为准；PK 重投及结果尚未发生。');
  lines.push(en ? 'Later speech/campaign/votes cannot explain an earlier night choice. Claims are unverified; beliefs and plans are not engine facts. Quote only text actually supplied, not an omitted record. Missing evidence permits a specific question or uncertainty.'
    : '过去行动的理由仅限当时已知信息，不能用今天上警/发言/投票解释昨夜选人。宣称未经证实；信念与计划不是引擎事实。原话须确实提供，省略记录不能编造原话；缺证据可具体提问或表达不确定。');
  if (c.task === 'sheriff_speech') {
    if (c.day === 1) lines.push(en ? 'No public speech or ballot existed before the first check. A first check cannot be motivated by today’s speech or campaign.' : '首夜前没有本局公开发言或票型。首验理由只能是当时的座位偏好等，不能是今天“上警积极/发言强势”。');
    if (player.role === 'seer') lines.push(en ? 'Report checks only as recorded in your private results; withholding is allowed, altering or inventing checks is not.' : '报查验须符合“你确知”；可藏信息，不能改报或多报。');
    if (ROLES[player.role]?.team === 'wolf') lines.push(en ? 'Wolves may bluff a role or a check, but not invent real speech order, ballots or causality.' : '狼人仍可悍跳、报假查验；但须符合夜次与因果，不能编造他人已发言/投票。');
  }
  lines.push(en ? 'INDEX rows=id|day/phase|speaker|scope/category|type|detail. Statements/claims are not proof. Private results stay private; IDs stay out of speech.'
    : '索引行=id|天/阶段|座位|可见性/类别|类型|详情。发言/宣称不是身份实锤；私密结果只供自己判断，正文不报编号。');
  // 索引正文：一行一条，按类型拼接细节字段（无细节则留空）
  lines.push(c.records.map(r => `${r.id}|${r.day}/${r.phase}|${r.actor || 0}|${r.scope}/${r.category}|${r.type}`
    + (r.check ? `|${r.check.target}:${r.check.result}` : r.claim ? `|${r.claim.kind}:${r.claim.subject}:${r.claim.value}`
      : r.reveal ? `|${r.reveal.seat}:${r.reveal.role}` : r.seats ? `|${r.seats.join(',')}` : r.seat ? `|${r.seat}` : '')).join('\n'),
  en ? `Unindexed records: ${c.omitted}.` : `未列入索引：${c.omitted} 条。`);
  if (PUBLIC_TASKS.has(c.task)) lines.push(en ? `Alongside the task fields return intent (${INTENTS.join('|')}) and evidenceIds (0–6 DISTINCT IDs from this index). [] is valid when unsure or bluffing; never forge support. Give no reasoning trace.`
    : `在任务字段之外返回 intent（${INTENTS.join('|')}）和 evidenceIds（本索引中 0–6 个不重复 ID）。不确定或伪装可填 []，不伪造证据；不输出思考链。`);
  lines.push(en ? 'Direct timeline assertions and your private checks are checked after generation. Attribute quotations; a quote is not proof. If rejected, rewrite a complete answer rather than truncating it.'
    : `直接时序断言和本人查验会在输出后检查；引用注明来源，不当作实锤。公开正文最多 ${Speech.MAX_ZH_CHARS} 字符，改写完整答案，不截断。`);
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
