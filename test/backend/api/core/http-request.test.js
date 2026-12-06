'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Http = require('../../../../web/shared/http-request');
const I18N = require('../../../../web/i18n');
const tick = () => new Promise(resolve => setImmediate(resolve));
const ok = data => ({ ok: true, status: 200, json: async () => data });
function fixture(fetch) {
  const timers = new Map(); let serial = 0; const calls = [];
  const client = Http.create({ fetch: (url, init) => { calls.push({ url, init }); return fetch(url, init); },
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, ms }); return serial; }, clearTimeout: id => timers.delete(id) });
  return { client, timers, calls, expire() { const current = [...timers.values()]; for (const timer of current) timer.fn(); } };
}
function actualApi(file, client, locale = 'en-US') {
  I18N.setLang(locale);
  let pairing = 0;
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');
  const body = /async function api\([^\n]*\) \{[\s\S]*?\n}\r?\n/.exec(source)?.[0];
  assert.ok(body, 'actual client HTTP helper must exist');
  const scope = { window: { WWHttpRequest: client }, I18N, showPairingGate: () => { pairing++; } };
  vm.createContext(scope); vm.runInContext(body, scope);
  return { api: scope.api, pairing: () => pairing };
}

test('shared deadline policy is finite, endpoint-aware and query strings cannot change it', () => {
  for (const [method, url, ms] of [['GET', '/api/games?token=private', 15000], ['POST', '/api/games', 30000],
    ['POST', '/api/config/test', 45000], ['POST', '/api/config/probe?ignored=1', 180000],
    ['POST', '/api/profiles/import/preview', 60000], ['GET', '/api/profiles/A/export', 60000],
    ['POST', '/api/games/g/annotations/translation-preview', 30000]]) assert.equal(Http.budgetFor(method, url), ms);
  for (const timeoutMs of [0, -1, Infinity, NaN, 300001, '100']) {
    assert.throws(() => Http.create().request('GET', '/api/meta', undefined, { timeoutMs }), RangeError);
  }
});

test('a fetch ignoring cancellation is bounded once, aborted, and never retried or adopted late', async () => {
  let release; const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const request = f.client.request('POST', '/api/games', { requestId: 'original' }, { timeoutMs: 27 });
  const rejected = assert.rejects(request, error => error.name === 'TimeoutError' && error.status === 0
    && error.errorCode === 'FRONTEND_WRITE_TIMEOUT' && error.requestMayHaveApplied === true && error.params.limit === 1);
  await tick(); assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 1); f.expire(); await rejected;
  assert.equal(f.calls[0].init.signal.aborted, true); assert.equal(f.timers.size, 0);
  release(ok({ gameId: 'late-private-result' })); await tick(); assert.equal(f.calls.length, 1);
});

test('headers do not end the total deadline: a stalled response body also times out', async () => {
  let release; const f = fixture(() => ({ ok: true, status: 200, json: () => new Promise(resolve => { release = resolve; }) }));
  const request = f.client.request('GET', '/api/game-creations/original');
  const rejected = assert.rejects(request, error => error.errorCode === 'FRONTEND_READ_TIMEOUT' && error.requestMayHaveApplied === false);
  await tick(); assert.equal(f.timers.size, 1); f.expire(); await rejected;
  release({ state: 'created' }); await tick(); assert.equal(f.timers.size, 0); assert.equal(f.calls.length, 1);
});

test('caller cancellation propagates before and after sending without becoming a timeout', async () => {
  const early = new AbortController(); early.abort(); const f = fixture(() => new Promise(() => {}));
  await assert.rejects(f.client.request('POST', '/api/config', {}, { signal: early.signal }), error => error.name === 'AbortError'
    && error.errorCode === 'FRONTEND_REQUEST_CANCELLED' && error.requestMayHaveApplied === false);
  assert.equal(f.calls.length, 0); assert.equal(f.timers.size, 0);
  const controller = new AbortController(); const request = f.client.request('POST', '/api/config', {}, { signal: controller.signal });
  const rejected = assert.rejects(request, { name: 'AbortError', errorCode: 'FRONTEND_REQUEST_CANCELLED' });
  await tick(); controller.abort(); await rejected;
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].init.signal.aborted, true); assert.equal(f.timers.size, 0);
});

test('successful JSON/204 and server errors preserve their contract and release the timer', async () => {
  for (const [response, expected] of [[ok({ revision: 2 }), { revision: 2 }], [{ ok: true, status: 204 }, {}],
    [{ ok: false, status: 409, json: async () => ({ errorCode: 'CONFLICT', params: { expected: 2 } }) }, { errorCode: 'CONFLICT', params: { expected: 2 } }]]) {
    const f = fixture(() => response); const result = await f.client.request('PATCH', '/api/profiles/A', { nickname: 'Raven' });
    assert.deepEqual(result.data, expected); assert.equal(result.response, response); assert.equal(f.timers.size, 0);
    assert.equal(f.calls[0].init.headers['Content-Type'], 'application/json');
    assert.equal(f.calls[0].init.body, '{"nickname":"Raven"}'); assert.equal(f.calls[0].init.signal.aborted, false);
  }
});

test('malformed success is not an empty acknowledgement; malformed HTTP failure retains its status', async () => {
  for (const json of [async () => { throw Error('Unexpected EOF'); }, async () => null, async () => 'wrong']) {
    const f = fixture(() => ({ ok: true, status: 200, json }));
    await assert.rejects(f.client.request('PUT', '/api/config', {}), error => error.errorCode === 'FRONTEND_RESPONSE_INVALID'
      && error.status === 0 && error.requestMayHaveApplied === true);
    assert.equal(f.timers.size, 0);
  }
  const f = fixture(() => ({ ok: false, status: 401, json: async () => { throw Error('Bad gateway body'); } }));
  const result = await f.client.request('GET', '/api/config'); assert.equal(result.response.status, 401);
  assert.equal(result.data.errorCode, 'FRONTEND_RESPONSE_INVALID'); assert.equal(f.timers.size, 0);
});

test('network errors do not expose tokens/URLs or automatically resend; local serialization issues make no request', async () => {
  const f = fixture(() => { throw Error('url contained PRIVATE-TOKEN'); });
  await assert.rejects(f.client.request('POST', '/api/games?token=PRIVATE-TOKEN'), error => error.errorCode === 'FRONTEND_NETWORK_UNKNOWN'
    && !error.message.includes('PRIVATE-TOKEN') && error.requestMayHaveApplied === true);
  assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 0);
  const circular = {}; circular.self = circular;
  assert.throws(() => f.client.request('POST', '/api/games', circular), TypeError); assert.equal(f.calls.length, 1);
});

test('actual desktop/mobile helpers localize deadlines, preserve HTTP semantic envelopes and pairing gate', async () => {
  for (const file of ['web/app.js', 'web/m/m.js']) {
    const f = fixture(() => new Promise(() => {})); const actual = actualApi(file, f.client);
    const request = actual.api('POST', '/api/games', {});
    const rejected = assert.rejects(request, error => error.errorCode === 'FRONTEND_WRITE_TIMEOUT'
      && /may have completed/.test(error.message) && !/\p{Script=Han}/u.test(error.message));
    await tick(); f.expire(); await rejected;
    const failed = actualApi(file, Http.create({ fetch: async () => ({ ok: false, status: 401,
      json: async () => ({ auth: 'pairing', error: '禁止', errorCode: 'UNAUTHORIZED' }) }) }));
    await assert.rejects(failed.api('GET', '/api/config'), error => error.status === 401 && error.response.auth === 'pairing'
      && error.errorCode === 'UNAUTHORIZED' && !/\p{Script=Han}/u.test(error.message));
    assert.equal(failed.pairing(), 1);
  }
});

test('config save timeout stays unknown and a second click cannot test or resend credentials', async () => {
  const cfg = { baseUrl: 'https://fixture.invalid/v1', model: 'fixture', hasKey: true };
  const f = fixture((_url, init) => init.method === 'GET' ? ok(cfg) : new Promise(() => {}));
  const actual = actualApi('web/m/m.js', f.client);
  const session = require('../../../../web/shared/model-config-session').create({ request: actual.api });
  await session.load(); const pending = session.test({ ...cfg, maxTokens: 8000, temperature: 0.8, contextBudget: 12000 });
  await tick(); f.expire(); assert.equal(await pending, false); assert.equal(session.snapshot().status, 'saveUnknown');
  assert.equal(session.snapshot().error.errorCode, 'FRONTEND_WRITE_TIMEOUT');
  assert.equal(await session.test({ ...cfg, maxTokens: 8000, temperature: 0.8, contextBudget: 12000 }), false);
  assert.deepEqual(f.calls.map(c => c.init.method), ['GET', 'PUT']); session.close();
});

test('creation POST and lookup deadlines preserve the original UUID and cannot unlock a replacement', async () => {
  const W = require('../../../../web/shared/setup-wizard'); const wizard = W.createWizard({ profileId: 'A', locale: 'en-US' });
  wizard.set({ players: Array.from({ length: 4 }, (_, i) => ({ name: 'Player ' + i, isHuman: i === 0 })),
    boardId: 'custom', board: { roles: { wolf: 1, villager: 3 } }, rules: {}, participation: 'play', mySeat: 'random' }).goTo(4);
  const f = fixture(() => new Promise(() => {})); const actual = actualApi('web/m/m.js', f.client);
  const pending = wizard.commit({ create: frozen => actual.api('POST', '/api/games', W.toRequest(frozen)),
    queryExisting: frozen => W.queryAttempt(actual.api, frozen), locale: 'en-US' });
  await tick(); f.expire(); await tick(); assert.equal(f.calls.length, 2); f.expire();
  const result = await pending; const id = wizard.frozen.requestId;
  assert.equal(result.unknown, true); assert.match(result.queryError, /No data received within 15 seconds/); assert.equal(result.lookupCode, 'FRONTEND_READ_TIMEOUT');
  assert.equal(result.lookupParams.limit, 15); assert.equal(result.causeParams.limit, 30);
  assert.equal(wizard.submissionPhase, 'unknown'); assert.equal(wizard.acknowledgeUnknown(), false);
  const again = await wizard.commit({ create: () => { throw Error('must not create'); } });
  assert.equal(again.unknown, true); assert.equal(wizard.frozen.requestId, id); assert.equal(f.calls.length, 2);
  assert.equal(JSON.parse(f.calls[0].init.body).requestId, id); assert.match(f.calls[1].url, new RegExp(id));
});

test('recovery initialization queries a restored draft once, but never automatically repeats a failed lookup', async () => {
  for (const queryError of ['lookup_required', 'No data received within 15 seconds', null]) {
    const f = require('../../../helpers/helpers-mobile-notes').mobileNotes({ locale: 'en-US' });
    f.scope.document.createElement = tag => f.scope.el(tag);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'shared', 'setup-recovery-ui.js'), 'utf8'), f.scope);
    const container = f.scope.el('div'); let queries = 0;
    const wizard = { lastResult: { queryError, ...(queryError && queryError !== 'lookup_required'
      ? { lookupCode: 'FRONTEND_READ_TIMEOUT', lookupParams: { limit: 15 } } : {}) }, checkUnknown: async () => { queries++; } };
    const panel = f.scope.WWSetupRecoveryUI.mount(container, { wizard, I18N: f.scope.I18N, isCurrent: () => true });
    await panel.initialize(); assert.equal(queries, queryError === 'lookup_required' ? 1 : 0);
    if (queryError && queryError !== 'lookup_required') {
      const status = f.nodes.find(node => node.className === 'creation-status'); assert.match(status.textContent, /within 15 seconds/);
      f.setLocale('zh-CN'); assert.match(status.textContent, /超过 15 秒/); f.setLocale('en-US'); assert.match(status.textContent, /within 15 seconds/);
    }
    const lookup = f.nodes.find(node => node.dataset.creationAction === 'lookup'); assert.equal(lookup.disabled, false);
    await lookup.click(); assert.equal(queries, queryError === 'lookup_required' ? 2 : 1);
    panel.dispose(); await lookup.click(); assert.equal(queries, queryError === 'lookup_required' ? 2 : 1);
  }
});
