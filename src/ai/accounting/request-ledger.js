/** Device-private, per-match request reservations. No prompts, keys, models or replies. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const RECENT_LIMIT = 100, PENDING_LIMIT = 256;
const KINDS = new Set(['decision', 'reflection', 'lesson', 'coach']);
const COUNTERS = ['revision', 'requests', 'sentRequests', 'legacyRequests', 'succeeded', 'failed', 'cancelled', 'notSent', 'uncertain', 'retries', 'protocolFallbacks', 'unknownUsageRequests'];
const TOKEN_FIELDS = ['promptTokens', 'cachedTokens', 'completionTokens'];
const count = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const tokens = () => ({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 });
const only = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every(key => keys.includes(key));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function failure(code = 'LLM_LEDGER_UNAVAILABLE') {
  return Object.assign(new Error(code === 'LLM_GAME_CALL_LIMIT'
    ? 'The match request allowance is exhausted. No additional model request was sent.'
    : 'The local request ledger is unavailable. No additional model request was sent.'),
  { code, kind: 'storage', local: true, fatal: code !== 'LLM_GAME_CALL_LIMIT', retryable: false });
}
function initial(stats = {}) {
  const state = Object.fromEntries(COUNTERS.map(key => [key, 0]));
  // Legacy success counts are a LOWER bound; old failures/retries cannot be reconstructed.
  state.legacyRequests = (count(stats.calls) ? stats.calls : 0) + (count(stats.compressions) ? stats.compressions : 0);
  state.requests = state.legacyRequests;
  return { version: 1, ...state, reported: tokens(), estimated: tokens(), pending: [], recent: [], storageStatus: 'memory' };
}
function valid(state) {
  if (!only(state, ['version', ...COUNTERS, 'reported', 'estimated', 'pending', 'recent', 'storageStatus'])
    || state.version !== 1 || !COUNTERS.every(key => count(state[key]))
    || !['memory', 'ready', 'pending'].includes(state.storageStatus)
    || ![state.reported, state.estimated].every(row => only(row, TOKEN_FIELDS) && TOKEN_FIELDS.every(key => count(row[key])))
    || !Array.isArray(state.pending) || state.pending.length > PENDING_LIMIT || !Array.isArray(state.recent) || state.recent.length > RECENT_LIMIT) return false;
  if (state.requests !== state.legacyRequests + state.succeeded + state.failed + state.cancelled + state.notSent + state.uncertain + state.pending.length
    || state.sentRequests > state.requests || state.retries > state.requests || state.protocolFallbacks > state.requests
    || state.unknownUsageRequests > state.requests || state.succeeded + state.failed + state.cancelled > state.sentRequests) return false;
  const ids = new Set();
  const record = (row, pending) => {
    if (!only(row, ['id', 'kind', 'seat', 'at', 'status', 'sent', ...pending ? [] : ['endedAt', 'httpStatus', 'errorCode', 'usageSource']])
      || !count(row.id) || row.id <= state.legacyRequests || row.id > state.requests || ids.has(row.id) || !KINDS.has(row.kind)
      || !count(row.at) || ![true, false, null].includes(row.sent) || !['pending', 'success', 'failed', 'cancelled', 'notSent', 'unknown'].includes(row.status)
      || !count(row.seat) || row.seat > 100) return false;
    if (pending ? row.status !== 'pending' || row.sent === null
      : row.status === 'pending' || !count(row.endedAt) || row.endedAt < row.at
        || !(row.httpStatus === null || Number.isInteger(row.httpStatus) && row.httpStatus >= 100 && row.httpStatus <= 599)
        || !(row.errorCode === null || typeof row.errorCode === 'string' && /^[A-Z_0-9]{1,48}$/.test(row.errorCode))
        || !['unknown', 'partial', 'estimated', 'provider'].includes(row.usageSource)) return false;
    if (row.status === 'notSent' && row.sent !== false || row.status === 'unknown' && row.sent !== null
      || ['success', 'failed', 'cancelled'].includes(row.status) && row.sent !== true) return false;
    ids.add(row.id); return true;
  };
  return state.pending.every(row => record(row, true)) && state.recent.every(row => record(row, false));
}
class RequestLedger {
  constructor(state, save = null) {
    if (!valid(state)) throw failure();
    this.state = structuredClone(state); this.save = save;
    if (this.state.pending.length) {
      // A process died with reserved work. Never refund possibly paid requests.
      for (const row of this.state.pending) this.state.recent.push({ ...row, sent: null, status: 'unknown', endedAt: Math.max(Date.now(), row.at), httpStatus: null, errorCode: null, usageSource: 'unknown' });
      this.state.uncertain += this.state.pending.length; this.state.unknownUsageRequests += this.state.pending.length;
      this.state.pending = []; this.state.recent = this.state.recent.slice(-RECENT_LIMIT); this.state.revision++;
      if (save) this.state.storageStatus = 'pending'; // Recovered uncertainty is not yet a durable receipt.
    }
  }
  persist() {
    if (!this.save) return;
    const next = { ...this.state, storageStatus: 'ready' };
    try { this.save(next); this.state.storageStatus = 'ready'; }
    catch (_) { this.state.storageStatus = 'pending'; throw failure(); }
  }
  begin({ kind, seat, retry, protocolFallback } = {}, limit = 0) {
    if (limit > 0 && this.state.requests >= limit) throw failure('LLM_GAME_CALL_LIMIT');
    if (this.state.pending.length >= PENDING_LIMIT || this.state.requests >= Number.MAX_SAFE_INTEGER) throw failure();
    const id = ++this.state.requests;
    const row = { id, kind: KINDS.has(kind) ? kind : 'decision', seat: count(seat) && seat <= 100 ? seat : 0, at: Date.now(), status: 'pending', sent: false };
    this.state.pending.push(row); this.state.revision++;
    if (retry) this.state.retries++;
    if (protocolFallback) this.state.protocolFallbacks++;
    // Persist BEFORE dispatch, even with decision journaling disabled.
    try { this.persist(); } catch (error) { this.settle(id, { status: 'notSent' }); throw error; }
    return id;
  }
  sent(id) {
    const row = this.state.pending.find(item => item.id === id);
    if (row && !row.sent) { row.sent = true; this.state.sentRequests++; }
  }
  settle(id, { status = 'failed', usage = null, httpStatus = null, errorCode = null } = {}) {
    const index = this.state.pending.findIndex(row => row.id === id); if (index < 0) return;
    const [row] = this.state.pending.splice(index, 1);
    status = row.sent ? ['success', 'failed', 'cancelled'].includes(status) ? status : 'failed' : 'notSent';
    const key = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[status] || 'failed';
    this.state[key]++; this.state.revision++;
    if (usage) for (const field of TOKEN_FIELDS) {
      const source = usage.sources?.[field] || (usage.estimated ? 'estimated' : 'provider');
      if (count(usage[field]) && ['provider', 'estimated'].includes(source)) this.state[source === 'provider' ? 'reported' : 'estimated'][field] += usage[field];
    }
    if (row.sent && (!usage || usage.incomplete)) this.state.unknownUsageRequests++;
    const record = { ...row, status, endedAt: Math.max(Date.now(), row.at), httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
      errorCode: /^[A-Z_0-9]{1,48}$/.test(errorCode || '') ? errorCode : null,
      usageSource: !usage ? 'unknown' : usage.incomplete ? 'partial' : usage.estimated ? 'estimated' : 'provider' };
    this.state.recent.push(record); this.state.recent = this.state.recent.slice(-RECENT_LIMIT);
    // A paid answer remains usable when its receipt cannot be saved. Next dispatch
    // must successfully save ALL outstanding state; never discard/repeat that answer.
    try { this.persist(); } catch (_) { /* storageStatus=pending is explicit, not a success certificate */ }
  }
}
class RequestLedgerStore {
  constructor(root, { io = fs, cacheLimit = 256, deviceLedger = null } = {}) {
    this.root = root; this.io = io; this.ledgers = new Map();
    this.deviceLedger = deviceLedger;
    this.cacheLimit = count(cacheLimit) && cacheLimit > 0 ? Math.min(cacheLimit, 1024) : 256;
  }
  trim(keep) {
    for (const [id, ledger] of this.ledgers) {
      if (this.ledgers.size <= this.cacheLimit) break;
      // Never detach active controllers or drop a receipt that failed to save.
      if (id !== keep && !ledger.state.pending.length && ledger.state.storageStatus !== 'pending') this.ledgers.delete(id);
    }
  }
  file(id) { return path.join(this.root, `${sha(String(id))}.json`); }
  read(id) {
    const file = this.file(id); let chosen = null;
    for (const target of [file, `${file}.pending`]) {
      let raw;
      try { raw = this.io.readFileSync(target, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw failure(); }
      let record; try { if (raw.length > 2 * 1024 * 1024) throw failure(); record = JSON.parse(raw); } catch (_) { throw failure(); }
      if (record.scope !== sha(String(id)) || !valid(record.state) || record.checksum !== sha(JSON.stringify(record.state))) throw failure();
      if (!chosen || record.state.revision > chosen.revision) chosen = record.state;
    }
    return chosen;
  }
  write(id, state) {
    const file = this.file(id), pending = `${file}.pending`; let fd;
    try {
      this.io.mkdirSync(this.root, { recursive: true });
      fd = this.io.openSync(pending, 'w', 0o600);
      this.io.writeFileSync(fd, JSON.stringify({ scope: sha(String(id)), state, checksum: sha(JSON.stringify(state)) }));
      this.io.fsyncSync(fd); this.io.closeSync(fd); fd = undefined;
      this.io.renameSync(pending, file);
    } catch (_) { throw failure(); } finally { if (fd !== undefined) { try { this.io.closeSync(fd); } catch (_) { /* Preserve pending evidence. */ } } }
  }
  forGame(game) {
    let ledger = this.ledgers.get(game.id);
    if (!ledger) {
      const saved = this.read(game.id);
      const snapshot = game.llmStats.requestLedger;
      if (snapshot && !valid(snapshot)) throw failure();
      const seed = saved && (!snapshot || saved.revision >= snapshot.revision) ? saved : snapshot || initial(game.llmStats);
      ledger = new RequestLedger(seed, state => this.write(game.id, state)); this.ledgers.set(game.id, ledger);
    }
    this.ledgers.delete(game.id); this.ledgers.set(game.id, ledger); this.trim(game.id);
    game.llmStats.requestLedger = ledger.state; return ledger;
  }
}
function forGame(game, store = null) {
  if (store) return store.forGame(game);
  if (!game._requestLedger) game._requestLedger = new RequestLedger(game.llmStats.requestLedger || initial(game.llmStats));
  game.llmStats.requestLedger = game._requestLedger.state; return game._requestLedger;
}
function accountingFor(game, config, store, kind) {
  return {
    begin(meta) {
      try {
        if (game.paused?.code === 'LLM_LEDGER_UNAVAILABLE') throw failure();
        return forGame(game, store).begin({ ...meta, kind }, Number(config.maxCallsPerGame) || 0);
      }
      catch (error) {
        if (error.code === 'LLM_GAME_CALL_LIMIT') game.terminate(error.message, 'call_budget');
        throw error;
      }
    },
    sent(id) { forGame(game, store).sent(id); },
    settle(id, result) {
      forGame(game, store).settle(id, result);
      try {
        store?.deviceLedger?.getLedger?.()?.recordExternalSettlement({
          category: kind,
          model: config.model,
          inMatch: true,
          gameId: game.id,
          status: result?.status,
          usage: result?.usage,
          httpStatus: result?.httpStatus,
          errorCode: result?.errorCode,
        });
      } catch (_) {}
    },
  };
}
module.exports = { RequestLedger, RequestLedgerStore, forGame, accountingFor, initial, valid, RECENT_LIMIT, failure };
