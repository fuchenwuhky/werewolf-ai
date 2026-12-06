'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeDataDir, cleanupAfter } = require('../../helpers/helpers-tmpdir');
const { ProfileStore } = require('../../../src/profiles/catalog/store');
const Catalog = require('../../../web/shared/audio-catalog');
const Pack = require('../../../scripts/audio-pack');
const Locale = require('../../../web/shared/locale-state');
// Synthetic silence is a codec fixture, never production voice or an audition result.
function wav(seconds = .1) {
  const dataLength = Math.round(seconds * 48000), b = Buffer.alloc(44 + dataLength);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(24000, 24); b.writeUInt32LE(48000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(dataLength, 40); return b;
}
function fixture(t) {
  const root = makeDataDir('audio-pack'); cleanupAfter(t, root);
  fs.mkdirSync(path.join(root, 'web/assets/audio'), { recursive: true });
  fs.mkdirSync(path.join(root, 'design/audio/scripts'), { recursive: true });
  for (const locale of ['zh-CN', 'en-US']) fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'design', 'audio', 'scripts', locale + '.json'), path.join(root, 'design/audio/scripts', locale + '.json'));
  fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'web', 'assets', 'audio', 'manifest.json'), path.join(root, 'web/assets/audio/manifest.json'));
  const dir = path.join(root, 'incoming'); fs.mkdirSync(dir);
  fs.copyFileSync(path.join(root, 'design/audio/scripts/en-US.json'), path.join(dir, 'scripts.json'));
  for (const cueId of Object.keys(Catalog.CUES)) fs.writeFileSync(path.join(dir, cueId + '.wav'), wav());
  return { root, dir, locale: 'en-US', voiceId: 'fixture-only', model: 'no-provider-called', generatedAt: '2026-10-03T01:00:00Z' };
}
test('audio script check distinguishes preparation from a complete release and rejects changed transcript/hash', () => {
  assert.deepEqual(Pack.check().clips, 0); assert.equal(Pack.check().ready, false); assert.throws(() => Pack.check(undefined, true), /INCOMPLETE/);
  const script = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'design', 'audio', 'scripts', 'en-US.json')));
  const bad = structuredClone(script); bad.cues[0].transcript = 'secret'; assert.throws(() => Pack.validateScripts('en-US', bad));
  script.cues.pop(); assert.throws(() => Pack.validateScripts('en-US', script), /INCOMPLETE/);
});
test('WAV/MP3 duration is derived from bytes and truncated/wrong-channel/wrong-rate material is rejected', () => {
  assert.equal(Pack.duration(wav(1), 'wav'), 1);
  for (const offset of [20,22,24,28,32,34]) { const bad = wav(); bad[offset] ^= 1; assert.throws(() => Pack.duration(bad, 'wav')); }
  assert.throws(() => Pack.duration(wav().subarray(0, 30), 'wav'));
  const mp3 = Buffer.alloc(417); mp3.writeUInt32BE(0xfffb9064); assert.equal(Pack.duration(mp3, 'mp3'), 1152 / 44100);
  assert.throws(() => Pack.duration(mp3.subarray(0, 400), 'mp3'));
  assert.throws(() => Pack.duration(Buffer.alloc(100), 'mp3'));
});
test('local import validates a whole language, names assets by SHA, supports both languages and detects corruption', t => {
  const f = fixture(t); const original = fs.readFileSync(path.join(f.root, 'web/assets/audio/manifest.json'), 'utf8');
  fs.unlinkSync(path.join(f.dir, 'sound-check.wav')); assert.throws(() => Pack.importPack(f), /MISSING/);
  assert.equal(fs.readFileSync(path.join(f.root, 'web/assets/audio/manifest.json'), 'utf8'), original);
  fs.writeFileSync(path.join(f.dir, 'sound-check.wav'), wav());
  assert.deepEqual(Pack.importPack(f), { locale: 'en-US', imported: 48, ready: false }); assert.equal(Pack.check(f.root).clips, 48);
  assert.throws(() => Pack.check(f.root, true), /INCOMPLETE/);
  fs.copyFileSync(path.join(f.root, 'design/audio/scripts/zh-CN.json'), path.join(f.dir, 'scripts.json'));
  Pack.importPack({ ...f, locale: 'zh-CN' }); assert.equal(Pack.check(f.root, true).clips, 96);
  const manifest = JSON.parse(fs.readFileSync(path.join(f.root, 'web/assets/audio/manifest.json'))), a = manifest.assets[0];
  assert.equal(a.scriptHash.length, 64); assert.equal(a.duration, .1);
  fs.appendFileSync(path.join(f.root, 'web', a.path.slice(1)), 'bad'); assert.throws(() => Pack.check(f.root), /CHANGED/);
});
test('incoming corrupt or oversized pack and relative paths do not alter the previous manifest', t => {
  const f = fixture(t), file = path.join(f.dir, 'night-open.wav');
  assert.throws(() => Pack.importPack({ ...f, dir: 'relative' }), /ARGUMENTS/);
  assert.throws(() => Pack.importPack({ ...f, locale: 'zh-CN' }), /SCRIPTS_INVALID/);
  fs.writeFileSync(file, Buffer.alloc(1048577)); assert.throws(() => Pack.importPack(f), /SIZE/);
  assert.equal(Pack.check(f.root).clips, 0);
  for (const cueId of Object.keys(Catalog.CUES)) fs.writeFileSync(path.join(f.dir, cueId + '.wav'), wav(5));
  assert.throws(() => Pack.importPack(f), /TOO_LARGE/);
});
test('sound preferences persist per profile through create, patch, reload and conflict without resetting other settings', async t => {
  const data = makeDataDir('audio-prefs'); cleanupAfter(t, data);
  const store = new ProfileStore({ dataDir: data }), a = await store.create({ nickname: 'A', preferences: { uiLocale: 'en-US', audioEnabled: true, audioSpeechVolume: .2 } }), b = await store.create({ nickname: 'B' });
  assert.equal(a.preferences.audioEnabled, true); assert.equal(b.preferences.audioEnabled, false);
  const out = await store.update(a.id, { expectedRevision: a.revision, preferences: { fontScale: 1.2, audioEffectsVolume: .4 } });
  assert.equal(out.preferences.audioEnabled, true); assert.equal(out.preferences.audioSpeechVolume, .2); assert.equal(out.preferences.uiLocale, 'en-US');
  await assert.rejects(() => store.update(a.id, { expectedRevision: a.revision, preferences: { audioEnabled: false } }), e => e.code === 409);
  const reloaded = new ProfileStore({ dataDir: data }).get(a.id); assert.equal(reloaded.preferences.audioEffectsVolume, .4);
  assert.equal(reloaded.preferences.fontScale, 1.2); assert.equal(Locale.normalizePrefs({ ...reloaded.preferences, apiKey: 'do-not-store' }).apiKey, undefined);
});
