'use strict';
// Authorized private DISPLAY copies, never engine facts, memory, or public-history records.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const D = require('./history-displays');
const Locale = require('../../../web/shared/game-locale');
const VERSION = 'private-display-v1', MAX_RECORDS = 10000;
const validScope = scope => scope === 'god' || typeof scope === 'string' && /^player:([1-9][0-9]{0,2})$/.test(scope) && +scope.slice(7) <= 128;
const scopeOf = viewer => viewer === 'god' ? 'god' : Number.isInteger(viewer) && viewer > 0 && viewer <= 128 ? `player:${viewer}` : null;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function privateVisibility(e) {
  return e?.visibleTo === 'god' || Array.isArray(e?.visibleTo) && e.visibleTo.length > 0 && e.visibleTo.length <= 128
    && new Set(e.visibleTo).size === e.visibleTo.length && e.visibleTo.every(n => Number.isInteger(n) && n > 0 && n <= 128);
}
function sourceText(e) {
  if (!privateVisibility(e)) return null;
  const d = e.data || {};
  if (e.type === 'ai_reasoning') return e.visibleTo === 'god' && typeof d.text === 'string' ? d.text : null;
  if (['wolf_propose', 'speech'].includes(e.type)) {
    if (!Array.isArray(e.visibleTo) || e.type === 'speech' && d.context !== 'wolf') return null;
    return typeof d.text === 'string' ? d.text : null;
  }
  // Structured checks, potions and team/deal notifications already have deterministic English.
  if (e.type === 'system' && !Object.hasOwn(Locale.SYSTEM_EN, d.code) && !Locale.legacySystem(e.text || '')) {
    return typeof e.text === 'string' ? e.text : typeof d.text === 'string' ? d.text : null;
  }
  return null;
}
function isPrivateDisplayEvent(e, scope) {
  if (!validScope(scope) || !D.seqOk(e?.seq) || !sourceText(e)?.trim()) return false;
  return scope === 'god' || Array.isArray(e.visibleTo) && e.visibleTo.includes(+scope.slice(7));
}
function projectPrivateDisplayRow(e, source = {}, withPresentation = false, scope) {
  if (!isPrivateDisplayEvent(e, scope)) return null;
  const text = sourceText(e), row = { seq: e.seq, day: Number.isInteger(e.day) && e.day >= 0 ? e.day : 0,
    phase: typeof e.phase === 'string' ? e.phase : '', type: e.type,
    actor: Number.isInteger(e.actor) && e.actor > 0 && e.actor <= 128 ? e.actor : null, text };
  if (withPresentation) {
    const english = /\p{Script=Han}/u.test(text) ? '' : text;
    row.presentation = { viewerScope: scope, englishText: english,
      englishLabel: ['wolf_propose', 'speech'].includes(e.type) ? 'Private wolf chat' : e.type === 'ai_reasoning' ? 'God-only reasoning' : 'Private event',
      kind: e.type === 'ai_reasoning' ? 'reasoning' : 'private', needsTranslation: !english,
      sourceHash: hash(text), sourceEventHash: hash(JSON.stringify([row.seq, row.day, row.phase, row.type, row.actor,
        Array.isArray(e.visibleTo) ? [...e.visibleTo].sort((a, b) => a - b) : e.visibleTo, scope,
        e.data?.context || null, Number.isInteger(e.data?.target) ? e.data.target : null, text])) };
  }
  return row;
}
function normalizeScopes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 129) throw D.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
  const out = {}; let count = 0;
  for (const [scope, records] of Object.entries(raw)) {
    if (!validScope(scope)) throw D.fail(400, 'HISTORY_DISPLAY_RECORD_INVALID');
    out[scope] = D.normalizeMap(records, scope); count += Object.keys(out[scope]).length;
    if (count > MAX_RECORDS) throw D.fail(413, 'HISTORY_DISPLAY_LIMIT');
  }
  return out;
}
function validateSourceMap(scopes, events, players, code = 400) {
  const bySeq = new Map();
  for (const e of events || []) {
    const list = bySeq.get(e?.seq) || []; list.push(e); bySeq.set(e?.seq, list);
  }
  for (const [scope, records] of Object.entries(scopes)) {
    if (!validScope(scope) || scope !== 'god' && !(players || []).some(p => p?.seat === +scope.slice(7))) throw D.fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
    // Duplicate seqs are ambiguous even if only one of them is visible to this viewer.
    for (const seq of Object.keys(records)) {
      const matches = bySeq.get(+seq) || [];
      if (matches.length !== 1 || !isPrivateDisplayEvent(matches[0], scope)) throw D.fail(code, 'HISTORY_DISPLAY_RECORD_INVALID');
    }
  }
}
class PrivateDisplayStore extends D.HistoryDisplayStore {
  file(pid, gid) { super.file(pid, gid); return path.join(this.root, pid, 'private-displays', `${gid}.json`); }
  get(pid, gid) {
    const file = this.file(pid, gid); this._forgetRead(file);
    try {
      if (fs.statSync(file).size > D.MAX_BYTES) throw Error('Too large');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong scope');
      return normalizeScopes(doc.records);
    } catch (e) { if (e.code === 'ENOENT') return {}; throw D.fail(500, 'HISTORY_DISPLAY_STORAGE_FAILED'); }
  }
  peek(pid, gid) {
    const scopes = super.peek(pid, gid);
    for (const records of Object.values(scopes)) for (const r of Object.values(records)) Object.freeze(r);
    return scopes;
  }
  async put({ profileId, gameId, scope, resolveRow, request }) {
    if (!validScope(scope) || request.viewerScope !== scope) throw D.fail(400, 'HISTORY_DISPLAY_REQUEST_INVALID');
    const file = this.file(profileId, gameId), prev = this._queues.get(file) || Promise.resolve();
    const job = prev.catch(() => {}).then(async () => {
      const row = resolveRow(), scopes = this.get(profileId, gameId), records = scopes[scope] || {};
      const current = D.checkSnapshot(row, records, request, scope);
      const count = Object.values(scopes).reduce((n, map) => n + Object.keys(map).length, 0);
      if (!records[row.seq] && count >= MAX_RECORDS) throw D.fail(413, 'HISTORY_DISPLAY_LIMIT');
      records[row.seq] = { seq: row.seq, targetLocale: D.TARGET, viewerScope: scope,
        sourceHash: current.sourceHash, sourceEventHash: current.sourceEventHash, text: D.validText(request.text),
        revision: (current.translation?.revision || 0) + 1, editedByUser: true, translatorVersion: VERSION, updatedAt: new Date().toISOString() };
      scopes[scope] = records;
      await this._write(file, profileId, gameId, scopes, () => {
        const latest = resolveRow();
        if (latest.presentation.viewerScope !== scope || latest.presentation.sourceHash !== current.sourceHash
          || latest.presentation.sourceEventHash !== current.sourceEventHash) throw D.fail(409, 'HISTORY_DISPLAY_SOURCE_CHANGED');
      });
      return D.snapshot(row, records, scope);
    });
    this._queues.set(file, job);
    try { return await job; } finally { if (this._queues.get(file) === job) this._queues.delete(file); }
  }
  async importRecords(pid, gid, scopes) {
    const file = this.file(pid, gid);
    if (fs.existsSync(file)) throw D.fail(409, 'HISTORY_DISPLAY_CHANGED');
    await this._write(file, pid, gid, normalizeScopes(scopes));
  }
}
module.exports = { VERSION, MAX_RECORDS, validScope, scopeOf, sourceText, isPrivateDisplayEvent,
  projectPrivateDisplayRow, privateVisibility, normalizeScopes, validateSourceMap, PrivateDisplayStore };
