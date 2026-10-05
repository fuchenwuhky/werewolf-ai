'use strict';
// API-authorized display rows only. Public/private instances and viewer namespaces stay separate.
const Public = require('./public-history');
const Displays = require('./history-displays');
const CACHE_BYTES = 16 * 1024 * 1024, CACHE_ENTRIES = 8;
const recordKeys = ['seq', 'sourceHash', 'sourceEventHash', 'targetLocale', 'viewerScope', 'text', 'revision', 'editedByUser', 'translatorVersion', 'updatedAt'];
const sameRecord = (a, b) => a === b || !!a && !!b && recordKeys.every(key => a[key] === b[key]);
const presentationKeys = ['viewerScope', 'englishText', 'englishLabel', 'kind', 'needsTranslation', 'sourceHash', 'sourceEventHash', 'displayStatus', 'displayRevision'];
const samePresentation = (a, b) => a === b || !!a && !!b && presentationKeys.every(key => a[key] === b[key]);

class LiveDisplayCache {
  constructor(projection = Public) { this.entries = new Map(); this.bytes = 0; this.projection = projection; }
  forget(key) {
    const old = this.entries.get(key);
    if (old) { this.bytes -= old.bytes; this.entries.delete(key); }
  }
  project(key, events, source, records, scope = Displays.SCOPE) {
    const before = this.entries.get(key);
    const dependency = JSON.stringify([scope, source.players?.map(p => [p.seat, p.name, p.englishName]), source.rules?.revealOnDeath, source.rules?.sheriffVoteWeight]);
    const counts = new Map(), rows = new Map(), out = {};
    for (const e of events) if (this.projection.isPublicHistoryEvent(e, scope)) counts.set(e.seq, (counts.get(e.seq) || 0) + 1);
    let bytes = 256, changed = !before || before.dependency !== dependency;
    for (const e of events) {
      if (!this.projection.isPublicHistoryEvent(e, scope) || !Displays.seqOk(e.seq) || counts.get(e.seq) !== 1) continue;
      // In-place source edits, timeline changes and newly ambiguous seqs must invalidate cached copies.
      const fingerprint = JSON.stringify([e.seq, e.day, e.phase, e.type, e.actor, e.visibleTo, e.ts, e.text, e.data]);
      const prior = before?.rows.get(e.seq), record = records[e.seq];
      let presentation;
      if (prior && before.dependency === dependency && prior.fingerprint === fingerprint && sameRecord(prior.record, record)) presentation = prior.presentation;
      else {
        const row = Displays.applyDisplay(this.projection.projectPublicHistoryRow(e, source, true, scope), records, scope);
        presentation = row.presentation.needsTranslation || row.presentation.displayRevision ? Object.freeze(row.presentation) : null;
      }
      const cost = prior?.fingerprint === fingerprint && prior.presentation === presentation ? prior.bytes
        : Buffer.byteLength(fingerprint) * 2 + (presentation ? Buffer.byteLength(JSON.stringify(presentation)) * 2 : 0)
          + (record ? Buffer.byteLength(JSON.stringify(record)) * 2 : 0) + 256;
      rows.set(e.seq, { fingerprint, record, presentation, bytes: cost }); bytes += cost;
      if (presentation) out[e.seq] = presentation;
      if ((presentation || undefined) !== before?.snapshot[e.seq]) changed = true;
    }
    if (before && Object.keys(out).length !== Object.keys(before.snapshot).length) changed = true;
    const snapshot = !changed ? before.snapshot : Object.freeze(out);
    this.forget(key);
    if (bytes <= CACHE_BYTES) {
      while (this.entries.size >= CACHE_ENTRIES || this.bytes + bytes > CACHE_BYTES) this.forget(this.entries.keys().next().value);
      this.entries.set(key, { dependency, rows, snapshot, bytes }); this.bytes += bytes;
    }
    return snapshot;
  }
}

/** Negotiated SSE only. First/reconnected epoch is a full snapshot; unchanged rows never repeat. */
function streamPatch(previous, payload) {
  const current = payload.publicDisplays || {}, epoch = payload.observation.epoch;
  let records = current, mode = 'replace', removed = [];
  if (previous?.epoch === epoch && previous.owner === payload.ownerProfileId) {
    mode = 'merge'; records = {};
    if (current !== previous.records) {
      // Eviction or a very large uncached scene may reconstruct equal row objects.
      for (const [seq, value] of Object.entries(current)) if (!samePresentation(previous.records[seq], value)) records[seq] = value;
      removed = Object.keys(previous.records).filter(seq => !Object.hasOwn(current, seq));
    }
  }
  let privatePatch = {}, privateNext = {};
  if (payload.privateDisplayScope) {
    const currentPrivate = payload.privateDisplays || {}, sameScope = previous?.privateScope === payload.privateDisplayScope;
    let privateRecords = currentPrivate, privateMode = 'replace', privateRemoved = [];
    if (previous?.epoch === epoch && previous.owner === payload.ownerProfileId && sameScope && previous.privateRecords) {
      privateMode = 'merge'; privateRecords = {};
      if (currentPrivate !== previous.privateRecords) {
        for (const [seq, value] of Object.entries(currentPrivate)) if (!samePresentation(previous.privateRecords[seq], value)) privateRecords[seq] = value;
        privateRemoved = Object.keys(previous.privateRecords).filter(seq => !Object.hasOwn(currentPrivate, seq));
      }
    }
    privatePatch = { privateDisplays: privateRecords, privateDisplaysMode: privateMode, privateDisplaysRemoved: privateRemoved,
      privateDisplaysError: payload.privateDisplaysError || null };
    privateNext = { privateScope: payload.privateDisplayScope, privateRecords: currentPrivate };
  }
  return { payload: { ...payload, publicDisplays: records, publicDisplaysMode: mode, publicDisplaysRemoved: removed, ...privatePatch,
    publicDisplaysError: payload.publicDisplaysError || null },
  next: { epoch, owner: payload.ownerProfileId, records: current, ...privateNext } };
}
module.exports = { CACHE_BYTES, CACHE_ENTRIES, LiveDisplayCache, streamPatch };
