'use strict';
// Device-private paid review intents/results. Reads never dispatch a model or repair a file.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 256 * 1024;
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
function sourceHash(game, events = game.events) {
  const frame = { id: game.id, contentLocale: game.contentLocale || 'zh-CN', finished: game.finished,
    day: game.day, phase: game.phase, winner: game.winner, winReason: game.winReason || '', board: game.board,
    rules: game.rules, crush: game.crush || {}, players: (game.players || []).map(p => ({ seat: p.seat, name: p.name,
      englishName: p.englishName, role: p.role, isHuman: !!p.isHuman, alive: !!p.alive,
      deathDay: p.deathDay, deathCause: p.deathCause })), events };
  return crypto.createHash('sha256').update(JSON.stringify(canonical(frame))).digest('hex');
}
function reviewCopy(review) {
  if (!review || !['done', 'error'].includes(review.status) || typeof review.text !== 'string' || review.text.length > 32000) {
    throw fail(503, 'REVIEW_JOB_CORRUPT');
  }
  if (!Number.isInteger(review.seat) || review.seat < 1 || review.seat > 128 || !Number.isFinite(review.at)
    || !['zh-CN', 'en-US'].includes(review.contentLocale) || review.status === 'done' && !['ai', 'rule'].includes(review.mode)
    || review.ms !== undefined && (!Number.isFinite(review.ms) || review.ms < 0)
    || review.fallbackReason != null && (typeof review.fallbackReason !== 'string' || review.fallbackReason.length > 32000)
    || review.fallbackReasonCode != null && !['mock', 'provider'].includes(review.fallbackReasonCode)) throw fail(503, 'REVIEW_JOB_CORRUPT');
  const out = {};
  for (const key of ['status', 'mode', 'text', 'seat', 'at', 'ms', 'contentLocale', 'fallbackReason', 'fallbackReasonCode']) {
    if (review[key] !== undefined) out[key] = review[key];
  }
  out.displayTexts = null;
  if (review.displayTexts) {
    out.displayTexts = {};
    for (const locale of ['zh-CN', 'en-US']) if (typeof review.displayTexts[locale] === 'string' && review.displayTexts[locale].length <= 32000) out.displayTexts[locale] = review.displayTexts[locale];
  }
  if (review.displayCopy != null) out.displayCopy = require('./display-copy').normalize(review.displayCopy);
  return out;
}
function valid(record, gameId) {
  if (typeof gameId !== 'string' || !GAME.test(gameId) || record?.schemaVersion !== 1 || record.gameId !== gameId || !UUID.test(record.ownerProfileId || '')
    || !UUID.test(record.requestId || '') || !UUID.test(record.runtimeId || '') || !HASH.test(record.sourceHash || '')
    || !['running', 'done', 'error'].includes(record.status) || !Number.isSafeInteger(record.revision) || record.revision < 1
    || !Number.isInteger(record.seat) || record.seat < 1 || record.seat > 128 || !Number.isFinite(record.at)
    || !['zh-CN', 'en-US'].includes(record.contentLocale)) return false;
  if (record.priorRequests !== undefined && (!Array.isArray(record.priorRequests) || record.priorRequests.length > 1024
    || record.priorRequests.some(r => !UUID.test(r?.requestId || '') || !Number.isInteger(r.seat) || r.seat < 1 || r.seat > 128)
    || new Set(record.priorRequests.map(r => r.requestId)).size !== record.priorRequests.length
    || record.priorRequests.some(r => r.requestId === record.requestId))) return false;
  if (record.status !== 'running') {
    try {
      reviewCopy(record.review);
      if (record.review.status !== record.status || record.review.seat !== record.seat || record.review.contentLocale !== record.contentLocale) return false;
    } catch (_) { return false; }
  }
  return true;
}
class ReviewJobStore {
  constructor(root) { this.root = root; this.queues = new Map(); fs.mkdirSync(root, { recursive: true }); }
  file(gameId) {
    if (typeof gameId !== 'string' || !GAME.test(gameId)) throw fail(400, 'REVIEW_GAME_INVALID');
    return path.join(this.root, gameId + '.json');
  }
  read(gameId) {
    const file = this.file(gameId), copies = [];
    for (const target of [file, file + '.pending']) {
      try {
        const stat = fs.statSync(target);
        if (!stat.isFile() || stat.size > MAX_BYTES) throw fail(503, 'REVIEW_JOB_CORRUPT');
        const record = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (!valid(record, gameId)) throw fail(503, 'REVIEW_JOB_CORRUPT');
        copies.push(record);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw fail(503, e instanceof SyntaxError ? 'REVIEW_JOB_CORRUPT' : e.errorCode || 'REVIEW_JOB_UNAVAILABLE');
      }
    }
    // A newer fully flushed pending result is recoverable even if rename was interrupted.
    copies.sort((a, b) => b.revision - a.revision);
    if (copies.length > 1 && copies[0].revision === copies[1].revision && JSON.stringify(canonical(copies[0])) !== JSON.stringify(canonical(copies[1]))) throw fail(503, 'REVIEW_JOB_CORRUPT');
    return copies[0] || null;
  }
  async write(record) {
    if (!valid(record, record?.gameId)) throw fail(503, 'REVIEW_JOB_CORRUPT');
    const file = this.file(record.gameId), pending = file + '.pending', text = JSON.stringify(record);
    if (Buffer.byteLength(text) > MAX_BYTES) throw fail(503, 'REVIEW_JOB_CORRUPT');
    let handle;
    try {
      handle = await fs.promises.open(pending, 'w', 0o600);
      await handle.writeFile(text); await handle.sync(); await handle.close(); handle = null;
      await fs.promises.rename(pending, file);
    } catch (_) {
      if (handle) await handle.close().catch(() => {});
      // Do not erase uncertain writes or interpret a partial file as permission to call again.
      throw fail(503, 'REVIEW_JOB_UNAVAILABLE');
    }
  }
  serialize(gameId, operation) {
    this.file(gameId);
    const prior = this.queues.get(gameId) || Promise.resolve();
    const current = prior.catch(() => {}).then(operation); this.queues.set(gameId, current);
    return current.finally(() => { if (this.queues.get(gameId) === current) this.queues.delete(gameId); });
  }
}
module.exports = { ReviewJobStore, sourceHash, reviewCopy, fail, UUID };
