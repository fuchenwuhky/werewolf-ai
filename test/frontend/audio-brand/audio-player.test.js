'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Catalog = require('../../../web/shared/audio-catalog');
const Player = require('../../../web/shared/audio-player');
const Locale = require('../../../web/shared/locale-state');
const I18N = require('../../../web/i18n');
const { hash } = require('../../../scripts/audio-pack');
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
function asset(cueId = 'night-open', locale = 'en-US') {
  const assetHash = 'a'.repeat(64);
  return { cueId, locale, format: 'wav', assetHash, scriptHash: hash(I18N.lookup(Catalog.CUES[cueId].key, locale)),
    path: `/assets/audio/${locale}/${cueId}.${assetHash}.wav`, bytes: 44, duration: 1,
    voiceId: 'Test fixture only', model: 'fixture-no-model', version: Catalog.VERSION, generatedAt: '2026-10-03T00:00:00Z' };
}
function manifest(...assets) { return { schemaVersion: 1, packVersion: Catalog.VERSION, assets }; }
function fixture({ load, unlock } = {}) {
  const calls = { load: [], play: [], stop: 0, pause: 0, resume: 0, volume: [] }, timers = new Map();
  let clock = 100000, timerId = 0;
  const transport = { unlock: unlock || (async () => {}), async load(a, signal, text) { calls.load.push({ a, signal, text }); return load ? load(a, signal, text) : { duration: 1 }; },
    play(buffer, volume, ended, paused) { calls.play.push({ buffer, volume, ended, paused }); return { stop() { calls.stop++; }, pause() { calls.pause++; }, resume() { calls.resume++; }, volume(v) { calls.volume.push(v); } }; }, suspend() {} };
  const player = Player.create({ transport, text: I18N.lookup, now: () => clock, setTimer(fn) { const id = ++timerId; timers.set(id, fn); return id; }, clearTimer(id) { timers.delete(id); } });
  const scope = { profileId: 'A', gameId: 'G', viewer: 'player:1', locale: 'en-US' };
  player.setScope(scope);
  return { player, calls, timers, scope, clock(v) { clock = v; }, event(seq, type = 'phase', data = { code: 'night' }, visibleTo = 'all', ts = 100000) { return { seq, type, data, visibleTo, ts, text: '不允许拿这里配音', reasoning: 'private' }; } };
}

test('audio preferences are default-off, bounded, strict and whitelisted', () => {
  assert.equal(Locale.normalizePrefs({}).audioEnabled, false);
  assert.deepEqual(Player.preferences(null), Locale.AUDIO_DEFAULTS);
  assert.deepEqual(Player.preferences({ audioEnabled: 'true', audioNarrationVolume: 2, audioSpeechVolume: -.1, audioEffectsVolume: NaN, audioMusicVolume: '1', apiKey: 'not-copied' }),
    { ...Locale.AUDIO_DEFAULTS, audioNarrationVolume: 1, audioSpeechVolume: 0 });
  assert.equal(Locale.normalizePrefs({ audioMusicVolume: .7, uiLocale: 'en', unknown: 'no' }).audioMusicVolume, .7);
});
test('all 48 fixed subtitles have real bilingual text; secrets/speeches/reasons are never accepted', () => {
  assert.equal(Object.keys(Catalog.CUES).length, 48);
  for (const cue of Object.values(Catalog.CUES)) {
    assert.ok(I18N.lookup(cue.key, 'zh-CN'));
    assert.equal(/\p{Script=Han}/u.test(I18N.lookup(cue.key, 'en-US')), false);
  }
  const f = fixture();
  for (const type of ['deal', 'teammates', 'speech', 'claim', 'thinking', 'check', 'role_reveal', 'memory_progress']) assert.equal(Catalog.cueFor(f.event(1, type)), null);
  for (const visibility of [undefined, 'god', [1], [1,2]]) assert.equal(Catalog.cueFor({ ...f.event(1), visibleTo: visibility }), null);
  assert.equal(Catalog.cueFor(f.event(1, 'system', { code: 'wolf_discussion' })), null);
  assert.equal(Catalog.cueFor(f.event(1, 'system', { code: 'all_abstain' })).id, 'exile-none');
  assert.equal(Catalog.cueFor(f.event(1, 'phase', { code: 'invented' })), null);
  assert.equal(Catalog.cueFor(f.event(1, 'night_step', { step: 'seer' })).id, 'night-seer');
});
test('manifest rejects remote/traversal URLs, duplicates, unknown cues, malformed metadata and oversized assets', () => {
  assert.equal(Player.validateManifest(manifest()).size, 0);
  for (const patch of [{ path: 'https://foreign.invalid/voice.wav' }, { path: '/assets/audio/en-US/../../secret' }, { locale: 'fr' }, { format: 'ogg' }, { cueId: 'private' }, { scriptHash: 'bad' }, { duration: 21 }, { bytes: 1048577 }, { generatedAt: 'bad' }, { version: 'old' }, { model: '' }]) assert.throws(() => Player.validateManifest(manifest({ ...asset(), ...patch })));
  assert.throws(() => Player.validateManifest(manifest(asset(), asset())));
  assert.throws(() => Player.validateManifest(manifest(null)));
});
test('first/restored view primes the cursor; repeated seq within and across frames plays once', async () => {
  const f = fixture(); f.player.setManifest(manifest(asset())); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock();
  f.player.ingest([f.event(1)]); assert.equal(f.calls.load.length, 0);
  f.player.ingest([f.event(2), f.event(2)]); await flush(); assert.equal(f.calls.play.length, 1);
  f.player.ingest([f.event(1), f.event(2)]); assert.equal(f.calls.load.length, 1);
  assert.equal(f.calls.load[0].text, I18N.lookup('audio.cue.night-open', 'en-US'));
});
test('English missing audio never falls back to Chinese; default-off does not fetch; explicit unlock needed', async () => {
  const f = fixture(); f.player.setManifest(manifest(asset('night-open', 'zh-CN')));
  f.player.enqueue('night-open'); assert.equal(f.calls.load.length, 0);
  f.player.setPreferences({ audioEnabled: true }); f.player.enqueue('night-open');
  assert.equal(f.player.snapshot().reason, 'missing'); assert.equal(f.calls.load.length, 0);
  assert.equal(/\p{Script=Han}/u.test(f.player.snapshot().subtitle), false);
  f.player.setManifest(manifest(asset())); f.player.enqueue('night-open'); assert.equal(f.player.snapshot().state, 'locked');
  await f.player.unlock(); f.player.replay(); await flush(); assert.equal(f.calls.play.length, 1);
});
test('changing profile/game/viewer/locale cancels pending decode and clears old subtitles', async () => {
  for (const patch of [{ profileId: 'B' }, { gameId: 'H' }, { viewer: 'god:1' }, { locale: 'zh-CN' }, null]) {
    let resolve; const f = fixture({ load: () => new Promise(done => { resolve = done; }) });
    f.player.setManifest(manifest(asset())); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock(); f.player.enqueue('night-open');
    f.player.setScope(patch ? { ...f.scope, ...patch } : null);
    assert.equal(f.calls.load[0].signal.aborted, true); assert.equal(f.player.snapshot().subtitle, '');
    resolve({ duration: 1 }); await flush(); assert.equal(f.calls.play.length, 0); assert.equal(f.timers.size, 0);
  }
});
test('new phase discards old queued cues and muted/private/old events never request audio', async () => {
  const f = fixture(); f.player.setManifest(manifest(asset(), asset('vote-open'))); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock();
  f.player.ingest([f.event(1)]); f.player.ingest([f.event(2)]); await flush();
  f.player.ingest([f.event(3, 'night_step', { step: 'seer' }), f.event(4, 'phase', { code: 'vote' })]); await flush();
  assert.equal(f.calls.stop, 1); assert.equal(f.player.snapshot().cueId, 'vote-open'); assert.equal(f.player.snapshot().queued, 0);
  f.player.setPreferences({ audioEnabled: false }); assert.equal(f.calls.stop, 2);
  f.player.ingest([f.event(5, 'phase', { code: 'night' }, [1]), f.event(6, 'phase', { code: 'night' }, 'all', 50000)]);
  assert.equal(f.calls.load.length, 2);
});
test('pause during decode prevents a playback burst and retains the bounded read deadline', async () => {
  let resolve; const f = fixture({ load: () => new Promise(done => { resolve = done; }) });
  f.player.setManifest(manifest(asset())); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock(); f.player.enqueue('night-open');
  f.player.pause(); assert.equal(f.timers.size, 1);
  resolve({ duration: 1 }); await flush(); assert.equal(f.calls.play[0].paused, true); assert.equal(f.timers.size, 0);
  f.player.resume(); assert.equal(f.calls.resume, 1); assert.equal(f.timers.size, 1);
  f.player.pause(); assert.equal(f.calls.pause, 1); assert.equal(f.timers.size, 0);
  f.player.skip(); assert.equal(f.calls.stop, 1);
});
test('hung reads, blocked autoplay and bad assets fail without blocking gameplay or continuing late', async () => {
  let resolve; const f = fixture({ load: () => new Promise(done => { resolve = done; }) });
  f.player.setManifest(manifest(asset())); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock(); f.player.enqueue('night-open'); f.player.pause();
  [...f.timers.values()][0](); assert.equal(f.player.snapshot().state, 'failed'); resolve({ duration: 1 }); await flush(); assert.equal(f.calls.play.length, 0);
  const blocked = fixture({ unlock: async () => { throw Error('NotAllowed'); } }); assert.equal(await blocked.player.unlock(), false); assert.equal(blocked.player.snapshot().reason, 'blocked');
  const bad = fixture({ load: async () => { throw Error('Corrupt'); } }); bad.player.setManifest(manifest(asset())); bad.player.setPreferences({ audioEnabled: true }); await bad.player.unlock(); bad.player.enqueue('night-open'); await flush(); assert.equal(bad.player.snapshot().state, 'failed');
});
test('queue is bounded, stale cues skipped, live volume/pause/replay/background are scoped', async () => {
  const f = fixture(); f.player.setManifest(manifest(asset())); f.player.setPreferences({ audioEnabled: true }); await f.player.unlock(); f.player.enqueue('night-open'); await flush();
  f.player.setPreferences({ audioEnabled: true, audioNarrationVolume: .25 }); assert.deepEqual(f.calls.volume, [.25]);
  f.player.pause(); for (let i = 0; i < 30; i++) f.player.enqueue('night-open'); assert.equal(f.player.snapshot().queued, 16);
  f.clock(120000); f.player.skip(); f.player.resume(); await flush(); assert.equal(f.calls.play.length, 1); assert.equal(f.player.snapshot().reason, 'stale');
  f.player.replay(); await flush(); assert.equal(f.calls.play.length, 2); f.player.background(); assert.equal(f.player.snapshot().subtitle, '');
});
