'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../../../../web/shared/draft-store');
const HistoryUI = require('../../../../web/shared/public-history-ui');

function memStore(init = {}) {
  const map = new Map(Object.entries(init));
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('actionDraftKey isolates by ownerProfileId, gameId and seat', () => {
  const at1 = { ownerProfileId: 'owner-A', gameId: 'game-1', seat: 2 };
  const at2 = { ownerProfileId: 'owner-A', gameId: 'game-1', seat: 3 };
  const at3 = { ownerProfileId: 'owner-B', gameId: 'game-1', seat: 2 };
  const key1 = D.actionDraftKey(at1);
  const key2 = D.actionDraftKey(at2);
  const key3 = D.actionDraftKey(at3);
  assert.ok(key1 && key2 && key3);
  assert.notEqual(key1, key2);
  assert.notEqual(key1, key3);
  assert.equal(D.actionDraftKey(null), null);
  assert.equal(D.actionDraftKey({ ownerProfileId: '', gameId: 'g', seat: 1 }), null);
  assert.equal(D.actionDraftKey({ ownerProfileId: 'o', gameId: '', seat: 1 }), null);
  assert.equal(D.actionDraftKey({ ownerProfileId: 'o', gameId: 'g', seat: 0 }), null);
});

test('writeActionDraft and readActionDraft store and retrieve draft safely', () => {
  const storage = memStore();
  const at = { ownerProfileId: 'owner-1', gameId: 'game-100', seat: 1 };
  const ok = D.writeActionDraft(storage, at, {
    task: 'speech',
    pendingId: 'pend-1',
    target: 4,
    text: 'My unsent speech text.',
    apiKey: 'sk-secret-leaked',
    token: 'tok-secret',
  });
  assert.equal(ok, true);

  const read = D.readActionDraft(storage, at);
  assert.ok(read);
  assert.equal(read.schemaVersion, 1);
  assert.equal(read.ownerProfileId, 'owner-1');
  assert.equal(read.gameId, 'game-100');
  assert.equal(read.seat, 1);
  assert.equal(read.task, 'speech');
  assert.equal(read.pendingId, 'pend-1');
  assert.equal(read.target, 4);
  assert.equal(read.text, 'My unsent speech text.');
  assert.equal(read.apiKey, undefined, 'Secret fields must be sanitized');
  assert.equal(read.token, undefined);
  assert.ok(read.savedAt);
});

test('multi-window timestamp conflict prevents late write from overwriting newer draft', () => {
  const storage = memStore();
  const at = { ownerProfileId: 'owner-1', gameId: 'game-100', seat: 1 };
  const tNewer = '2026-10-05T12:00:05.000Z';
  const tOlder = '2026-10-05T12:00:01.000Z';

  // Window B writes newer draft
  D.writeActionDraft(storage, at, {
    task: 'speech',
    pendingId: 'pend-1',
    text: 'Newer speech from window B',
    savedAt: tNewer,
  });

  // Window A tries to write older delayed draft
  const lateOk = D.writeActionDraft(storage, at, {
    task: 'speech',
    pendingId: 'pend-1',
    text: 'Stale speech from window A',
    savedAt: tOlder,
  });
  assert.equal(lateOk, false, 'Stale timestamp should be rejected');

  const finalDraft = D.readActionDraft(storage, at);
  assert.equal(finalDraft.text, 'Newer speech from window B');
});

test('clearActionDraft clears matching version and preserves newer/other pendingId', () => {
  const storage = memStore();
  const at = { ownerProfileId: 'owner-1', gameId: 'game-100', seat: 1 };
  D.writeActionDraft(storage, at, {
    task: 'speech',
    pendingId: 'pend-2',
    text: 'Speech 2',
  });

  // Clearing with mismatching pendingId does not remove
  const mismatch = D.clearActionDraft(storage, at, { pendingId: 'pend-1', task: 'speech' });
  assert.equal(mismatch, false);
  assert.ok(D.readActionDraft(storage, at));

  // Clearing with matching version removes it
  const match = D.clearActionDraft(storage, at, { pendingId: 'pend-2', task: 'speech' });
  assert.equal(match, true);
  assert.equal(D.readActionDraft(storage, at), null);
});

test('resolveActiveActionDraft restores same task and retires changed task to backup', () => {
  const storage = memStore();
  const session = memStore();
  const state = {
    game: { ownerProfileId: 'owner-1', gameId: 'game-100', mySeat: 1 },
    view: { me: { seat: 1 } },
  };
  const pendSpeech = { pendingId: 'pend-1', task: 'speech', viewTicket: 10 };

  // 1. Save an active draft for speech
  HistoryUI.saveActiveActionDraft(state, storage, {
    text: 'Unsent speech before refresh',
    target: 3,
    pending: pendSpeech,
  });

  // 2. Resolve on the SAME pending task -> returns 'current'
  const currentRes = HistoryUI.resolveActiveActionDraft(state, storage, pendSpeech, { sessionStorage: session });
  assert.equal(currentRes.status, 'current');
  assert.equal(currentRes.draft.text, 'Unsent speech before refresh');
  assert.equal(currentRes.draft.target, 3);

  // 3. Resolve on a DIFFERENT pending task (e.g. vote) -> retires old text to preserveRecoveredInput
  const pendVote = { pendingId: 'pend-2', task: 'vote', viewTicket: 11 };
  const retiredRes = HistoryUI.resolveActiveActionDraft(state, storage, pendVote, { sessionStorage: session });
  assert.equal(retiredRes.status, 'retired');
  assert.equal(retiredRes.draft.text, 'Unsent speech before refresh');

  // Verify it was retired to session storage recovered input
  const at = HistoryUI.recoveredInputScope(state);
  const backup = D.readRecoveredInput(session, at);
  assert.ok(backup);
  assert.equal(backup.entries.length, 1);
  assert.equal(backup.entries[0].text, 'Unsent speech before refresh');

  // And active draft was removed so it does not auto-fill vote
  assert.equal(D.readActionDraft(storage, at), null);
});

test('getActionDraftStorage safely probes storage and falls back when broken', () => {
  const brokenStorage = {
    getItem() { throw new Error('QuotaExceeded'); },
    setItem() { throw new Error('QuotaExceeded'); },
  };
  const fallback = memStore();
  const chosen = HistoryUI.getActionDraftStorage(brokenStorage, fallback);
  assert.equal(chosen, fallback);
});

test('Chinese draft in English interface is preserved and restored without erasure', () => {
  const storage = memStore();
  const state = {
    game: { ownerProfileId: 'owner-1', gameId: 'game-100', mySeat: 1 },
    view: { me: { seat: 1 } },
  };
  const pend = { pendingId: 'pend-1', task: 'speech' };
  const chineseText = '我是预言家，昨晚查了2号是好人。';
  HistoryUI.saveActiveActionDraft(state, storage, {
    text: chineseText,
    pending: pend,
  });

  const res = HistoryUI.resolveActiveActionDraft(state, storage, pend);
  assert.equal(res.status, 'current');
  assert.equal(res.draft.text, chineseText, 'Original Chinese text must be preserved intact');
});

test('Submit success clears active draft and subsequent reload does not resurrect it', () => {
  const storage = memStore();
  const state = {
    game: { ownerProfileId: 'owner-1', gameId: 'game-100', mySeat: 1 },
    view: { me: { seat: 1 } },
  };
  const pend = { pendingId: 'pend-1', task: 'speech' };
  HistoryUI.saveActiveActionDraft(state, storage, {
    text: 'Sent speech',
    pending: pend,
  });

  // Action submitted with success
  HistoryUI.clearActiveActionDraft(state, storage, { pendingId: 'pend-1', task: 'speech' });

  // Simulate page reload
  const reloaded = HistoryUI.resolveActiveActionDraft(state, storage, pend);
  assert.equal(reloaded, null, 'Submitted draft must not resurrect on reload');
});

