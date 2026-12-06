'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../../../web/shared/setup-wizard');
const memory = () => {
  const items = new Map();
  return { getItem: k => items.get(k), setItem: (k, v) => items.set(k, v), removeItem: k => items.delete(k) };
};
const make = (storage, profileId = 'A') => {
  const w = W.createWizard({ storage, profileId, board: { boardId: 'custom', roles: { wolf: 1, villager: 3 } } });
  if (!w.restored) w.set({ rules: {}, players: Array.from({ length: 4 }, (_, n) => ({ name: `Player ${n}`, isHuman: n === 0 })) });
  return w;
};
const receipt = p => ({ gameId: 'g', godToken: 'fixture-god', ownerProfileId: p.profileId, mock: p.mode === 'mock', contentLocale: p.contentLocale });
const lookup = (p, state = 'absent') => ({ requestId: p.requestId, ownerProfileId: p.profileId, state, ...(state === 'created' ? { receipt: receipt(p) } : {}) });

test('stored board and rule fields are restored with known roles, typed defaults and safe night order', () => {
  const meta = { boards: { adv12: { roles: { wolf: 1, villager: 3 } } }, roles: { wolf: {}, villager: {} },
    defaultRules: { sheriff: true, sheriffVoteWeight: 1.5, witch: { selfSave: false }, nightOrder: ['wolf', 'seer'] },
    ruleMeta: [{ key: 'sheriffVoteWeight', type: 'enum', options: [{ value: '1' }, { value: '1.5' }, { value: '2' }] }] };
  const valid = W.restoreBoardRules({ boardId: 'custom', board: { roles: { wolf: 1, villager: 5 } },
    rules: { sheriff: false, sheriffVoteWeight: 2, witch: { selfSave: true }, nightOrder: ['seer', 'wolf'] } }, meta);
  assert.equal(valid.repaired, false); assert.equal(valid.boardCounts.villager, 5);
  assert.equal(valid.rules.sheriffVoteWeight, 2); assert.equal(valid.rules.witch.selfSave, true);
  const corrupt = W.restoreBoardRules({ boardId: 'obsolete', board: { roles: { dragon: 9000 } },
    rules: { sheriff: 'false', sheriffVoteWeight: 9, witch: null, nightOrder: 'broken' } }, meta);
  assert.equal(corrupt.repaired, true); assert.equal(corrupt.boardId, 'adv12');
  assert.deepEqual(corrupt.boardCounts, meta.boards.adv12.roles); assert.deepEqual(corrupt.rules, meta.defaultRules);
  const partial = W.restoreBoardRules({ rules: { nightOrder: ['seer'] } }, meta);
  assert.deepEqual(partial.rules.nightOrder, ['seer', 'wolf']);
});

test('four steps share one state machine; schema and step survive a new window', () => {
  const storage = memory();
  const first = make(storage);
  assert.deepEqual(W.STEPS.map(s => s.id), ['mode', 'board', 'participation', 'confirm']);
  first.set({ nickname: 'Alice', rules: { sheriff: false } }).goTo(3);
  const raw = JSON.parse(storage.getItem(W.draftKey('A')));
  assert.equal(raw.schemaVersion, 3);
  assert.equal(raw.profileId, 'A');
  const again = make(storage);
  assert.equal(again.stepId, 'participation');
  assert.equal(again.data.nickname, 'Alice');
  assert.deepEqual(again.data.rules, { sheriff: false });
  assert.equal(make(storage, 'B').data.nickname, undefined);
  assert.equal(make(storage, 'B').stepId, 'mode');
});

test('legacy three-step drafts migrate their position; future or wrong-owner envelopes do not load', () => {
  const storage = memory();
  storage.setItem(W.draftKey('A'), JSON.stringify({ step: 2, mode: 'real', nickname: 'Legacy' }));
  assert.equal(make(storage).stepId, 'participation');
  storage.setItem(W.draftKey('A'), JSON.stringify({ schemaVersion: 999, profileId: 'A', nickname: 'Future' }));
  assert.equal(make(storage).data.nickname, undefined);
  storage.setItem(W.draftKey('A'), JSON.stringify({ schemaVersion: 2, profileId: 'B', nickname: 'Other' }));
  assert.equal(make(storage).data.nickname, undefined);
});

test('frozen rules and roles are deeply immutable and any edit invalidates the old snapshot', async () => {
  const w = make(memory());
  w.set({ rules: { witch: { selfSave: false } }, nickname: 'Before' }).goTo(4);
  const frozen = w.freeze();
  assert.throws(() => { frozen.board.roles.wolf = 9; }, TypeError);
  assert.throws(() => { frozen.rules.witch.selfSave = true; }, TypeError);
  const copy = w.data; copy.nickname = 'External';
  assert.equal(w.data.nickname, 'Before');
  w.set({ nickname: 'After' });
  assert.equal(w.frozen, null);
  let seen;
  await w.commit({ create: async payload => { seen = payload; return receipt(payload); } });
  assert.equal(seen.nickname, 'After');
});

test('lost response remains locked across refresh; failed lookup cannot enable retry', async () => {
  const storage = memory(); const w = make(storage); w.goTo(4);
  let calls = 0;
  const create = async () => { calls++; throw new Error('connection lost'); };
  await w.commit({ create, queryExisting: async () => { throw new Error('offline'); } });
  assert.equal(w.acknowledgeUnknown({ explicit: true }), false);
  const again = make(storage);
  assert.equal(again.submissionPhase, 'unknown');
  await again.commit({ create });
  assert.equal(calls, 1);
  again.reset();
  assert.equal(again.submissionPhase, 'unknown', 'reset must not bypass the unknown-result guard');
  await again.checkUnknown(async snapshot => { assert.equal(snapshot.profileId, 'A'); return lookup(snapshot); });
  assert.equal(again.acknowledgeUnknown({ explicit: true }), false);
  const original = w.frozen;
  again.set({ nickname: 'Must not change' });
  const retried = await again.retryUnknown({ create: async p => { calls++; assert.deepEqual(W.toRequest(p), W.toRequest(original)); return receipt(p); } }, { explicit: true });
  assert.equal(retried.allowed, true); assert.equal(calls, 2);
  assert.equal(again.submissionPhase, 'created');
});

test('a refresh while POST is pending restores unknown; edits do not mutate the in-flight snapshot', async () => {
  const storage = memory(); const w = make(storage); w.set({ nickname: 'Original' }).goTo(4);
  let finish;
  const request = w.commit({ create: () => new Promise(resolve => { finish = resolve; }) });
  assert.equal(make(storage).submissionPhase, 'unknown');
  w.set({ nickname: 'Changed' });
  assert.equal(w.data.nickname, 'Original');
  finish(receipt(w.frozen)); await request;
  assert.equal(JSON.parse(storage.getItem(W.draftKey('A'))).submission, 'created');
  assert.equal(make(storage).submissionPhase, 'unknown');
  w.finalizeCreated();
  assert.equal(storage.getItem(W.draftKey('A')), undefined);
});

test('definitive 400 is editable, but malformed success is unknown and retains the draft', async () => {
  const storage = memory(); const w = make(storage); w.goTo(4);
  const rejected = await w.commit({ locale: 'en-US', create: async () => { throw Object.assign(new Error('bad input'), { status: 400 }); } });
  assert.equal(rejected.unknown, false);
  assert.equal(w.submitLock.locked, false);
  const malformed = await w.commit({ create: async () => ({}), queryExisting: async () => ({ rows: [] }) });
  assert.equal(malformed.unknown, true);
  assert.ok(storage.getItem(W.draftKey('A')));
});

test('step coercion cannot index a fractional step; English summaries never fall back to Chinese', () => {
  const w = make(memory()); w.set({ nickname: '我' });
  w.goTo(2.8); assert.equal(w.step, 2);
  w.goTo(Infinity); assert.equal(w.step, 4);
  const rows = W.summarize({ ...w.snapshot(), ownerNickname: '默认玩家', board: { boardName: '自定义' } }, { locale: 'en-US' });
  assert.equal(rows.length, 7);
  assert.equal(rows.find((row) => row.key === 'language').text, 'Chinese · fixed for this match');
  assert.doesNotMatch(JSON.stringify(rows), /\p{Script=Han}/u);
});

test('unavailable local storage is reported instead of pretending a draft was saved', () => {
  const w = make({ getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => {} });
  w.set({ nickname: 'Alice' });
  assert.equal(w.draftPersisted, false);
});

test('a checked, explicitly identified recovered game retains its checkpoint until the handle is saved', async () => {
  const storage = memory(); const w = make(storage); w.goTo(4);
  await w.commit({ create: async () => { throw new Error('lost'); }, queryExisting: async p => lookup(p, 'created') });
  assert.equal(w.acknowledgeRecovered({ gameId: 'g', ownerProfileId: 'A' }), false);
  assert.equal(w.acknowledgeRecovered({ explicit: true, gameId: 'foreign', ownerProfileId: 'A' }), false);
  assert.equal(w.acknowledgeRecovered({ explicit: true, gameId: 'g', ownerProfileId: 'B' }), false);
  assert.equal(w.acknowledgeRecovered({ explicit: true, gameId: 'g', ownerProfileId: 'A' }), true);
  assert.equal(w.submissionPhase, 'created');
  assert.ok(storage.getItem(W.draftKey('A'))); w.finalizeCreated();
  assert.equal(storage.getItem(W.draftKey('A')), undefined);
});
