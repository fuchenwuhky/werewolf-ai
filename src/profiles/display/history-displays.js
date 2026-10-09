'use strict';
// Owner's display copies only. Neither source events nor AI prompts read this file.
const fs = require('node:fs');
const path = require('node:path');
const { tmpPathFor } = require('../../platform/persistence/tmp-files');
const { isPublicHistoryEvent } = require('./public-history');
const TARGET = 'en-US', SCOPE = 'owner-public-display', VERSION = 'history-display-v1';
const MAX_TEXT = 8000, MAX_RECORDS = 10000, MAX_BYTES = 20 * 1024 * 1024;
const READ_CACHE_BYTES = 32 * 1024 * 1024, READ_CACHE_ENTRIES = 8, READ_CACHE_MS = 1000;
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
const seqOk = seq => Number.isSafeInteger(seq) && seq > 0;
const hashOk = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT || /\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) throw fail(400, 'HISTORY_DISPLAY_TEXT_INVALID');
  return text;
}
function normalizeMap(raw, scope = SCOPE) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > MAX_RECORDS) throw fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  const out = {};
  for (const [key, r] of Object.entries(raw)) {
    if (!/^[1-9][0-9]{0,15}$/.test(key) || !seqOk(+key) || !r || r.seq !== +key || r.targetLocale !== TARGET || r.viewerScope !== scope
      || !hashOk(r.sourceHash) || !hashOk(r.sourceEventHash) || !seqOk(r.revision)
      || r.editedByUser !== true || typeof r.updatedAt !== 'string' || !Number.isFinite(Date.parse(r.updatedAt))
      || typeof r.translatorVersion !== 'string' || !/^[a-z0-9-]{1,64}$/.test(r.translatorVersion)) throw fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
    out[key] = { seq: r.seq, targetLocale: TARGET, viewerScope: scope, sourceHash: r.sourceHash, sourceEventHash: r.sourceEventHash,
      text: validText(r.text), revision: r.revision, editedByUser: true, translatorVersion: r.translatorVersion, updatedAt: r.updatedAt };
  }
  return out;
}
function snapshot(row, records, scope = SCOPE) {
  const translation = records[row.seq] || null;
  if (translation && translation.viewerScope !== scope) throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED');
  return { seq: row.seq, sourceText: row.text, sourceHash: row.presentation.sourceHash, sourceEventHash: row.presentation.sourceEventHash,
    targetLocale: TARGET, viewerScope: scope, translation,
    status: !translation ? 'missing' : translation.sourceHash === row.presentation.sourceHash && translation.sourceEventHash === row.presentation.sourceEventHash ? 'current' : 'stale' };
}
function checkSnapshot(row, records, request, scope = SCOPE) {
  if (request.targetLocale !== TARGET || !hashOk(request.sourceHash) || !hashOk(request.sourceEventHash)
    || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0 || request.expectedRevision >= Number.MAX_SAFE_INTEGER) throw fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
  const current = snapshot(row, records, scope);
  if (!current.sourceText) throw fail(400, 'HISTORY_DISPLAY_SOURCE_EMPTY');
  if (current.sourceHash !== request.sourceHash || current.sourceEventHash !== request.sourceEventHash) throw fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
  if ((current.translation?.revision || 0) !== request.expectedRevision) throw fail(409, 'HISTORY_DISPLAY_CHANGED');
  return current;
}
function applyDisplay(row, records, scope = SCOPE) {
  const display = snapshot(row, records, scope);
  if (display.status === 'current') { row.presentation.englishText = display.translation.text; row.presentation.needsTranslation = false; }
  row.presentation.displayStatus = display.status;
  row.presentation.displayRevision = display.translation?.revision || 0;
  return row;
}
function validateSourceMap(records, events, code = 400) {
  const counts = new Map();
  for (const event of events || []) if (isPublicHistoryEvent(event)) counts.set(Number(event.seq), (counts.get(Number(event.seq)) || 0) + 1);
  for (const seq of Object.keys(records)) if (counts.get(+seq) !== 1) throw fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
}
class HistoryDisplayStore {
  constructor({ profilesRoot }) { this.root = profilesRoot; this._queues = new Map(); this._readCache = new Map(); this._readCacheBytes = 0; }
  file(pid, gid) {
    if (!/^[a-f0-9-]{36}$/i.test(pid) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(gid)) throw fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    return path.join(this.root, pid, 'history-displays', `${gid}.json`);
  }
  get(pid, gid) {
    const file = this.file(pid, gid);
    this._forgetRead(file); // Conflict checks and explicit reads always re-read the authoritative file.
    let raw;
    try { if (fs.statSync(file).size > MAX_BYTES) throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
    try {
      const doc = JSON.parse(raw);
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong scope');
      return normalizeMap(doc.records);
    } catch (_) { throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
  }
  _forgetRead(file) {
    const old = this._readCache.get(file);
    if (old) { this._readCacheBytes -= old.bytes; this._readCache.delete(file); }
  }
  /** Immutable, bounded view cache; strict get()/put() do not use it. Never cache IO failures. */
  peek(pid, gid) {
    const file = this.file(pid, gid);
    let stamp = 'missing', size = 0;
    try {
      const s = fs.statSync(file, { bigint: true });
      if (s.size > BigInt(MAX_BYTES)) throw Error('Too large');
      stamp = `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; size = Number(s.size);
    } catch (e) {
      if (e.code !== 'ENOENT') { this._forgetRead(file); throw fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
    }
    const now = Date.now(), old = this._readCache.get(file);
    if (old && old.stamp === stamp && now - old.at < READ_CACHE_MS && now >= old.at) {
      this._readCache.delete(file); this._readCache.set(file, old); return old.records;
    }
    const records = this.get(pid, gid);
    for (const r of Object.values(records)) Object.freeze(r);
    Object.freeze(records);
    // Conservative serialized-size estimate, not an exact V8 heap measurement.
    const bytes = size * 2 + 256;
    if (bytes <= READ_CACHE_BYTES) {
      while (this._readCache.size >= READ_CACHE_ENTRIES || this._readCacheBytes + bytes > READ_CACHE_BYTES) this._forgetRead(this._readCache.keys().next().value);
      this._readCache.set(file, { stamp, at: now, records, bytes }); this._readCacheBytes += bytes;
    }
    return records;
  }
  async _write(file, pid, gid, records, beforeCommit = () => {}) {
    const data = JSON.stringify({ schemaVersion: 1, profileId: pid, gameId: gid, records }, null, 2);
    if (Buffer.byteLength(data) > MAX_BYTES) throw fail(413, 'HISTORY_DISPLAY_LIMIT');
    const tmp = tmpPathFor(file);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    try { await fs.promises.writeFile(tmp, data); beforeCommit(); await fs.promises.rename(tmp, file); this._forgetRead(file); }
    finally { await fs.promises.unlink(tmp).catch(() => {}); }
  }
  async put({ profileId, gameId, resolveRow, request }) {
    const file = this.file(profileId, gameId), prev = this._queues.get(file) || Promise.resolve();
    const job = prev.catch(() => {}).then(async () => {
      const row = resolveRow(), records = this.get(profileId, gameId);
      const current = checkSnapshot(row, records, request);
      if (Object.keys(records).length >= MAX_RECORDS && !records[row.seq]) throw fail(413, 'HISTORY_DISPLAY_LIMIT');
      records[row.seq] = { seq: row.seq, targetLocale: TARGET, viewerScope: SCOPE, sourceHash: current.sourceHash, sourceEventHash: current.sourceEventHash,
        text: validText(request.text), revision: (current.translation?.revision || 0) + 1, editedByUser: true, translatorVersion: VERSION, updatedAt: new Date().toISOString() };
      await this._write(file, profileId, gameId, records, () => {
        const latest = resolveRow();
        if (latest.presentation.sourceHash !== current.sourceHash || latest.presentation.sourceEventHash !== current.sourceEventHash) throw fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
      });
      return snapshot(row, records);
    });
    this._queues.set(file, job);
    try { return await job; } finally { if (this._queues.get(file) === job) this._queues.delete(file); }
  }
  async importRecords(pid, gid, records) {
    // Only the transaction's newly created, unique profile/game IDs reach this method.
    const file = this.file(pid, gid);
    if (fs.existsSync(file)) throw fail(409, 'HISTORY_DISPLAY_CHANGED');
    await this._write(file, pid, gid, normalizeMap(records));
  }
}
module.exports = { TARGET, SCOPE, VERSION, MAX_TEXT, MAX_BYTES, READ_CACHE_BYTES, READ_CACHE_ENTRIES, READ_CACHE_MS,
  fail, validText, seqOk, normalizeMap, snapshot, checkSnapshot, applyDisplay, validateSourceMap, HistoryDisplayStore };
