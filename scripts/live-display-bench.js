#!/usr/bin/env node
'use strict';
// Synthetic display-only comparison. No data directory, key, model request or output file.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const Public = require('../src/profiles/display/public-history');
const D = require('../src/profiles/display/history-displays');
const { LiveDisplayCache, streamPatch } = require('../src/profiles/display/live-displays');
const option = (name, fallback, max) => {
  const value = process.argv.find(arg => arg.startsWith('--' + name + '='));
  const n = value ? Number(value.split('=')[1]) : fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error('Invalid --' + name);
  return n;
};
const count = option('events', 3000, 10000), frames = option('frames', 24, 120);
const source = { players: Array.from({ length: 12 }, (_, i) => ({ seat: i + 1, name: 'Player ' + (i + 1) })), rules: { revealOnDeath: false } };
const events = Array.from({ length: count }, (_, i) => ({ seq: i + 1, type: 'speech', day: 1 + Math.floor(i / 12), phase: 'speech', actor: 1 + i % 12,
  data: { context: 'day', text: ('先对照公开发言与投票，不把猜测当成查验结果，也不要引用尚未发生的事情。').repeat(4) }, visibleTo: 'all', ts: i + 1 }));
events.push({ ...events[0], seq: count + 1, visibleTo: [2], data: { context: 'wolf', text: 'PRIVATE-NOT-FOR-DISPLAY' } });
const hash = () => crypto.createHash('sha256').update(JSON.stringify(events)).digest('hex'), before = hash(), records = {};
for (const e of events) if (e.seq <= count && e.seq % 10 === 0) {
  const row = Public.projectPublicHistoryRow(e, source, true);
  records[e.seq] = { seq: e.seq, targetLocale: D.TARGET, viewerScope: D.SCOPE, sourceHash: row.presentation.sourceHash, sourceEventHash: row.presentation.sourceEventHash,
    text: 'Compare public speeches and votes. Do not mistake a guess for a confirmed check, or cite an event that has not happened.',
    revision: 1, editedByUser: true, translatorVersion: D.VERSION, updatedAt: '2026-10-03T01:00:00.000Z' };
}
const original = Public.projectPublicHistoryRow; let projects = 0;
Public.projectPublicHistoryRow = (...args) => { projects++; return original(...args); };
function baseline() {
  const visible = events.filter(e => e.visibleTo === 'all').filter(Public.isPublicHistoryEvent), counts = new Map(), out = {};
  for (const e of visible) counts.set(e.seq, (counts.get(e.seq) || 0) + 1);
  for (const e of visible) {
    if (!D.seqOk(e.seq) || counts.get(e.seq) !== 1) continue;
    const row = D.applyDisplay(Public.projectPublicHistoryRow(e, source, true), records);
    if (row.presentation.needsTranslation || row.presentation.displayRevision) out[e.seq] = row.presentation;
  }
  return out;
}
const view = publicDisplays => ({ gameId: 'synthetic', ownerProfileId: 'synthetic-owner', observation: { epoch: 'synthetic-epoch', revision: 1 }, events: [], publicDisplays });
const cache = new LiveDisplayCache(), current = () => cache.project('synthetic-owner:synthetic:1', events.filter(e => e.visibleTo === 'all'), source, records);
try {
  const expected = baseline(), initial = current(); assert.deepEqual(initial, expected);
  const measure = (fn, delta) => {
    let previous = streamPatch(null, view(initial)).next, bytes = 0; const times = []; projects = 0;
    for (let i = 0; i < frames; i++) {
      const started = performance.now(), payload = view(fn());
      const patch = delta ? streamPatch(previous, payload) : null;
      bytes += Buffer.byteLength(JSON.stringify(patch ? patch.payload : payload)); if (patch) previous = patch.next;
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b); const percentile = p => +times[Math.min(times.length - 1, Math.ceil(times.length * p) - 1)].toFixed(3);
    return { frames, projectionCalls: projects, encodedBytes: bytes, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
  };
  const old = measure(baseline, false), optimized = measure(current, true);
  const one = current(), oldText = records[10].text;
  records[10] = { ...records[10], text: 'A newly confirmed English display.', revision: 2 };
  const single = streamPatch({ epoch: 'synthetic-epoch', owner: 'synthetic-owner', records: one }, view(current()));
  assert.deepEqual(Object.keys(single.payload.publicDisplays), ['10']); assert.notEqual(single.payload.publicDisplays[10].englishText, oldText);
  assert.equal(hash(), before); assert.doesNotMatch(JSON.stringify(initial), /PRIVATE-NOT-FOR-DISPLAY/);
  console.log(JSON.stringify({ scope: 'synthetic-public-display-projection-and-encoding-only', publicEvents: count, modelCalls: 0,
    initialBytes: Buffer.byteLength(JSON.stringify(view(initial))), baseline: old, optimized,
    repeatBytesReductionPercent: +(100 * (1 - optimized.encodedBytes / old.encodedBytes)).toFixed(3),
    singleEditBytes: Buffer.byteLength(JSON.stringify(single.payload)), sourceUnchanged: true,
    limits: 'Not whole-view latency, a phone measurement, real model quality, or a V8 heap benchmark.' }, null, 2));
} finally { Public.projectPublicHistoryRow = original; }
