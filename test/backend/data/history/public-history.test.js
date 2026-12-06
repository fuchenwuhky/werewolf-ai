'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { projectPublicHistoryRow: project, isPublicHistoryEvent } = require('../../../../src/profiles/display/public-history');
const event = (type, data = {}, extra = {}) => ({ seq: 3, day: 1, phase: 'sheriff', type, actor: 2, data, text: '', visibleTo: 'all', ts: 1, ...extra });
const source = { players: [{ seat: 2, name: '赤绒', role: 'PRIVATE-ROLE', memory: 'PRIVATE-MEMORY' }], rules: { revealOnDeath: false } };

test('real engine speech in data.text becomes body-only history text, without changing the event or game', () => {
  const e = event('speech', { text: 'I checked Seat 5: good.', context: 'sheriff', reasoning: 'PRIVATE-REASON' });
  const before = JSON.stringify([e, source]), row = project(e, source, true);
  assert.equal(row.text, e.data.text); assert.equal(row.presentation.englishText, e.data.text);
  assert.equal(row.presentation.englishLabel, 'Seat 2 · Sheriff speech'); assert.equal(row.presentation.needsTranslation, false);
  assert.equal(row.presentation.sourceHash, crypto.createHash('sha256').update(e.data.text).digest('hex'));
  assert.equal(JSON.stringify([e, source]), before); assert.ok(!JSON.stringify(row).includes('PRIVATE-'));
  assert.deepEqual(Object.keys(project(e, source)), ['seq', 'day', 'phase', 'type', 'actor', 'text', 'ts']);
});

test('structured public events have complete English display and nonblank original rendering', () => {
  const cases = [
    ['phase', { title: '第1天·白天发言', code: 'speech' }], ['night_step', { step: 'wolf', label: '狼人行动', index: 2, total: 4 }],
    ['system', { code: 'sheriff_tie', params: { seats: [2, 4] } }], ['deaths', { deaths: [{ seat: 2, cause: 'poison' }] }],
    ['role_reveal', { seat: 2, role: 'seer' }], ['sheriff_run', { run: true }], ['withdraw', {}], ['sheriff_none', {}],
    ['sheriff_elected', { seat: 2 }], ['badge_pass', { to: 3 }], ['direction', { by: 2, startSeat: 3, direction: 'cw' }],
    ['vote_reveal', { votes: [{ seat: 2, target: 4, weight: 1 }], tally: { 4: 1 } }],
    ['vote_progress', { done: 1, total: 3 }], ['claim', { kind: 'seer', subject: 0, value: 'self' }],
    ['idiot_save', { seat: 2 }], ['duel', { target: 3 }], ['explode', { target: 0 }], ['shoot', { target: 0 }],
    ['game_over', { winner: 'good', reason: '所有狼人已出局，好人阵营获胜！' }], ['game_paused', { kind: 'quota' }], ['ai_status', {}],
  ];
  for (const [type, data] of cases) {
    const row = project(event(type, data, type === 'system' ? { text: '警长竞选平票，2、4 号 PK 后重新投票。' } : {}), source, true);
    assert.ok(row.presentation.englishText, type); assert.equal(row.presentation.needsTranslation, false, type);
    assert.equal(/\p{Script=Han}|undefined|NaN/u.test(row.presentation.englishText), false, type);
    // The Chinese engine intentionally omits transient status text; English display still supplies it.
    if (!['duel', 'game_paused', 'ai_status'].includes(type)) assert.ok(row.text, type);
  }
});

test('private/god event types stay excluded even when damaged legacy saves label them public', () => {
  for (const type of ['deal', 'teammates', 'ai_thinking', 'vote_cast', 'seer_check', 'witch_info', 'wolf_propose', 'wolf_kill', 'ai_reasoning', 'llm_error']) {
    assert.equal(isPublicHistoryEvent(event(type, { text: 'PRIVATE' })), false, type);
    assert.equal(project(event(type, {}, { text: 'PRIVATE' }), source, true), null, type);
  }
  assert.equal(project(event('speech', {}, { visibleTo: [2], text: 'PRIVATE' }), source), null);
  const legacy = project(event('old-public-type', { text: 'PRIVATE', token: 'PRIVATE' }, { text: 'Old public announcement' }), source, true);
  assert.equal(legacy.text, 'Old public announcement'); assert.ok(!JSON.stringify(legacy).includes('PRIVATE'));
});

test('public votes/deaths/reveals take only the display whitelist, not secrets or unrevealed death causes', () => {
  const row = project(event('vote_reveal', { votes: [{ seat: 2, target: 4, weight: 1, reasoning: 'PRIVATE' }], tally: { 4: 1, hidden: 'PRIVATE' }, journal: 'PRIVATE' }), source, true);
  assert.ok(row.text.includes('2号→4号')); assert.ok(row.presentation.englishText.includes('2 → 4')); assert.ok(!JSON.stringify(row).includes('PRIVATE'));
  const hidden = project(event('deaths', { deaths: [{ seat: 2, cause: 'poison', role: 'PRIVATE' }] }), source, true);
  assert.ok(!/poison|毒杀|PRIVATE/.test(JSON.stringify(hidden)));
  const publicCause = project(event('deaths', { deaths: [{ seat: 2, cause: 'poison' }] }), { ...source, rules: { revealOnDeath: true } }, true);
  assert.ok(publicCause.presentation.englishText.includes('poison'));
  assert.ok(project(event('role_reveal', { seat: 2, role: 'seer', private: 'PRIVATE' }), source, true).presentation.englishText.includes('Seer'));
});

test('claims stay unverified; Chinese free text is preserved and explicitly marked untranslated, never replaced with a fake translation', () => {
  const claim = project(event('claim', { kind: 'seer', subject: 4, value: 'wolf', verifiedBy: 'PRIVATE' }), source, true);
  assert.ok(claim.text.includes('未经证实')); assert.ok(claim.presentation.englishText.includes('(unverified)')); assert.ok(!JSON.stringify(claim).includes('PRIVATE'));
  const old = event('speech', { text: '我昨晚查验了5号，好人。', context: 'sheriff' });
  const row = project(old, source, true); assert.equal(row.text, old.data.text); assert.equal(row.presentation.englishText, '');
  assert.equal(row.presentation.needsTranslation, true); assert.equal(row.presentation.englishLabel, 'Seat 2 · Sheriff speech');
  const legacy = project(event('speech', {}, { text: '旧版完整发言' }), source, true); assert.equal(legacy.text, '旧版完整发言');
  assert.equal(legacy.presentation.needsTranslation, true);
});

test('malformed archived payloads do not throw, invent facts or spill an unrecognized data object', () => {
  for (const [type, data] of [['vote_reveal', null], ['system', { code: 'sheriff_tie', params: { seats: 'PRIVATE' } }],
    ['role_reveal', { seat: 2, role: 'PRIVATE' }], ['direction', { by: NaN, startSeat: 0, direction: 'PRIVATE' }], ['claim', { kind: 'PRIVATE', subject: 2, value: 'PRIVATE' }]]) {
    const row = project(event(type, data), { players: { broken: true } }, true); assert.ok(row);
    assert.ok(!/PRIVATE|undefined|NaN/.test(row.presentation.englishText));
  }
  assert.equal(project(event('speech', { text: 'Hello' }, { actor: undefined }), source, true).presentation.englishLabel, 'Player · Speech');
});

test('known private channels stay hidden in damaged public-labelled events; metadata never copies embedded objects', () => {
  for (const e of [event('speech', { context: 'wolf' }, { text: 'PRIVATE' }),
    event('system', { code: 'wolf_skip', params: { seat: 2 } }, { text: 'PRIVATE' }),
    event('system', {}, { text: '狼队讨论：第 1/2 轮（按座位顺序发言）' }),
    event({ token: 'PRIVATE' })]) assert.equal(project(e, source, true), null);
  const row = project(event('speech', { text: 'Public body' }, { day: { token: 'PRIVATE' }, phase: { token: 'PRIVATE' }, actor: { token: 'PRIVATE' }, ts: { token: 'PRIVATE' } }), source, true);
  assert.equal(row.day, 0); assert.equal(row.phase, ''); assert.equal(row.actor, null); assert.equal(row.ts, null);
  assert.ok(!JSON.stringify(row).includes('PRIVATE')); assert.equal(row.presentation.englishLabel, 'Player · Speech');
  const phase = project(event('phase', { code: 'night' }, { day: { token: 'PRIVATE' } }), source, true);
  assert.equal(phase.presentation.englishText, 'Night 0 · close your eyes');
});

test('partial old votes preserve confirmed directions but never infer missing weights or reconstruct missing totals', () => {
  const e = event('vote_reveal', { votes: [{ seat: 1, target: 2 }, { seat: 3, target: 0, weight: 1.5 },
    { seat: 'bad', target: 2, weight: 1, reasoning: 'PRIVATE' }] });
  const before = JSON.stringify(e), row = project(e, source, true);
  assert.match(row.presentation.englishText, /1 → 2 \(weight not recorded\)/);
  assert.match(row.presentation.englishText, /3 → abstain \(weight 1.5\)/);
  assert.match(row.presentation.englishText, /Some ballots could not be read/);
  assert.match(row.presentation.englishText, /Totals are missing or incomplete; they have not been reconstructed/);
  assert.doesNotMatch(row.presentation.englishText, /weight 1\)|Votes: \.|Totals: \.|PRIVATE|\p{Script=Han}/u);
  assert.match(row.text, /权重未记录/); assert.equal(JSON.stringify(e), before);
  const original = project({ ...e, text: '原始记录不能改动' }, source, true);
  assert.equal(original.text, '原始记录不能改动'); assert.match(original.presentation.englishText, /Incomplete archived/);
});

test('missing ballot arrays and malformed totals give honest bilingual partial-record messages', () => {
  for (const data of [null, {}, { votes: [{ seat: 1, target: 2 }], tally: [] },
    { votes: [{ seat: 1, target: 2, weight: 1 }], tally: { 2: -1 } }]) {
    const row = project(event('vote_reveal', data), source, true);
    assert.match(row.presentation.englishText, /Incomplete archived vote record/);
    assert.match(row.presentation.englishText, /Totals are missing or incomplete/);
    assert.doesNotMatch(row.presentation.englishText, /undefined|NaN|Votes: \.|Totals: \.|\p{Script=Han}/u);
  }
});
