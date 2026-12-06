'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Session = require('../../../../web/shared/session-model'), L = require('../../../../web/shared/game-locale');
const handle = { gameId: 'A', playerToken: 'p', godToken: 'g', ownerProfileId: 'owner', mock: true };
const session = { gameId: 'A', started: true, inMemory: true, tokenValid: true, ownerProfileId: 'owner', mock: true, contentLocale: 'en-US', paused: { kind: 'network' } };
const view = { ...session, observation: { epoch: 'before' } };
const receipt = { gameId: 'A', playerToken: 'p', godToken: 'g', resumed: true, contentLocale: 'en-US' };
function fixture({ postError, after = view, initial = session } = {}) {
  const calls = []; let sent = false;
  return { calls, api: async (method, url, body) => {
    calls.push({ method, url, body });
    if (method === 'POST') { sent = true; if (postError) throw postError; return receipt; }
    if (url.endsWith('/tokens')) return { player: 'p', god: 'g' };
    if (url.includes('/session')) return sent ? after : initial;
    return sent ? after : { ...view, ...initial, observation: view.observation };
  } };
}
for (const locale of ['zh-CN', 'en-US']) test(`pause classification is evidence-based, never defaults network/unknown to permissions (${locale})`, () => {
  for (const kind of ['network', 'timeout', 'auth', 'quota', 'policy', 'storage', 'unrecognized', undefined]) {
    const notice = L.pauseNotice({ kind, nextFlushTime: '18:00' }, locale);
    assert.equal(notice.category, ['network', 'timeout'].includes(kind) ? 'network' : ['auth', 'quota', 'policy', 'storage'].includes(kind) ? kind : 'unknown');
    assert.ok(notice.hint);
    if (!['auth', 'policy'].includes(kind)) assert.notEqual(notice.title, L.t(locale, 'game.permission'));
    if (locale === 'en-US') assert.doesNotMatch(notice.title + notice.hint, /\p{Script=Han}/u);
  }
  assert.equal(L.pauseNotice({ kind: 'network', code: 'JOURNAL_CORRUPT' }, locale).category, 'storage');
});
test('explicit paused recovery is owner-checked and sends one compare-and-swap epoch without create/start', async () => {
  const f = fixture(); let confirms = 0;
  const result = await Session.preparePaused(f.api, handle, 'owner', () => assert.fail('same owner'), {
    beforeResume: async next => { confirms++; assert.equal(next.contentLocale, 'en-US'); return true; } });
  assert.equal(confirms, 1); assert.equal(result.outcome, 'continued'); assert.equal(result.handle.gameId, 'A');
  assert.deepEqual(f.calls.filter(c => c.method === 'POST'), [{ method: 'POST', url: '/api/games/A/resume', body: { token: 'p', expectedEpoch: 'before' } }]);
});
test('foreign owner or paid confirmation cancellation makes no recovery POST', async () => {
  for (const reason of ['owner', 'paid']) {
    const f = fixture();
    const result = await Session.preparePaused(f.api, handle, reason === 'owner' ? 'other' : 'owner', () => false, { beforeResume: () => false });
    assert.equal(result, null); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  }
});
test('read-only status checking never retries a resume even when still paused', async () => {
  const f = fixture(), result = await Session.preparePaused(f.api, handle, 'owner', () => true, { checkOnly: true });
  assert.equal(result.outcome, 'paused'); assert.equal(f.calls.some(c => c.method === 'POST'), false);
});
test('an already resumed or completed live session is observed, not driven again', async () => {
  for (const finished of [false, true]) {
    const f = fixture({ initial: { ...session, paused: null, finished } });
    const result = await Session.preparePaused(f.api, handle, 'owner', () => true);
    assert.equal(result.outcome, finished ? 'finished' : 'observed'); assert.equal(f.calls.some(c => c.method === 'POST'), false);
  }
});
test('lost response or stale-epoch conflict is reconciled by reads only when the runtime changed', async () => {
  for (const status of [0, 409, 503]) {
    const f = fixture({ postError: Object.assign(Error('unknown'), { status }), after: { ...view, paused: { kind: 'quota' }, observation: { epoch: 'after' } } });
    const result = await Session.preparePaused(f.api, handle, 'owner', () => true);
    assert.equal(result.outcome, 'observed'); assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  }
});
test('same-epoch or offline after an unknown reply stays unconfirmed and never silently repeats', async () => {
  const f = fixture({ postError: Object.assign(Error('lost'), { status: 0 }) });
  await assert.rejects(Session.preparePaused(f.api, handle, 'owner', () => true), { errorCode: 'SESSION_RESUME_UNCERTAIN', resumeEpoch: 'before' });
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  const offline = fixture(); let posted = false;
  const api = async (...args) => { if (posted) throw Error('offline'); if (args[0] === 'POST') { posted = true; throw Error('lost'); } return offline.api(...args); };
  await assert.rejects(Session.preparePaused(api, handle, 'owner', () => true), { errorCode: 'SESSION_RESUME_UNCERTAIN' });
});
test('known validation/auth rejection remains a rejection rather than a success', async () => {
  for (const status of [400, 403]) {
    const f = fixture({ postError: Object.assign(Error('denied'), { status }) });
    await assert.rejects(Session.preparePaused(f.api, handle, 'owner', () => true), { status });
    assert.equal(f.calls.filter(c => c.method === 'GET').length, 2);
  }
});
test('late session/view/confirmation replies cannot write for a canceled context', async () => {
  for (const stopAt of ['session', 'view', 'confirm']) {
    const f = fixture(); let current = true;
    const api = async (...args) => { const r = await f.api(...args); if (args[1].includes(stopAt)) current = false; return r; };
    await assert.rejects(Session.preparePaused(api, handle, 'owner', () => true, {
      isCurrent: () => current, beforeResume: () => { if (stopAt === 'confirm') current = false; return true; } }), { errorCode: 'SESSION_CANCELLED' });
    assert.equal(f.calls.some(c => c.method === 'POST'), false);
  }
});
test('foreign session/view, incomplete epoch, and token lookup failures cannot authorize recovery', async () => {
  for (const data of [{ ...view, gameId: 'other' }, { ...view, ownerProfileId: 'other' }, { ...view, observation: null }]) {
    const f = fixture();
    const api = async (...args) => args[1].includes('/view') ? data : f.api(...args);
    await assert.rejects(Session.preparePaused(api, handle, 'owner', () => true));
    assert.equal(f.calls.some(c => c.method === 'POST'), false);
  }
});
test('stale credentials are refreshed through management reads before using the current epoch', async () => {
  const f = fixture(); let sessions = 0;
  const api = async (...args) => args[1].includes('/session') && ++sessions === 1 ? { ...session, tokenValid: false } : f.api(...args);
  const result = await Session.preparePaused(api, { ...handle, playerToken: 'stale' }, 'owner', () => true);
  assert.equal(result.handle.playerToken, 'p'); assert.equal(f.calls.filter(c => c.method === 'POST').length, 1);
  assert.ok(f.calls.some(c => c.url.endsWith('/tokens')));
});
test('missing credential lookup cannot send undefined or empty tokens to session or recovery', async () => {
  const calls = [];
  await assert.rejects(Session.preparePaused(async (method, url) => { calls.push(url); return {}; }, { gameId: 'A' }, 'owner'), { errorCode: 'SESSION_RESUME_INVALID' });
  assert.deepEqual(calls, ['/api/games/A/tokens']);
});
