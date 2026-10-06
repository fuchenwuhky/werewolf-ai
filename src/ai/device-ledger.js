/**
 * device-ledger.js — Device-wide cross-task request usage ledger.
 *
 * Distinct from per-game RequestLedger (which manages in-match limits):
 * - Aggregates all model tasks: decisions, reflections, lessons, coach,
 *   connection tests, concurrency probes, translations, and TTS.
 * - Explicitly marks whether each task counts towards match stats (inMatch).
 * - Tracks usage sources (provider, estimated, partial, unknown).
 * - Failed requests with missing usage are strictly tracked as unknownUsageRequests
 *   and NEVER treated as free.
 * - Survives restarts and system crashes with durable checksums and recovery.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const RECENT_LIMIT = 200;
const PENDING_LIMIT = 256;

const CATEGORIES = Object.freeze({
  decision: Object.freeze({ inMatch: true, labelEn: 'In-match decisions', labelZh: '局中决策' }),
  reflection: Object.freeze({ inMatch: true, labelEn: 'Reflections', labelZh: '反思总结' }),
  lesson: Object.freeze({ inMatch: true, labelEn: 'Lessons', labelZh: '经验沉淀' }),
  coach: Object.freeze({ inMatch: true, labelEn: 'Match reviews', labelZh: '对局复盘' }),
  test: Object.freeze({ inMatch: false, labelEn: 'Connection tests', labelZh: '连接测试' }),
  probe: Object.freeze({ inMatch: false, labelEn: 'Concurrency probes', labelZh: '并发探测' }),
  translation: Object.freeze({ inMatch: false, labelEn: 'Translations', labelZh: '展示翻译' }),
  tts: Object.freeze({ inMatch: false, labelEn: 'Text-to-speech', labelZh: '语音合成' }),
});

const COUNTERS = [
  'revision', 'totalRequests', 'sentRequests', 'succeeded', 'failed',
  'cancelled', 'notSent', 'uncertain', 'unknownUsageRequests',
];

const TOKEN_FIELDS = ['promptTokens', 'cachedTokens', 'completionTokens'];

const isCount = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const emptyTokens = () => ({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function failure(code = 'DEVICE_LEDGER_UNAVAILABLE') {
  return Object.assign(new Error(code === 'LLM_TASK_CALL_LIMIT'
    ? 'The task request allowance is exhausted. No additional model request was sent.'
    : 'The device request ledger is unavailable. No additional model request was sent.'),
  { code, kind: 'storage', local: true, fatal: code !== 'LLM_TASK_CALL_LIMIT', retryable: false });
}

function emptyCategoryStats(cat) {
  return {
    requests: 0, sentRequests: 0, succeeded: 0, failed: 0, cancelled: 0,
    notSent: 0, uncertain: 0, unknownUsageRequests: 0,
    reported: emptyTokens(), estimated: emptyTokens(),
    inMatch: CATEGORIES[cat]?.inMatch ?? false,
  };
}

function emptyModelStats() {
  return {
    requests: 0, sentRequests: 0, succeeded: 0, failed: 0, cancelled: 0,
    notSent: 0, uncertain: 0, unknownUsageRequests: 0,
    reported: emptyTokens(), estimated: emptyTokens(),
  };
}

function initial() {
  const state = {
    version: 1,
    revision: 0,
    totalRequests: 0,
    sentRequests: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    notSent: 0,
    uncertain: 0,
    unknownUsageRequests: 0,
    reported: emptyTokens(),
    estimated: emptyTokens(),
    byCategory: {},
    byModel: {},
    pending: [],
    recent: [],
    storageStatus: 'memory',
  };
  for (const cat of Object.keys(CATEGORIES)) {
    state.byCategory[cat] = emptyCategoryStats(cat);
  }
  return state;
}

function validTokens(obj) {
  return obj && typeof obj === 'object' && TOKEN_FIELDS.every(k => isCount(obj[k]));
}

function valid(state) {
  if (!state || typeof state !== 'object' || state.version !== 1) return false;
  if (!COUNTERS.every(k => isCount(state[k]))) return false;
  if (!validTokens(state.reported) || !validTokens(state.estimated)) return false;
  if (!['memory', 'ready', 'pending'].includes(state.storageStatus)) return false;
  if (!Array.isArray(state.pending) || state.pending.length > PENDING_LIMIT) return false;
  if (!Array.isArray(state.recent) || state.recent.length > RECENT_LIMIT) return false;

  const expectedTotal = state.succeeded + state.failed + state.cancelled + state.notSent + state.uncertain + state.pending.length;
  if (state.totalRequests !== expectedTotal) return false;
  if (state.sentRequests > state.totalRequests) return false;
  if (state.succeeded + state.failed + state.cancelled > state.sentRequests) return false;
  if (state.unknownUsageRequests > state.totalRequests) return false;

  return true;
}

class DeviceUsageLedger {
  constructor(state = initial(), save = null) {
    if (!valid(state)) throw failure();
    this.state = structuredClone(state);
    this.save = save;

    // Crash recovery: uncommitted in-flight reservations
    if (this.state.pending.length > 0) {
      for (const row of this.state.pending) {
        const cat = row.category || 'decision';
        const mod = row.model || 'unknown';
        const endedAt = Math.max(Date.now(), row.at || Date.now());

        const record = {
          id: row.id,
          category: cat,
          inMatch: row.inMatch ?? (CATEGORIES[cat]?.inMatch ?? false),
          gameId: row.gameId || null,
          model: mod,
          at: row.at,
          endedAt,
          status: 'unknown',
          sent: null,
          usageSource: 'unknown',
          usage: emptyTokens(),
          httpStatus: null,
          errorCode: 'PROCESS_TERMINATED',
        };
        this.state.recent.push(record);
        this.state.uncertain++;
        this.state.unknownUsageRequests++;

        if (this.state.byCategory[cat]) {
          this.state.byCategory[cat].uncertain++;
          this.state.byCategory[cat].unknownUsageRequests++;
        }
        if (this.state.byModel[mod]) {
          this.state.byModel[mod].uncertain++;
          this.state.byModel[mod].unknownUsageRequests++;
        }
      }
      this.state.pending = [];
      this.state.recent = this.state.recent.slice(-RECENT_LIMIT);
      this.state.revision++;
      if (save) this.state.storageStatus = 'pending';
    }
  }

  persist() {
    if (!this.save) return;
    const next = { ...this.state, storageStatus: 'ready' };
    try {
      this.save(next);
      this.state.storageStatus = 'ready';
    } catch (_) {
      this.state.storageStatus = 'pending';
      throw failure();
    }
  }

  _ensureBucket(category, model) {
    const cat = CATEGORIES[category] ? category : 'decision';
    if (!this.state.byCategory[cat]) {
      this.state.byCategory[cat] = emptyCategoryStats(cat);
    }
    const mod = String(model || 'unknown').trim() || 'unknown';
    if (!this.state.byModel[mod]) {
      this.state.byModel[mod] = emptyModelStats();
    }
    return { cat, mod };
  }

  begin({ category = 'decision', model = 'unknown', inMatch = null, gameId = null, limit = 0 } = {}) {
    const { cat, mod } = this._ensureBucket(category, model);
    const resolvedInMatch = typeof inMatch === 'boolean' ? inMatch : (CATEGORIES[cat]?.inMatch ?? false);

    if (limit > 0 && this.state.byCategory[cat].requests >= limit) {
      throw failure('LLM_TASK_CALL_LIMIT');
    }
    if (this.state.pending.length >= PENDING_LIMIT || this.state.totalRequests >= Number.MAX_SAFE_INTEGER) {
      throw failure();
    }

    const id = ++this.state.totalRequests;
    const row = {
      id,
      category: cat,
      inMatch: resolvedInMatch,
      gameId: gameId ? String(gameId) : null,
      model: mod,
      at: Date.now(),
      status: 'pending',
      sent: false,
    };

    this.state.pending.push(row);
    this.state.revision++;
    this.state.byCategory[cat].requests++;
    this.state.byModel[mod].requests++;

    try {
      this.persist();
    } catch (err) {
      this.settle(id, { status: 'notSent' });
      throw err;
    }
    return id;
  }

  sent(id) {
    const row = this.state.pending.find(item => item.id === id);
    if (row && !row.sent) {
      row.sent = true;
      this.state.sentRequests++;
      const { cat, mod } = this._ensureBucket(row.category, row.model);
      this.state.byCategory[cat].sentRequests++;
      this.state.byModel[mod].sentRequests++;
    }
  }

  settle(id, { status = 'failed', usage = null, httpStatus = null, errorCode = null } = {}) {
    const index = this.state.pending.findIndex(row => row.id === id);
    if (index < 0) return;
    const [row] = this.state.pending.splice(index, 1);
    const { cat, mod } = this._ensureBucket(row.category, row.model);

    status = row.sent
      ? (['success', 'failed', 'cancelled'].includes(status) ? status : 'failed')
      : 'notSent';

    const outcomeKey = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[status] || 'failed';
    this.state[outcomeKey]++;
    this.state.byCategory[cat][outcomeKey]++;
    this.state.byModel[mod][outcomeKey]++;
    this.state.revision++;

    let usageSource = 'none';
    const usageValues = emptyTokens();

    if (row.sent) {
      if (usage) {
        let hasReported = false, hasEstimated = false;
        for (const field of TOKEN_FIELDS) {
          const val = Number(usage[field]);
          if (isCount(val) && val > 0) {
            usageValues[field] = val;
            const src = usage.sources?.[field] || (usage.estimated ? 'estimated' : 'provider');
            if (src === 'provider') {
              this.state.reported[field] += val;
              this.state.byCategory[cat].reported[field] += val;
              this.state.byModel[mod].reported[field] += val;
              hasReported = true;
            } else {
              this.state.estimated[field] += val;
              this.state.byCategory[cat].estimated[field] += val;
              this.state.byModel[mod].estimated[field] += val;
              hasEstimated = true;
            }
          }
        }
        if (usage.incomplete) {
          usageSource = 'partial';
          this.state.unknownUsageRequests++;
          this.state.byCategory[cat].unknownUsageRequests++;
          this.state.byModel[mod].unknownUsageRequests++;
        } else if (hasEstimated && !hasReported) {
          usageSource = 'estimated';
        } else if (hasReported && hasEstimated) {
          usageSource = 'partial';
        } else {
          usageSource = 'provider';
        }
      } else {
        // Failed or settled without usage: strictly track as unknown usage!
        usageSource = 'unknown';
        this.state.unknownUsageRequests++;
        this.state.byCategory[cat].unknownUsageRequests++;
        this.state.byModel[mod].unknownUsageRequests++;
      }
    }

    const record = {
      id: row.id,
      category: row.category,
      inMatch: row.inMatch,
      gameId: row.gameId,
      model: row.model,
      at: row.at,
      endedAt: Math.max(Date.now(), row.at),
      status,
      sent: row.sent,
      usageSource,
      usage: usageValues,
      httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
      errorCode: typeof errorCode === 'string' && /^[A-Z_0-9]{1,48}$/.test(errorCode) ? errorCode : null,
    };

    this.state.recent.push(record);
    this.state.recent = this.state.recent.slice(-RECENT_LIMIT);

    try {
      this.persist();
    } catch (_) {
      // Retain in memory even if IO fails; status is marked pending
    }
  }

  /**
   * Mirror external in-match reservations directly into device-level ledger.
   * Useful when RequestLedger dispatches in-game calls.
   */
  recordExternalSettlement({ category = 'decision', model = 'unknown', inMatch = true, gameId = null,
    status = 'success', usage = null, httpStatus = null, errorCode = null, at = Date.now(), endedAt = Date.now() }) {
    const { cat, mod } = this._ensureBucket(category, model);
    const id = ++this.state.totalRequests;
    this.state.sentRequests++;
    this.state.byCategory[cat].requests++;
    this.state.byCategory[cat].sentRequests++;
    this.state.byModel[mod].requests++;
    this.state.byModel[mod].sentRequests++;

    const normStatus = ['success', 'failed', 'cancelled', 'notSent'].includes(status) ? status : 'success';
    const outcomeKey = { success: 'succeeded', failed: 'failed', cancelled: 'cancelled', notSent: 'notSent' }[normStatus];
    this.state[outcomeKey]++;
    this.state.byCategory[cat][outcomeKey]++;
    this.state.byModel[mod][outcomeKey]++;
    this.state.revision++;

    let usageSource = 'none';
    const usageValues = emptyTokens();

    if (usage) {
      let hasReported = false, hasEstimated = false;
      for (const field of TOKEN_FIELDS) {
        const val = Number(usage[field]);
        if (isCount(val) && val > 0) {
          usageValues[field] = val;
          const src = usage.sources?.[field] || (usage.estimated ? 'estimated' : 'provider');
          if (src === 'provider') {
            this.state.reported[field] += val;
            this.state.byCategory[cat].reported[field] += val;
            this.state.byModel[mod].reported[field] += val;
            hasReported = true;
          } else {
            this.state.estimated[field] += val;
            this.state.byCategory[cat].estimated[field] += val;
            this.state.byModel[mod].estimated[field] += val;
            hasEstimated = true;
          }
        }
      }
      if (usage.incomplete) {
        usageSource = 'partial';
        this.state.unknownUsageRequests++;
        this.state.byCategory[cat].unknownUsageRequests++;
        this.state.byModel[mod].unknownUsageRequests++;
      } else if (hasEstimated && !hasReported) {
        usageSource = 'estimated';
      } else if (hasReported && hasEstimated) {
        usageSource = 'partial';
      } else {
        usageSource = 'provider';
      }
    } else {
      usageSource = 'unknown';
      this.state.unknownUsageRequests++;
      this.state.byCategory[cat].unknownUsageRequests++;
      this.state.byModel[mod].unknownUsageRequests++;
    }

    const record = {
      id,
      category: cat,
      inMatch: typeof inMatch === 'boolean' ? inMatch : true,
      gameId: gameId ? String(gameId) : null,
      model: mod,
      at,
      endedAt: Math.max(endedAt, at),
      status: normStatus,
      sent: true,
      usageSource,
      usage: usageValues,
      httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null,
      errorCode: typeof errorCode === 'string' && /^[A-Z_0-9]{1,48}$/.test(errorCode) ? errorCode : null,
    };

    this.state.recent.push(record);
    this.state.recent = this.state.recent.slice(-RECENT_LIMIT);
    try { this.persist(); } catch (_) {}
  }

  reset() {
    this.state = initial();
    try { this.persist(); } catch (_) {}
  }

  snapshot() {
    return structuredClone(this.state);
  }
}

class DeviceLedgerStore {
  constructor(filePath, { io = fs } = {}) {
    this.filePath = filePath;
    this.io = io;
    this.ledger = null;
  }

  read() {
    let chosen = null;
    for (const target of [this.filePath, `${this.filePath}.pending`]) {
      let raw;
      try {
        raw = this.io.readFileSync(target, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        throw failure();
      }
      let doc;
      try {
        if (raw.length > 5 * 1024 * 1024) throw failure();
        doc = JSON.parse(raw);
      } catch (_) {
        throw failure();
      }
      if (!doc || !valid(doc.state) || doc.checksum !== sha(JSON.stringify(doc.state))) {
        throw failure();
      }
      if (!chosen || doc.state.revision > chosen.revision) {
        chosen = doc.state;
      }
    }
    return chosen;
  }

  write(state) {
    const pending = `${this.filePath}.pending`;
    let fd;
    try {
      this.io.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fd = this.io.openSync(pending, 'w', 0o600);
      this.io.writeFileSync(fd, JSON.stringify({ state, checksum: sha(JSON.stringify(state)) }));
      this.io.fsyncSync(fd);
      this.io.closeSync(fd);
      fd = undefined;
      this.io.renameSync(pending, this.filePath);
    } catch (_) {
      throw failure();
    } finally {
      if (fd !== undefined) {
        try { this.io.closeSync(fd); } catch (_) {}
      }
    }
  }

  getLedger() {
    if (!this.ledger) {
      const saved = this.read();
      this.ledger = new DeviceUsageLedger(saved || initial(), state => this.write(state));
    }
    return this.ledger;
  }
}

function accountingForDevice(deviceLedger, { category = 'decision', model = 'unknown', inMatch = null, gameId = null, limit = 0 } = {}) {
  return {
    begin(meta = {}) {
      return deviceLedger.begin({
        category: meta.category || category,
        model: meta.model || model,
        inMatch: meta.inMatch ?? inMatch,
        gameId: meta.gameId || gameId,
        limit,
        ...meta,
      });
    },
    sent(id) {
      deviceLedger.sent(id);
    },
    settle(id, result) {
      deviceLedger.settle(id, result);
    },
  };
}

module.exports = {
  DeviceUsageLedger,
  DeviceLedgerStore,
  accountingForDevice,
  CATEGORIES,
  initial,
  valid,
  RECENT_LIMIT,
  failure,
};
