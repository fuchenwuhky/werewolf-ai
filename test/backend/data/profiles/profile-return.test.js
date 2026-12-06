'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Profiles = require('../../../../web/shared/profile-state');
const Locale = require('../../../../web/shared/locale-state');
const { createRequestGuard } = require('../../../../web/shared/request-guard');

function fixture(api = async () => ({ profiles: [{ id: 'a', revision: 2, nickname: 'Same owner', preferences: { uiLocale: 'en-US' } }] })) {
  const profile = { id: 'a', revision: 1, preferences: { uiLocale: 'zh-CN' } };
  const draft = { nickname: 'Unsubmitted name', note: 'Private unsaved note' };
  const state = { profileId: 'a', profiles: [profile], game: { ownerProfileId: 'b' }, draft };
  const guard = createRequestGuard({ profileId: 'a' });
  const applied = [];
  return { state, guard, api, onUpdated: p => applied.push(p), applied, profile, draft };
}

test('return refresh updates the selected profile in place without selecting a default or rewriting a draft/game', async () => {
  const c = fixture(); const game = c.state.game;
  assert.equal(await Profiles.refreshCurrentProfile(c), true);
  assert.equal(c.state.profiles[0], c.profile); assert.equal(c.profile.preferences.uiLocale, 'en-US');
  assert.equal(c.state.profileId, 'a'); assert.equal(c.state.game, game); assert.equal(game.ownerProfileId, 'b');
  assert.equal(c.state.draft, c.draft); assert.equal(c.draft.note, 'Private unsaved note'); assert.equal(c.applied.length, 1);
});

test('return waits for the locale write before reading persisted preferences', async () => {
  let release; let reads = 0;
  const c = fixture(async () => { reads++; return { profiles: [{ id: 'a', revision: 2, preferences: { uiLocale: 'en-US' } }] }; });
  c.beforeRead = () => new Promise(resolve => { release = resolve; });
  const operation = Profiles.refreshCurrentProfile(c); await Promise.resolve(); assert.equal(reads, 0);
  release(); assert.equal(await operation, true); assert.equal(reads, 1);
});

test('a late return response after A to B to A cannot repaint the new selection epoch', async () => {
  let release;
  const c = fixture(() => new Promise(resolve => { release = resolve; }));
  const operation = Profiles.refreshCurrentProfile(c);
  c.guard.setCurrent('b'); c.guard.setCurrent('a');
  release({ profiles: [{ id: 'a', revision: 2, preferences: { uiLocale: 'en-US' } }] });
  assert.equal(await operation, false); assert.equal(c.profile.revision, 1); assert.equal(c.applied.length, 0);
});

test('offline, removed/archived profiles and stale revisions leave the current language and draft intact', async () => {
  for (const api of [async () => { throw new Error('offline'); }, async () => ({ profiles: [] }),
    async () => ({ profiles: [{ id: 'a', revision: 2, archivedAt: 'today' }] }),
    async () => ({ profiles: [{ id: 'a', revision: 0, preferences: { uiLocale: 'en-US' } }] })]) {
    const c = fixture(api);
    assert.equal(await Profiles.refreshCurrentProfile(c), false); assert.equal(c.state.profileId, 'a');
    assert.equal(c.profile.preferences.uiLocale, 'zh-CN'); assert.equal(c.state.draft, c.draft); assert.equal(c.applied.length, 0);
  }
});

test('selection changes while waiting for a write prevent even the return GET', async () => {
  let release; let reads = 0;
  const c = fixture(async () => { reads++; return { profiles: [] }; });
  c.beforeRead = () => new Promise(resolve => { release = resolve; });
  const operation = Profiles.refreshCurrentProfile(c); c.guard.setCurrent('b'); c.state.profileId = 'b'; release();
  assert.equal(await operation, false); assert.equal(reads, 0);
});

test('locale settlement follows rapid toggles rather than exposing a completed earlier write', async () => {
  const profile = { id: 'a', revision: 1, preferences: { uiLocale: 'zh-CN', audioLocale: 'zh-CN' } };
  const jobs = [];
  const controller = Locale.createProfileLocaleController({ getProfile: () => profile, setLocale() {},
    save: () => new Promise(resolve => jobs.push(resolve)), legacyLocale: 'zh-CN' });
  controller.changed('en-US'); let settled = false;
  const waiting = controller.whenSettled().then(() => { settled = true; });
  controller.changed('zh-CN'); jobs[0]({ status: 'saved', profile: { revision: 2, preferences: { uiLocale: 'en-US' } } });
  await Promise.resolve(); await Promise.resolve(); assert.equal(settled, false);
  jobs[1]({ status: 'saved', profile: { revision: 3, preferences: { uiLocale: 'zh-CN' } } });
  await waiting; assert.equal(settled, true); assert.equal(profile.preferences.uiLocale, 'zh-CN');
});

for (const file of ['web/m/m.js', 'web/app.js']) test(file + ' actual pageshow wiring refreshes only BFCache returns and preserves flow objects', async () => {
  const source = fs.readFileSync(require('node:path').join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');
  const indent = file.includes('/m/') ? '  ' : '';
  const handler = source.match(new RegExp("window\\.addEventListener\\('pageshow', event => \\{[\\s\\S]*?\\n" + indent + "\\}\\);"))[0];
  const c = fixture(); let listener; let paints = 0;
  const context = { state: c.state, api: c.api, getRequestGuard: () => c.guard,
    getProfileLocaleController: () => ({ whenSettled: async () => {}, activate: () => { paints++; } }),
    applyProfilePrefs: () => { paints++; }, renderProfileStrip: () => { paints++; },
    window: { WWProfileState: Profiles, addEventListener: (type, fn) => { assert.equal(type, 'pageshow'); listener = fn; } } };
  vm.runInNewContext(handler, context); listener({ persisted: false }); assert.equal(paints, 0);
  listener({ persisted: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(paints, 3); assert.equal(c.profile.revision, 2); assert.equal(c.state.draft, c.draft);
});
