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
const seats = values => [...new Set((Array.isArray(values) ? values : []).filter(n => Number.isInteger(n) && n > 0))];
const authorized = (e, seat) => e.visibleTo === 'all' || Array.isArray(e.visibleTo) && e.visibleTo.includes(seat);

function record(event) {
  const d = event.data || {}, scope = event.visibleTo === 'all' ? 'public' : 'private';
  const category = event.type === 'claim' ? 'unverified_claim'
    : ['speech', 'wolf_propose'].includes(event.type) ? 'player_statement'
      : PRIVATE_RESULTS.has(event.type) ? 'private_result' : 'engine_event';
  const row = { id: event.seq, day: event.day, phase: event.phase, type: event.type, actor: event.actor, scope, category };
  // Never copy arbitrary payload/text or hidden role/death-cause fields into a fact summary.
  if (event.type === 'claim') row.claim = { kind: ['seer','witch','guard','hunter','villager','other'].includes(d.kind) ? d.kind : 'other',
    subject: Number.isInteger(d.subject) ? d.subject : 0, value: ['self','wolf','good','save','poison'].includes(d.value) ? d.value : 'unknown' };
  if (event.type === 'seer_check') row.check = { target: d.target, result: d.isWolf ? 'wolf' : 'good' };
  if (event.type === 'gargoyle_check') row.check = { target: d.target, role: ROLES[d.role] ? d.role : 'unknown' };
  if (event.type === 'gravedigger_info') row.gravedigger = { target: d.target, isWolf: typeof d.isWolf === 'boolean' ? d.isWolf : null };
  if (event.type === 'deaths') row.seats = seats((d.deaths || []).map(item => item.seat));
  if (event.type === 'role_reveal') row.reveal = { seat: d.seat, role: ROLES[d.role] ? d.role : 'unknown' };
  if (event.type === 'sheriff_elected') row.seat = d.seat;
  return row;
}

function build(game, player, request, { visibleEvents, visibleUntilSeq = Infinity } = {}) {
  const raw = visibleEvents || (typeof game.visibleEvents === 'function' ? game.visibleEvents(player.seat, 0) : []);
  const events = raw.filter(e => authorized(e, player.seat) && Number.isInteger(e.seq) && e.seq > 0
    && e.seq <= visibleUntilSeq && e.day <= (Number(game.day) || 0) && !OMIT.has(e.type));
  const day = Number(game.day) || 0, phase = game.phase || 'unknown';
  const round = request.task === 'sheriff_speech' ? request.speechRound === 'sheriff_pk' || request.canWithdraw === false ? 'sheriff_pk' : 'campaign'
    : request.task === 'speech' ? 'day' : request.task === 'pk_speech' ? 'exile_pk' : request.task === 'lastwords' ? 'lastwords' : request.task;
  const context = round === 'campaign' ? 'sheriff' : ['sheriff_pk', 'exile_pk'].includes(round) ? 'pk' : round;
  const tieCode = round === 'sheriff_pk' ? 'sheriff_tie' : round === 'exile_pk' ? 'exile_tie' : null;
  const markers = events.filter(e => e.day === day && e.phase === phase
    && (e.type === 'phase' || tieCode && e.type === 'system' && e.data?.code === tieCode));
  const roundStart = markers.length ? markers[markers.length - 1].seq : 0;
  const said = seats(events.filter(e => e.day === day && e.phase === phase && e.seq >= roundStart
    && e.type === 'speech' && (e.data?.context || 'day') === context).map(e => e.actor));
  let order = seats(request.speechOrder);
  if (!order.length && round === 'day') order = seats(game.lastSpeechOrder);
  if (!order.length && round === 'campaign') order = seats(events.filter(e => e.day === day && e.phase === phase
    && e.seq >= roundStart && e.type === 'sheriff_run' && e.data?.run).map(e => e.actor));
  const priority = events.filter(e => PRIVATE_RESULTS.has(e.type)).slice(-4);
  const selected = new Set(priority.map(e => e.seq));
  for (let i = events.length - 1; i >= 0 && selected.size < MAX_RECORDS; i--) selected.add(events[i].seq);
  const records = events.filter(e => selected.has(e.seq)).map(record);
  return { version: VERSION, gameId: game.id, ownerProfileId: game.ownerProfileId || null, seat: player.seat,
    day, phase, task: request.task, round, roundStart, contentLocale: game.contentLocale || 'zh-CN',
    rulesetId: game.rulesetId || 'legacy-1.5.2', rulesetVersion: game.rulesetVersion || '1', rulesDigest: game.rulesDigest || null,
    visibleUntilSeq: Math.min(visibleUntilSeq, raw.filter(e => authorized(e, player.seat)).reduce((max, e) => Math.max(max, e.seq || 0), 0)),
    role: player.role, previousSpeakers: seats(events.filter(e => ['speech', 'wolf_propose'].includes(e.type) && !said.includes(e.actor)).map(e => e.actor)),
    hasOwnVote: events.some(e => e.type === 'vote_cast' && e.actor === player.seat),
    privateChecks: events.filter(e => e.type === 'seer_check' && e.actor === player.seat && Number.isInteger(e.data?.target) && typeof e.data?.isWolf === 'boolean')
      .map(e => ({ id: e.seq, day: e.day, target: e.data.target, result: e.data.isWolf ? 'wolf' : 'good' })),
    said, order, waiting: order.filter(s => s !== player.seat && !said.includes(s)),
    records, omitted: events.length - records.length };
}

function render(contract, player) {
  const en = contract.contentLocale === 'en-US', c = contract;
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

function validate(payload, contract) {
  if (!PUBLIC_TASKS.has(contract.task) || !payload || typeof payload !== 'object') return null;
  const en = contract.contentLocale === 'en-US';
  if (!INTENTS.includes(payload.intent)) return en ? 'Return a valid intent from the task contract.' : '请返回任务合同中的有效 intent。';
  if (!Array.isArray(payload.evidenceIds) || payload.evidenceIds.length > 6) return en ? 'Return evidenceIds as an array of at most 6 IDs; [] is allowed.' : 'evidenceIds 须为最多 6 个 ID 的数组；无证据可填 []。';
  const allowed = new Set(contract.records.map(r => r.id)), ids = payload.evidenceIds;
  if (new Set(ids).size !== ids.length || ids.some(id => !Number.isInteger(id) || !allowed.has(id))) return en
    ? 'Evidence IDs must be distinct and supplied in this frozen visible index; never cite hidden, future or omitted records.'
    : '证据 ID 须不重复且来自本次冻结可见索引，不能引用隐藏、未来或未提供的记录。';
  return Speech.error(payload, contract);
}
module.exports = { VERSION, SPEECH_GUARD_VERSION: Speech.VERSION, PUBLIC_TASKS, INTENTS, MAX_RECORDS, build, render, validate };
