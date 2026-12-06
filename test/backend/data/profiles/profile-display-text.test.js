'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { ProfileStore } = require('../../../../src/profiles/catalog/store');
const Text = require('../../../../src/profiles/display/display-text');
const transfer = require('../../../../src/profiles/transfer/transfer');
const { makeDataDir, makeApiIn, cleanupAfter, terminateAfter } = require('../../../helpers/helpers-tmpdir');

async function fixture(t) {
  const dir = makeDataDir('profile-display'); const { api } = makeApiIn(dir); terminateAfter(t, api, dir);
  await api._profileMigrationReady;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    api.handle(req, res, url.pathname, url.searchParams).catch(error => { res.statusCode = 500; res.end(error.message); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const root = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body) => {
    const res = await fetch(root + route, { method, headers: { Connection: 'close', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { api, dir, call };
}

test('English display fields validate type, code-point length, Han, controls and provenance', () => {
  assert.equal(Text.englishName(' Moon 🌙 '), 'Moon 🌙');
  assert.equal(Text.englishName('🌙'.repeat(20)), '🌙'.repeat(20));
  assert.equal(Text.englishName(), '');
  const record = Text.makeEnglishBio(' English text. ', '中文原文');
  assert.equal(record.text, 'English text.'); assert.equal(record.sourceHash, Text.hashSource('中文原文'));
  assert.deepEqual(Text.normalizeEnglishBio({ ...record, token: 'DO-NOT-EXPORT' }), record);
  assert.equal(Text.makeEnglishBio('', '中文原文'), null);
  assert.throws(() => Text.makeEnglishBio('Text', '', { revision: Number.MAX_SAFE_INTEGER }), { code: 400 });
  assert.equal(Text.normalizeEnglishBio(null), null); assert.equal(Text.normalizeEnglishBio(), null);
  for (const value of [null, [], 12, '🌙'.repeat(21), '中文', 'Moon\u0000', 'Moon\u202e']) {
    assert.throws(() => Text.englishName(value), { code: 400 });
  }
  for (const value of ['', [], { ...record, text: '' }, { ...record, text: '中文' }, { ...record, text: 'x'.repeat(101) },
    { ...record, sourceBio: 1 }, { ...record, sourceBio: 'x'.repeat(101) }, { ...record, sourceHash: 'wrong' },
    { ...record, revision: 0 }, { ...record, revision: 1.5 }, { ...record, editedByUser: false }]) {
    assert.throws(() => Text.normalizeEnglishBio(value), { code: 400 });
  }
});

test('store keeps source and English copy independently, tracks stale source, and only explicit confirmation rebases it', async t => {
  const dir = cleanupAfter(t, makeDataDir('profile-copy-store')); const store = new ProfileStore({ dataDir: dir });
  let p = await store.create({ nickname: '月影', bio: '旧简介', englishName: 'Moon', englishBio: 'Old bio.' });
  const copy = p.englishBio;
  p = await store.update(p.id, { expectedRevision: 1, bio: '新简介' });
  assert.deepEqual(p.englishBio, copy); assert.equal(p.nickname, '月影');
  p = await store.update(p.id, { expectedRevision: 2, avatarId: 'wolf', englishName: 'Moon 🌙' });
  assert.deepEqual(p.englishBio, copy, 'avatar/name-only save must not rebase biography');
  p = await store.update(p.id, { expectedRevision: 3, englishBio: copy.text });
  assert.equal(p.englishBio.sourceBio, '新简介'); assert.equal(p.englishBio.revision, 2);
  assert.equal(p.englishBio.sourceHash, Text.hashSource('新简介'));
  assert.deepEqual(new ProfileStore({ dataDir: dir }).get(p.id), p);
  assert.deepEqual(store.list()[0].englishBio, p.englishBio);
  p = await store.update(p.id, { expectedRevision: 4, englishName: '', englishBio: '' });
  assert.equal(p.englishName, ''); assert.equal(p.englishBio, null); assert.equal(p.bio, '新简介');
});

test('source snapshot supplied by a two-language draft preserves staleness instead of falsely rebasing', async t => {
  const dir = cleanupAfter(t, makeDataDir('profile-copy-draft')); const store = new ProfileStore({ dataDir: dir });
  let p = await store.create({ nickname: '月影', bio: '新简介', englishBio: 'Copy of the old bio.', englishBioSource: '旧简介' });
  assert.equal(p.englishBio.sourceBio, '旧简介');
  p = await store.update(p.id, { expectedRevision: 1, bio: '又一次更新', englishBio: 'Edited old copy.', englishBioSource: '新简介' });
  assert.equal(p.englishBio.sourceBio, '新简介'); assert.notEqual(p.englishBio.sourceHash, Text.hashSource(p.bio));
  await assert.rejects(store.update(p.id, { expectedRevision: 2, englishBio: 'Text', englishBioSource: [] }), { code: 400 });
  await assert.rejects(store.create({ nickname: 'Bad', englishBioSource: 12 }), { code: 400 });
});

test('concurrent English writes share the existing profile lock and revision; loser cannot overwrite the source', async t => {
  const dir = cleanupAfter(t, makeDataDir('profile-copy-race')); const store = new ProfileStore({ dataDir: dir });
  const p = await store.create({ nickname: '月影', bio: '原文' });
  const out = await Promise.allSettled(['First', 'Second'].map(englishName => store.update(p.id, { expectedRevision: 1, englishName })));
  assert.equal(out.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(out.find(r => r.status === 'rejected').reason.code, 409);
  assert.equal(store.get(p.id).nickname, '月影'); assert.equal(store.get(p.id).revision, 2);
});

test('real HTTP edit, stale export, import and re-export preserve originals, English provenance and preferences', async t => {
  const f = await fixture(t);
  const created = await f.call('POST', '/api/profiles', { nickname: '月影', bio: '原文', englishName: 'Moon 🌙', englishBio: 'A careful listener.', preferences: { uiLocale: 'en-US' } });
  assert.equal(created.status, 200);
  const p = created.body.profile;
  assert.equal((await f.call('PATCH', `/api/profiles/${p.id}`, { expectedRevision: 1, bio: '新版原文' })).status, 200);
  const exported = await f.call('GET', `/api/profiles/${p.id}/export`);
  assert.equal(exported.status, 200);
  assert.equal(exported.body.profile.englishBio.sourceBio, '原文');
  assert.equal(exported.body.profile.bio, '新版原文');
  const imported = await f.call('POST', '/api/profiles/import', { package: exported.body });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.notEqual(imported.body.profileId, p.id);
  const reexport = await f.call('GET', `/api/profiles/${imported.body.profileId}/export`);
  assert.equal(reexport.status, 200);
  const { createdAt: importedAt, ...importedFields } = reexport.body.profile;
  const { createdAt: originalAt, ...originalFields } = exported.body.profile;
  assert.ok(importedAt && originalAt, '导入档案采用新创建时间，其余内容逐字段保留');
  assert.deepEqual(importedFields, originalFields);
  assert.equal(JSON.stringify(reexport.body).includes('apiKey'), false);
  const preview = await f.call('POST', '/api/profiles/import/preview', { package: exported.body });
  assert.equal(preview.body.preview.englishName, 'Moon 🌙');
});

test('bad English import metadata is rejected before writing profiles; old packages and profiles remain valid', async t => {
  const f = await fixture(t);
  const source = { nickname: '旧档案' }, base = transfer.buildExportPackage({ profile: source, games: [] });
  for (const field of [{ englishName: '中文' }, { englishBio: 'Not a record' }, { englishBio: { ...Text.makeEnglishBio('Bio', ''), sourceHash: 'bad' } }]) {
    const before = f.api.profiles.list().length;
    const result = await f.call('POST', '/api/profiles/import', { package: { ...base, profile: { ...source, ...field } } });
    assert.equal(result.status, 400); assert.equal(f.api.profiles.list().length, before);
  }
  base.manifest.exportVersion = 1;
  delete base.historyDisplays; // Genuine v1 package cannot carry the new v3 display field.
  delete base.privateDisplays; // Nor the v4 authorized-private display field.
  const result = await f.call('POST', '/api/profiles/import', { package: base });
  assert.equal(result.status, 200);
  const p = f.api.profiles.get(result.body.profileId);
  assert.equal(p.nickname, '旧档案'); assert.equal(p.englishName, undefined); assert.equal(p.englishBio, undefined);
});

test('English profile fields survive archive/trash/restore and are returned by real list/restore routes', async t => {
  const f = await fixture(t);
  const p = await f.api.profiles.create({ nickname: '月影', bio: '原文', englishName: 'Moon', englishBio: 'Quiet.' });
  await f.api.profiles.update(p.id, { archive: true });
  const { archiveId } = await f.api.profiles.trash(p.id);
  assert.equal(f.api.profiles.listTrash().find(r => r.archiveId === archiveId).englishName, 'Moon');
  const restored = await f.call('POST', `/api/profiles/trash/${archiveId}/restore`, {});
  assert.equal(restored.status, 200); assert.equal(restored.body.profile.englishName, 'Moon');
  assert.deepEqual(restored.body.profile.englishBio, p.englishBio);
  const list = await f.call('GET', '/api/profiles');
  assert.deepEqual(list.body.profiles.find(r => r.id === p.id).englishBio, p.englishBio);
});

test('English match freezes alias; Chinese/legacy match display never mutates players, owner or saved source', async t => {
  const f = await fixture(t);
  const p = await f.api.profiles.create({ nickname: '月影', englishName: 'Moon' });
  const players = [{ name: p.nickname, isHuman: true }, ...Array.from({ length: 4 }, (_, i) => ({ name: `AI ${i}` }))];
  const body = { profileId: p.id, mock: true, contentLocale: 'en-US', board: { wolf: 1, villager: 4 }, players };
  const created = await f.call('POST', '/api/games', body);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const entry = f.api.games.get(created.body.gameId);
  assert.equal(entry.game.players[0].name, 'Moon'); assert.equal(entry.ownerNicknameSnapshot, '月影');
  assert.equal(entry.ownerEnglishNameSnapshot, 'Moon');
  await f.api.profiles.update(p.id, { expectedRevision: 1, englishName: 'Changed' });
  assert.equal(f.api.buildView(entry, 1, 0).ownerEnglishName, 'Moon');
  const save = JSON.parse(fs.readFileSync(path.join(f.dir, 'saves', `${entry.game.id}.json`), 'utf8'));
  assert.equal(save.ownerEnglishNameSnapshot, 'Moon');
  entry.game.players[0].name = '月影'; delete entry.ownerEnglishNameSnapshot;
  const view = f.api.buildView(entry, 1, 0);
  assert.equal(view.players[0].englishName, 'Changed'); assert.equal(entry.game.players[0].name, '月影');
  assert.equal(f.api.ownerEnglishName({ ownerEnglishNameSnapshot: '' }), '');
  assert.equal(f.api.ownerEnglishName({ ownerProfileId: 'missing' }), '');
  assert.equal(f.api.ownerEnglishName({}), '');
});
