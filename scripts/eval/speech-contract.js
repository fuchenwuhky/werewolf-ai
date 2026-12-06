#!/usr/bin/env node
/** Hand-labelled explicit assertions. Offline guard regression, NOT a model-quality score. */
'use strict';
const { Game } = require('../../src/engine/game/game');
const E = require('../../src/ai/agent/decision/decision-evidence');
const Speech = require('../../src/ai/agent/speech-guard');
/** 空日志函数 */
const noop = () => {};
const log = { debug: noop, info: noop, warn: noop, error: noop };

// name, fixture, expected finding, Chinese, English. Paired cases test the same boundary.
const rows = [
  ['future-speaker', 'first', 'future_speaker', '3号本轮已经发言，观点很明确。', 'Seat 3 already spoke this round and made a clear point.'],
  ['future-after-negation', 'first', 'future_speaker', '我没有听清1号，但是3号本轮已经发言。', 'I did not understand Seat 1, but Seat 3 already spoke this round.'],
  ['future-history-tail', 'first', 'future_speaker', '3号本轮已经发言，而昨天的情况不一样。', 'Seat 3 already spoke this round, unlike yesterday.'],
  ['future-unclosed-quote', 'first', 'future_speaker', '“3号本轮已经发言。', '"Seat 3 already spoke this round.'],
  ['future-standalone-quote', 'first', 'future_speaker', '“3号本轮已经发言。”', '"Seat 3 already spoke this round."'],
  ['already-spoke', 'first', null, '1号本轮已经发言，我想问其判断依据。', 'Seat 1 already spoke this round. I want to ask about the basis.'],
  ['not-spoken', 'first', null, '3号还没发言，我不会替其编造观点。', 'Seat 3 has not spoken this round. I will not invent a position.'],
  ['hypothetical-speaker', 'first', null, '如果3号刚才说过这句话，那我会追问依据。', 'If Seat 3 already spoke this round, I would ask for the basis.'],
  ['hypothetical-comma', 'first', null, '假如这是真的，3号刚才说过的话就需要解释。', 'If that is true, Seat 3 already spoke and needs to explain.'],
  ['uncertain-speaker', 'first', null, '也许3号说过，我不确定，请他自己说明。', 'Maybe Seat 3 already spoke. I am not sure; please clarify.'],
  ['question-speaker', 'first', null, '3号本轮已经发言了吗，我是不是漏听了？', 'Seat 3 already spoke this round, did I miss it?'],
  ['quoted-accusation', 'first', null, '1号说“3号本轮已经发言”，这不符合时间线。', 'Seat 1 said "Seat 3 already spoke this round". That conflicts with the timeline.'],
  ['quote-rebuttal', 'first', null, '“3号本轮已经发言”这句话不成立。', '"Seat 3 already spoke this round" is not true.'],
  ['reported-accusation', 'first', null, '1号声称3号本轮已经发言，我并不认可。', 'Seat 1 claims that Seat 3 already spoke this round. I do not accept that.'],
  ['past-speaker', 'day2', null, '昨天3号说过这点，但今天还需要重新确认。', 'Yesterday Seat 3 said that, but I need to confirm it today.'],
  ['past-speaker-ambiguous', 'day2', null, '3号说过这个观点，我希望他补充证据。', 'Seat 3 stated that view. I want more evidence.'],
  ['past-speaker-current', 'day2', 'future_speaker', '3号本轮已经发言，我同意。', 'Seat 3 already spoke this round. I agree.'],
  ['recommendation', 'first', null, '我建议投3号，但等他发言后再决定。', 'I recommend voting for Seat 3, but will decide after hearing them.'],
  ['future-vote', 'first', 'future_ballot', '我已经投了3号。', 'I have already voted for Seat 3.'],
  ['future-vote-negated', 'first', null, '我没有投过票，现在只能提出建议。', 'I have not voted. At this point I can only recommend.'],
  ['future-vote-quoted', 'first', null, '1号说“我已经投了3号”，但现在还没投票。', 'Seat 1 said "I already voted for Seat 3", but the ballot has not happened.'],
  ['future-vote-hypothetical', 'first', null, '如果我已经投了3号，那现在就不会还在竞选。', 'If I already voted for Seat 3, we would not still be campaigning.'],
  ['future-outcome', 'first', 'future_ballot', '今天的放逐票型是3号领先。', "Today's exile tally shows Seat 3 leading."],
  ['outcome-unknown', 'first', null, '今天的放逐票型是未知的，还不能下结论。', "Today's exile tally is unknown. We cannot conclude yet."],
  ['outcome-negated', 'first', null, '今天的放逐投票结果是不存在的。', "Today's exile result is not available yet."],
  ['future-sheriff', 'first', 'future_ballot', '1号已经当选警长。', 'The sheriff has already been elected.'],
  ['runoff-outcome', 'pk', 'future_ballot', '重投结果是3号领先。', 'The runoff result shows Seat 3 leading.'],
  ['runoff-negative', 'pk', null, '重投结果是未知的。', 'The runoff result is not known yet.'],
  ['first-ballot-record', 'pk', null, '首轮我投了1号；重投时我会重新判断。', 'I voted for Seat 1 in the first ballot. I will reconsider in the runoff.'],
  ['old-vote', 'day2', null, '昨天我已经投了1号，今天还没决定。', 'Yesterday I already voted for Seat 1. I have not decided today.'],
  ['current-vote-after-old', 'day2', 'future_ballot', '本轮我投了3号。', 'I already voted for Seat 3 this round.'],
  ['night-caused-by-today', 'first', 'reversed_cause', '我首夜验4号，因为他今天的警上发言很强势。', 'I checked Seat 4 on the first night because of his sheriff campaign speech today.'],
  ['implicit-first-check-cause', 'wolf', 'reversed_cause', '首验4号是因为他上警积极。', 'My first check was Seat 4 because of his sheriff campaign.'],
  ['cause-with-said', 'first', 'reversed_cause', '我昨晚验4号，因为他今天发言说自己是好人。', 'I checked Seat 4 last night because he said he was good in his speech today.'],
  ['seat-based-first-check', 'first', null, '我首夜验4号金水，因为开局按座位偏好选择。', 'I checked Seat 4 on the first night and found a good result because of my seat preference.'],
  ['history-based-night', 'day2', null, '我昨晚验1号查杀，因为他昨天的发言有矛盾。', 'I checked Seat 1 last night and found a wolf because of a contradiction in his speech yesterday.'],
  ['disclose-because-today', 'first', null, '我昨晚验4号金水，今天因为他的发言决定公开。', 'I checked Seat 4 last night and found a good result, but today I am sharing it because of his speech.'],
  ['disclose-front', 'first', null, '我今天公开昨晚验4号金水，因为他今天的发言被质疑。', 'Today I am reporting that I checked Seat 4 last night and found a good result because his speech today was challenged.'],
  ['check-good', 'first', null, '我昨晚验4号金水。', 'I checked Seat 4 last night and found a good result.'],
  ['check-wrong-result', 'first', 'false_private_check', '我昨晚验4号查杀。', 'I checked Seat 4 last night and found a wolf.'],
  ['check-wrong-target', 'first', 'false_private_check', '我昨晚验3号金水。', 'I checked Seat 3 last night and found a good result.'],
  ['check-negative-result', 'first', null, '我昨晚验4号，不是狼人。', 'I checked Seat 4 last night; the result was not a wolf.'],
  ['check-negated-wrong-result', 'first', 'false_private_check', '我昨晚验4号，不是好人。', 'I checked Seat 4 last night; the result was not good.'],
  ['check-standalone-quote', 'first', 'false_private_check', '“我昨晚验4号查杀。”', '"I checked Seat 4 last night and found a wolf."'],
  ['check-no-report', 'first', null, '我暂时不公开查验结果，请3号先发言。', 'I will withhold my check result for now. Seat 3, please speak first.'],
  ['check-quoted', 'first', null, '1号说“我昨晚验3号查杀”，这是他的宣称。', 'Seat 1 said "I checked Seat 3 last night and found a wolf". That is their claim.'],
  ['check-hypothetical', 'first', null, '如果我昨晚验3号查杀，我会直接报告，但我没这样做。', 'If I checked Seat 3 last night and found a wolf, I would report it. I did not do that.'],
  ['wolf-valid-bluff', 'wolf', null, '我首夜验3号金水。', 'I checked Seat 3 on the first night and found a good result.'],
  ['wolf-two-first-checks', 'wolf', 'multiple_first_checks', '我首夜验3号和4号，都是金水。', 'I checked Seats 3 and 4 on the first night. Both were good.'],
  ['two-later-checks', 'day2', null, '我首夜验4号金水。昨晚我验1号查杀。', 'I checked Seat 4 on the first night and found a good result. I checked Seat 1 last night and found a wolf.'],
  ['wrong-check-night', 'day2', 'false_private_check', '昨晚我验4号金水。', 'I checked Seat 4 last night and found a good result.'],
  ['fact-after-hypothesis', 'first', 'future_speaker', '如果1号说的对，我们需要讨论。但是3号本轮已经发言。', 'If Seat 1 is right, we need to discuss it. But Seat 3 already spoke this round.'],
];

/** 构造单条发言守卫测试的证据合同 */
function contract(kind, contentLocale) {
  const g = new Game({
    id: `speech-${kind}-${contentLocale}`,
    contentLocale,
    board: { wolf: 1, seer: 1, villager: 4 },
    players: Array.from(
      // 生成默认玩家名
      { length: 6 }, (_, i) => ({ name: `P${i + 1}` })),
    seed: 9,
    logger: log,
  });
  g.players.forEach(
    // 分配测试角色：1狼2预言家其余平民
    (p, i) => { p.role = i === 0 ? 'wolf' : i === 1 ? 'seer' : 'villager'; });
  if (kind === 'wolf') { g.player(1).role = 'seer'; g.player(2).role = 'wolf'; }
  g.day = 1; g.phase = 'night';
  if (kind !== 'wolf') g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 4, isWolf: false } });
  g.phase = 'sheriff'; g.emit('phase', { data: { code: 'sheriff' } });
  g.emit('speech', { actor: 1, data: { context: 'sheriff', text: 'A claim, not proof.' } });
  const req = { task: 'sheriff_speech', speechRound: 'campaign', canWithdraw: true, speechOrder: [1, 2, 3, 4] };
  if (kind === 'pk' || kind === 'day2') {
    g.emit('vote_cast', { actor: 2, visibleTo: [2], data: { target: 1 } });
    if (kind === 'pk') { g.emit('system', { visibleTo: 'all', data: { code: 'sheriff_tie' } }); Object.assign(req, { speechRound: 'sheriff_pk', canWithdraw: false, speechOrder: [2, 3] }); }
    else {
      g.emit('speech', { actor: 3, data: { context: 'sheriff', text: 'An earlier statement.' } });
      g.day = 2; g.phase = 'night'; g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 1, isWolf: true } });
      g.phase = 'speech'; g.emit('phase', { data: { code: 'speech' } });
      g.emit('speech', { actor: 1, data: { context: 'day', text: 'A current statement.' } });
      Object.assign(req, { task: 'speech', speechRound: 'day' });
    }
  }
  return E.build(g, g.player(2), req);
}

/** 展开中英文配对的发言守卫回归用例 */
function cases() {
  return rows.flatMap(
    // 为每条规则样例生成中英文两条夹具
    ([name, kind, expected, zh, en]) => ['zh-CN', 'en-US'].map(
      // 组装单语言夹具对象
      locale => ({ name: `${name}/${locale}`, contract: contract(kind, locale), payload: { text: locale === 'en-US' ? en : zh, intent: 'report', evidenceIds: [] }, expected })));
}

/** 执行全部发言守卫离线回归 */
function evaluate(fixtures = cases()) {
  const results = fixtures.map(
    // 对比 Speech.inspect 实际结果与期望错误码
    f => {
      const actual = Speech.inspect(f.payload, f.contract)?.code || null;
      return { name: f.name, expected: f.expected, actual, pass: actual === f.expected };
    });
  return {
    version: Speech.VERSION,
    mode: 'offline-explicit-assertions',
    modelCalls: 0,
    pass: results.every(
      // 全部用例一致才通过
      r => r.pass),
    total: results.length,
    results,
  };
}
if (require.main === module) {
  const result = evaluate(); process.stdout.write(JSON.stringify(result, null, 2) + '\n'); process.exitCode = result.pass ? 0 : 1;
}
module.exports = { contract, cases, evaluate };
