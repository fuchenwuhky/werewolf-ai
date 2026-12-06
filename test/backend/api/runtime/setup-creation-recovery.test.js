'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../../../../web/shared/setup-wizard');
const D = require('../../../../web/shared/draft-store');
const M = require('../../../../web/shared/session-model');
function fixture() {
  const entries = new Map(); let fail = false;
  const storage = { getItem: k => entries.get(k), setItem: (k, v) => { if (fail) throw new Error('full'); entries.set(k, v); }, removeItem: k => entries.delete(k) };
  const wizard = W.createWizard({ storage, profileId: 'A', locale: 'en-US' });
  wizard.set({ boardId: 'custom', board: { roles: { wolf: 1, villager: 3 } }, rules: { sheriff: false },
    players: Array.from({ length: 4 }, (_, i) => ({ name: `P${i}`, isHuman: false })), participation: 'play', mySeat: 'random', nickname: 'Alice' }).goTo(4);
  return { wizard, storage, entries, block: () => { fail = true; } };
}
const lookup = (p, state = 'pending') => ({ requestId: p.requestId, ownerProfileId: p.profileId, state });
const receipt = p => ({ gameId: 'original', ownerProfileId: p.profileId, mock: p.mode === 'mock', contentLocale: p.contentLocale, godToken: 'private-god', playerToken: 'private-player' });

test('the durable token-free request exists before any POST; storage failure makes zero requests', async () => {
  const f = fixture(); let attempts = 0;
  await f.wizard.commit({ create: async p => {
    attempts++; const saved = JSON.parse(f.storage.getItem(W.draftKey('A')));
    assert.equal(saved.submission, 'submitting'); assert.equal(saved.attempt.requestId, p.requestId);
    return receipt(p);
  } });
  assert.equal(attempts, 1);
  const stored = f.storage.getItem(W.draftKey('A'));
  assert.doesNotMatch(stored, /private-god|private-player|godToken|playerToken/);
  const g = fixture(); g.block();
  const result = await g.wizard.commit({ create: () => assert.fail('storage failure must stop before POST') });
  assert.equal(result.errorCode, 'CREATE_DRAFT_STORAGE'); assert.equal(g.wizard.submissionPhase, 'editing');
});

test('pending restart retries the same ID, rules, generated names, language and mode exactly once on double click', async () => {
  const f = fixture(); let first;
  await f.wizard.commit({ create: async p => { first = W.toRequest(p); throw new Error('lost'); }, queryExisting: async p => lookup(p) });
  const restored = W.createWizard({ storage: f.storage, profileId: 'A', locale: 'zh-CN' });
  await restored.checkUnknown(async p => lookup(p));
  restored.set({ mode: 'real', players: [], contentLocale: 'zh-CN' }); restored.goTo(1); restored.reset();
  let attempts = 0; let finish;
  const deps = { create: p => { attempts++; assert.deepEqual(W.toRequest(p), first); return new Promise(r => { finish = () => r(receipt(p)); }); } };
  const request = restored.retryUnknown(deps, { explicit: true });
  await restored.retryUnknown(deps, { explicit: true });
  assert.equal(attempts, 1); assert.equal(restored.step, 4);
  finish(); assert.equal((await request).allowed, true);
  assert.equal(restored.frozen.contentLocale, 'en-US');
});

test('lookup mismatch, corrupt draft and unavailable lookup never enable POST', async () => {
  for (const mismatch of ['id', 'owner', 'receipt']) {
    const f = fixture();
    await f.wizard.commit({ create: async () => { throw new Error('lost'); }, queryExisting: async p => {
      const r = { ...lookup(p, 'created'), receipt: receipt(p) };
      if (mismatch === 'id') r.requestId = 'another';
      if (mismatch === 'owner') r.ownerProfileId = 'B';
      if (mismatch === 'receipt') r.receipt.contentLocale = 'zh-CN';
      return r;
    } });
    assert.ok(f.wizard.lastResult.queryError);
    await f.wizard.retryUnknown({ create: () => assert.fail('untrusted lookup must not authorize retry') }, { explicit: true });
  }
  const f = fixture();
  await f.wizard.commit({ create: async () => { throw new Error('lost'); }, queryExisting: async p => lookup(p) });
  const stored = JSON.parse(f.storage.getItem(W.draftKey('A'))); stored.attempt.players = 'damaged';
  f.storage.setItem(W.draftKey('A'), JSON.stringify(stored));
  const corrupt = W.createWizard({ storage: f.storage, profileId: 'A' });
  assert.equal(corrupt.lastResult.errorCode, 'CREATE_DRAFT_CORRUPT');
  await corrupt.checkUnknown(async p => lookup(p));
  await corrupt.retryUnknown({ create: () => assert.fail('corrupt draft must not retry') }, { explicit: true });
  assert.equal(corrupt.submissionPhase, 'unknown');
});

test('legacy unknown drafts remain legacy after a second reload and can only acknowledge a checked owner match', async () => {
  const f = fixture(); f.storage.setItem(W.draftKey('A'), JSON.stringify({ schemaVersion: 2, profileId: 'A', mode: 'real', step: 4, submission: 'unknown' }));
  const w = W.createWizard({ storage: f.storage, profileId: 'A' }); w.persistDraft();
  const restored = W.createWizard({ storage: f.storage, profileId: 'A' }); assert.equal(restored.legacyUnknown, true);
  await restored.checkUnknown(async () => ({ rows: [{ id: 'old', ownerProfileId: 'A' }] }));
  await restored.retryUnknown({ create: () => assert.fail('old drafts cannot invent an idempotency ID') }, { explicit: true });
  assert.equal(restored.acknowledgeUnknown({ explicit: true }), false);
  assert.equal(restored.acknowledgeRecovered({ explicit: true, gameId: 'old', ownerProfileId: 'A' }), true);
  assert.ok(f.storage.getItem(W.draftKey('A'))); assert.equal(restored.finalizeCreated(), true);
});

test('real revision conflicts require a new review, whereas retry errors keep the original checkpoint', async () => {
  const f = fixture(); f.wizard.setMode('real', { explicit: true });
  const error = Object.assign(new Error('changed'), { status: 409, response: { errorCode: 'MODEL_CONFIG_CHANGED' } });
  const rejected = await f.wizard.commit({ hasApiKey: true, expectedModelConfigRevision: 7, create: async p => {
    assert.equal(W.toRequest(p).expectedModelConfigRevision, 7); throw error;
  } });
  assert.equal(rejected.fix, 'settings'); assert.equal(f.wizard.submissionPhase, 'editing');
  await f.wizard.commit({ hasApiKey: true, expectedModelConfigRevision: 8, create: async () => { throw new Error('lost'); }, queryExisting: async p => lookup(p) });
  const id = f.wizard.frozen.requestId;
  const retried = await f.wizard.retryUnknown({ create: async () => { throw error; }, queryExisting: async p => lookup(p) }, { explicit: true });
  assert.equal(retried.unknown, true); assert.equal(f.wizard.frozen.requestId, id);
  assert.equal(f.wizard.submissionPhase, 'unknown'); assert.equal(f.wizard.submitLock.locked, true);
});

test('query uses the exact management endpoint; finalization cannot remove another window’s draft', async () => {
  const f = fixture(); let path;
  await f.wizard.commit({ create: async p => receipt(p) });
  await W.queryAttempt(async (method, url) => { assert.equal(method, 'GET'); path = url; }, f.wizard.frozen);
  assert.equal(path, `/api/game-creations/${f.wizard.frozen.requestId}?profileId=A`);
  D.writeSetupDraft(f.storage, 'A', { schemaVersion: 3, nickname: 'Another window' });
  assert.equal(f.wizard.finalizeCreated(), false); assert.match(f.storage.getItem(W.draftKey('A')), /Another window/);
});

test('unstarted disk Continue restores then persists the same handle before start, never creates', async () => {
  const calls = []; const api = async (method, url) => {
    calls.push(url);
    if (url.includes('/session')) return { started: false, inMemory: false, resumable: true, ownerProfileId: 'A', mock: true, contentLocale: 'en-US' };
    if (url.endsWith('/resume')) return { gameId: 'original', playerToken: 'restoredp', godToken: 'restoredg', started: false };
    assert.equal(url, '/api/games/original/start'); return {};
  };
  const next = await M.prepareStart(api, { gameId: 'original', godToken: 'g' }, 'A', () => false, {
    beforeStart: h => { assert.equal(h.godToken, 'restoredg'); calls.push('persist'); },
  });
  assert.deepEqual(calls, ['/api/games/original/session?token=g', '/api/games/original/resume', 'persist', '/api/games/original/start']);
  assert.equal(next.gameId, 'original'); assert.equal(next.contentLocale, 'en-US');
  assert.equal(M.findOwned([{ id: 'original', started: false, resumable: true, ownerProfileId: 'A' }], 'A').id, 'original');
});

test('stale asynchronous session reads and failed handle persistence stop before paid start', async () => {
  let current = true;
  const next = await M.prepareStart(async () => { current = false; return { started: false, inMemory: true, ownerProfileId: 'A' }; },
    { gameId: 'original', godToken: 'g' }, 'A', () => false, { isCurrent: () => current });
  assert.equal(next, null);
  let posts = 0;
  await assert.rejects(M.prepareStart(async method => { if (method === 'POST') posts++; return { started: false, inMemory: true, ownerProfileId: 'A' }; },
    { gameId: 'original', godToken: 'g' }, 'A', () => false, { beforeStart: () => { throw new Error('full'); } }), /full/);
  assert.equal(posts, 0);
});
