'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Catalog = require('../../../web/shared/audio-catalog');
const Player = require('../../../web/shared/audio-player');

class MockCache {
  constructor() {
    this.store = new Map();
  }
  async match(requestOrUrl) {
    const url = typeof requestOrUrl === 'string' ? requestOrUrl : requestOrUrl.url;
    const path = new URL(url, 'http://localhost').pathname;
    return this.store.get(path);
  }
  async put(requestOrUrl, response) {
    const url = typeof requestOrUrl === 'string' ? requestOrUrl : requestOrUrl.url;
    const path = new URL(url, 'http://localhost').pathname;
    this.store.set(path, response);
  }
  async delete(requestOrUrl) {
    const url = typeof requestOrUrl === 'string' ? requestOrUrl : requestOrUrl.url;
    const path = new URL(url, 'http://localhost').pathname;
    return this.store.delete(path);
  }
  async keys() {
    return Array.from(this.store.keys()).map(path => ({ url: `http://localhost${path}` }));
  }
}

class MockCaches {
  constructor() {
    this.caches = new Map();
  }
  async open(name) {
    if (!this.caches.has(name)) this.caches.set(name, new MockCache());
    return this.caches.get(name);
  }
  async delete(name) {
    return this.caches.delete(name);
  }
  async match(requestOrUrl) {
    for (const cache of this.caches.values()) {
      const match = await cache.match(requestOrUrl);
      if (match) return match;
    }
    return undefined;
  }
  async keys() {
    return Array.from(this.caches.keys());
  }
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeAsset(cueId, locale, content = 'fake-audio-bytes') {
  const buf = Buffer.from(content);
  const assetHash = sha256Hex(buf);
  const scriptHash = 'b'.repeat(64);
  return {
    cueId,
    locale,
    format: 'mp3',
    assetHash,
    scriptHash,
    path: `/assets/audio/${locale}/${cueId}.${assetHash}.mp3`,
    bytes: buf.byteLength,
    duration: 1.5,
    voiceId: 'mock-voice',
    model: 'mock-model',
    version: Catalog.VERSION,
    generatedAt: '2026-10-06T00:00:00Z',
  };
}

test('VOICE02 PackManager checkStatus tracks empty, unsupported, unloaded, partial, and ready states', async () => {
  const caches = new MockCaches();
  const manager = Player.createPackManager({ caches, crypto });

  // 1. Invalid locale
  await assert.rejects(manager.checkStatus('fr-FR', { assets: [] }), /AUDIO_LOCALE_INVALID/);

  // 2. Empty manifest
  const emptyRes = await manager.checkStatus('zh-CN', { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [] });
  assert.equal(emptyRes.status, 'empty');
  assert.equal(emptyRes.total, 0);
  assert.equal(emptyRes.cached, 0);
  assert.equal(emptyRes.isReady, false);

  // 3. Unsupported caches environment
  const unsuppManager = Player.createPackManager({ caches: null, crypto });
  const a1 = makeAsset('night-open', 'zh-CN');
  const unsuppRes = await unsuppManager.checkStatus('zh-CN', { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1] });
  assert.equal(unsuppRes.status, 'unsupported');
  assert.equal(unsuppRes.total, 1);
  assert.equal(unsuppRes.isReady, false);

  // 4. Populated manifest with no cached assets -> unloaded
  const a2 = makeAsset('day-open', 'zh-CN');
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1, a2] };
  const unloadedRes = await manager.checkStatus('zh-CN', manifest);
  assert.equal(unloadedRes.status, 'unloaded');
  assert.equal(unloadedRes.total, 2);
  assert.equal(unloadedRes.cached, 0);
  assert.equal(unloadedRes.isReady, false);

  // 5. Cache one asset -> partial
  const cache = await caches.open('ww-audio-zh-CN');
  await cache.put(a1.path, { ok: true });
  const partialRes = await manager.checkStatus('zh-CN', manifest);
  assert.equal(partialRes.status, 'partial');
  assert.equal(partialRes.cached, 1);
  assert.equal(partialRes.total, 2);
  assert.equal(partialRes.isReady, false);

  // 6. Cache both assets -> ready
  await cache.put(a2.path, { ok: true });
  const readyRes = await manager.checkStatus('zh-CN', manifest);
  assert.equal(readyRes.status, 'ready');
  assert.equal(readyRes.cached, 2);
  assert.equal(readyRes.total, 2);
  assert.equal(readyRes.isReady, true);

  // 7. Stale asset in cache is detected
  await cache.put('/assets/audio/zh-CN/old-deleted-cue.12345.mp3', { ok: true });
  const staleRes = await manager.checkStatus('zh-CN', manifest);
  assert.equal(staleRes.staleCount, 1);
});

test('VOICE02 PackManager downloadPack downloads, checks integrity, skips cached assets, and cleans stale files', async () => {
  const caches = new MockCaches();
  const fileStore = new Map();
  const fetchMock = async (url) => {
    const data = fileStore.get(url);
    if (!data) return { ok: false, status: 404 };
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    };
  };

  const a1 = makeAsset('night-open', 'en-US', 'audio-content-1');
  const a2 = makeAsset('day-open', 'en-US', 'audio-content-2');
  fileStore.set(a1.path, Buffer.from('audio-content-1'));
  fileStore.set(a2.path, Buffer.from('audio-content-2'));

  const manager = Player.createPackManager({ caches, fetch: fetchMock, crypto, ResponseClass: class { constructor(b) { this.buffer = b; } } });
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1, a2] };

  // Put a stale asset in cache before download
  const cache = await caches.open('ww-audio-en-US');
  await cache.put('/assets/audio/en-US/stale.mp3', { ok: true });

  const progress = [];
  const res = await manager.downloadPack('en-US', manifest, {
    concurrency: 2,
    onProgress: p => progress.push({ ...p }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.completed, 2);
  assert.equal(res.total, 2);
  // Stale asset was cleaned up
  assert.equal(await cache.match('/assets/audio/en-US/stale.mp3'), undefined);
  // Both assets are in cache
  assert.ok(await cache.match(a1.path));
  assert.ok(await cache.match(a2.path));
  assert.ok(progress.length >= 2);
  assert.equal(progress[progress.length - 1].percent, 100);

  // Resume test: second run skips all already-cached assets
  const progressResume = [];
  const res2 = await manager.downloadPack('en-US', manifest, {
    concurrency: 2,
    onProgress: p => progressResume.push({ ...p }),
  });
  assert.equal(res2.ok, true);
  assert.equal(progressResume[0].skipped, true);
  assert.equal(progressResume[0].completed, 2);
});

test('VOICE02 PackManager downloadPack detects corrupt asset hash and throws AUDIO_ASSET_CHANGED', async () => {
  const caches = new MockCaches();
  const a1 = makeAsset('night-open', 'en-US', 'expected-audio');
  const fetchMock = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => Buffer.from('different-corrupt-audio'),
  });

  const manager = Player.createPackManager({ caches, fetch: fetchMock, crypto });
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1] };

  await assert.rejects(manager.downloadPack('en-US', manifest), /AUDIO_ASSET_CHANGED/);
  const cache = await caches.open('ww-audio-en-US');
  assert.equal(await cache.match(a1.path), undefined, 'Corrupt asset must not be saved into cache');
});

test('VOICE02 PackManager downloadPack respects AbortController signal', async () => {
  const caches = new MockCaches();
  const a1 = makeAsset('night-open', 'en-US', 'expected-audio');
  const controller = new AbortController();
  controller.abort();

  const manager = Player.createPackManager({ caches, fetch: async () => ({ ok: true }), crypto });
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1] };

  await assert.rejects(manager.downloadPack('en-US', manifest, { signal: controller.signal }), /AUDIO_DOWNLOAD_ABORTED/);
});

test('VOICE02 PackManager deletePack deletes cache for the locale', async () => {
  const caches = new MockCaches();
  const a1 = makeAsset('night-open', 'zh-CN');
  const cache = await caches.open('ww-audio-zh-CN');
  await cache.put(a1.path, { ok: true });

  const manager = Player.createPackManager({ caches, crypto });
  const manifest = { schemaVersion: 1, packVersion: Catalog.VERSION, assets: [a1] };

  const before = await manager.checkStatus('zh-CN', manifest);
  assert.equal(before.isReady, true);

  const delRes = await manager.deletePack('zh-CN');
  assert.equal(delRes.ok, true);

  const after = await manager.checkStatus('zh-CN', manifest);
  assert.equal(after.cached, 0);
  assert.equal(after.status, 'unloaded');
});
