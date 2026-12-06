'use strict';
// Actual frontend adapters + shared recovery; layout is verified separately in a browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const Session = require('../../../../web/shared/session-model'), Sync = require('../../../../web/shared/view-sync'), L = require('../../../../web/shared/game-locale');
const I18N = require('../../../../web/i18n');
const tick = () => new Promise(r => setImmediate(r));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(file) {
  const mobile = file.includes('/m/'), events = [], nodes = new Map();
  const paused = { kind: 'network', message: 'Endpoint unavailable' };
  const session = { gameId: 'A', started: true, paused, inMemory: true, tokenValid: true, ownerProfileId: 'owner', mock: true, contentLocale: 'en-US' };
  const view = { ...session, observation: { epoch: 'before' }, events: [] };
  const node = id => {
    if (!nodes.has(id)) {
      const n = { dataset: {}, attrs: {}, writes: 0, classList: { contains: () => false, add() {}, remove() {} },
        setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(type, handler) { this[type] = handler; } };
      let html = ''; Object.defineProperty(n, 'innerHTML', { get: () => html, set(value) { html = value; n.writes++; } }); nodes.set(id, n);
    }
    return nodes.get(id);
  };
  const state = { game: { gameId: 'A', playerToken: 'p', godToken: 'g', ownerProfileId: 'owner', mySeat: 1, mock: true },
    profileId: 'owner', profileEpoch: 1, view, playerView: view };
  const sync = Sync.create({ getContext: () => ({ gameId: state.game.gameId, playerToken: state.game.playerToken, profileId: state.profileId, epoch: state.profileEpoch }) });
  const s = { state, window: { WWGameLocale: L, SessionModel: Session, WWGameDraft: { writeHandle(_storage, key) { events.push(key); } },
    WWPublicHistoryUI: { preserveRecoveredInput(_state, _storage, text) { events.push('backup:' + text); } } },
    $: node, sessionStorage: {}, localStorage: {}, getGameViewSync: () => sync,
    I18N: { t(key, vars) { let text = I18N.DICT[s.I18N.getLocale()][key]; assert.equal(typeof text, 'string', key);
      for (const [k, v] of Object.entries(vars || {})) text = text.replaceAll(`{${k}}`, String(v)); return text; },
      getLocale: () => 'en-US', displayText: String, errorMessage: e => I18N.DICT['en-US'][`errors.${e.errorCode}`] || 'Request failed' },
    escapeHtml: String, icoLabel: (_icon, label) => label, confirm: () => true, captureDraft: () => ({ text: 'Unsent speech', target: 2 }),
    stopPolling: () => events.push('stop'), startPolling: () => events.push('start'), hint: text => events.push(text), setHint: text => events.push(text), flash: text => events.push(text),
    prepareGameRebase: () => { events.push('rebase'); state.timelineRecovery = true; }, finishGameRebase: () => { events.push('finish'); state.timelineRecovery = null; state.runtimeRecoveryAwaiting = false; },
    confirmForeignOwner: async () => true, confirmForeignOwnerM: async () => true, terminateGame() {},
    api: async (method, url, body) => { events.push(method + ' ' + url); if (method === 'POST') { assert.equal(body.expectedEpoch, 'before'); return { gameId: 'A', playerToken: 'p', godToken: 'g' }; }
      return url.includes('/view') ? view : session; },
    poll: async options => { assert.equal(options.fresh, true); assert.equal(options.recovery, true); events.push('read');
      state.view = { ...view, paused: events.some(e => e.startsWith('POST')) ? null : paused }; state.playerView = state.view; return { ok: true }; },
  };
  vm.createContext(s);
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');
  for (const name of ['updatePausedBanner', 'resumePausedGame']) vm.runInContext(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}`).exec(source)[0], s);
  return { s, state, events, nodes, view, session, banner: node(mobile ? '#m-paused-banner' : '#paused-banner'), mobile };
}
test('paused mobile copy scrolls separately from the always-reachable action footer in portrait and landscape', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'm', 'm.css'), 'utf8');
  const landscape = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'shared', 'nocturne-mobile.css'), 'utf8');
  assert.match(css, /#m-paused-banner \.pb-content\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/);
  assert.match(css, /#m-paused-banner \.pb-actions\s*\{[^}]*flex-shrink:\s*0/);
  assert.doesNotMatch(css, /#m-paused-banner[^\n]*\.pb-actions[^\n]*position:\s*sticky/);
  assert.doesNotMatch(css, /var\(--ng-surface\)/);
  assert.match(landscape, /#m-game > #m-paused-banner \.pb-content[^}]*max-height:\s*110px/);
  assert.doesNotMatch(landscape, /#m-paused-banner \.pb-actions[^\n]*position:\s*sticky/);
});
for (const file of ['web/m/m.js', 'web/app.js']) {
  test(`${file}: duplicate callbacks and banner redraws send one recovery while inputs are backed up first`, async () => {
    const f = fixture(file), d = deferred(), original = f.s.api; let posts = 0;
    f.s.api = async (...args) => args[0] === 'POST' ? (posts++, d.promise) : original(...args);
    const first = f.s.resumePausedGame(); await tick();
    f.view.paused.message = 'Updated connection detail'; f.s.updatePausedBanner(f.view); await f.s.resumePausedGame();
    assert.equal(posts, 1); assert.match(f.banner.innerHTML, / disabled/); assert.match(f.banner.innerHTML, /Resuming/);
    assert.ok(f.events.indexOf('backup:Unsent speech') < f.events.findIndex(x => x.startsWith('GET')));
    d.resolve({ gameId: 'A', playerToken: 'p', godToken: 'g' }); await first;
    assert.equal(f.state.runtimeRecovering, false); assert.equal(f.state.pausedResumeOperation, null);
    assert.ok(f.events.includes(f.mobile ? 'mww_current' : 'ww_current')); assert.ok(f.events.includes('finish'));
    assert.equal(f.events.some(e => e.includes('/action')), false);
  });
  test(`${file}: denied paid continuation and rejected input backup make no model-triggering write`, async () => {
    for (const cause of ['paid', 'backup']) {
      const f = fixture(file); f.session.mock = false; f.s.confirm = () => false;
      if (cause === 'backup') f.s.window.WWPublicHistoryUI.preserveRecoveredInput = () => { f.state.recoveredInput = { storageFailed: true }; };
      await f.s.resumePausedGame(); assert.equal(f.events.some(e => e.startsWith('POST')), false);
      assert.equal(f.events.includes('rebase'), false); assert.equal(f.state.runtimeRecovering, false);
    }
  });
  test(`${file}: an empty input does not stay blocked by an earlier failed backup`, async () => {
    const f = fixture(file); f.state.recoveredInput = { storageFailed: true }; f.s.captureDraft = () => ({ text: '' });
    await f.s.resumePausedGame(); assert.equal(f.events.filter(e => e.startsWith('POST')).length, 1);
  });
  test(`${file}: unknown recovery offers a read-only check, never a hidden second POST`, async () => {
    const f = fixture(file), original = f.s.api; let posts = 0;
    f.s.api = async (...args) => { if (args[0] === 'POST') { posts++; throw Object.assign(Error('lost'), { status: 0 }); } return original(...args); };
    await f.s.resumePausedGame(); assert.equal(posts, 1); assert.match(f.banner.innerHTML, /Check recovery status/);
    await f.s.resumePausedGame(); assert.equal(posts, 1); assert.equal(f.state.pausedResumeUncertain, null);
    assert.ok(f.events.includes(L.t('en-US', 'game.stillPaused')));
  });
  test(`${file}: profile A → B → A before a late reply cannot adopt it or erase the backup`, async () => {
    const f = fixture(file), d = deferred(), original = f.s.api;
    f.s.api = async (...args) => args[0] === 'POST' ? d.promise : original(...args);
    const originalHandle = f.state.game, task = f.s.resumePausedGame(); await tick();
    f.state.profileEpoch++; f.state.profileId = 'other'; f.state.profileEpoch++; f.state.profileId = 'owner';
    d.resolve({ gameId: 'A', playerToken: 'new', godToken: 'newg' }); await task;
    assert.equal(f.state.game, originalHandle); assert.equal(f.events.includes('rebase'), false);
    assert.ok(f.events.includes('backup:Unsent speech')); assert.equal(f.state.runtimeRecovering, false);
  });
  test(`${file}: an unconfirmed first view never claims resumed or automatically submits input`, async () => {
    const f = fixture(file); f.s.poll = async () => ({ ok: false }); await f.s.resumePausedGame();
    assert.equal(f.state.runtimeRecoveryAwaiting, true); assert.equal(f.events.includes('finish'), false);
    assert.ok(f.events.includes(L.t('en-US', 'game.resumeAwaiting'))); assert.ok(!f.events.includes(L.t('en-US', 'game.resumed')));
  });
  test(`${file}: idle banners do not rebuild; changed detail/reset/locale and unknown status update accurately`, () => {
    const f = fixture(file); f.s.updatePausedBanner(f.view); const first = f.banner.writes;
    f.s.updatePausedBanner(f.view); assert.equal(f.banner.writes, first);
    f.view.paused.message = 'Changed detail'; f.s.updatePausedBanner(f.view); assert.equal(f.banner.writes, first + 1);
    assert.match(f.banner.innerHTML, /Model connection unavailable/); assert.doesNotMatch(f.banner.innerHTML, /Check your quota|permission restriction/);
    f.view.paused = { kind: 'quota', nextFlushTime: '18:00' }; f.s.updatePausedBanner(f.view);
    assert.match(f.banner.innerHTML, /Expected reset: 18:00/);
    f.s.I18N.getLocale = () => 'zh-CN'; f.s.updatePausedBanner(f.view); assert.ok(f.banner.writes > first + 2);
  });
}
