'use strict';
// Display-only, owner-scoped copies. Never rewrite coaching, game facts or paid task records.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { tmpPathFor } = require('../platform/persistence/tmp-files');
const MAX_TEXT = 32000, VERSION = 'review-display-v1';
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
const hashOk = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function sourceHash(review) {
  if (review?.status !== 'done' || !['ai', 'rule'].includes(review.mode) || typeof review.text !== 'string' || !review.text.trim()
    || review.text.length > MAX_TEXT || !Number.isInteger(review.seat) || !Number.isFinite(review.at)) throw fail(409, 'REVIEW_DISPLAY_NOT_READY');
  return crypto.createHash('sha256').update(JSON.stringify([review.mode, review.seat, review.at, review.contentLocale || 'zh-CN', review.text])).digest('hex');
}
function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT
    || /\p{Script=Han}|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw fail(400, 'REVIEW_DISPLAY_TEXT_INVALID');
  return text;
}
function normalize(record) {
  if (!record || Array.isArray(record) || record.targetLocale !== 'en-US' || !hashOk(record.sourceHash)
    || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.editedByUser !== true
    || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) throw fail(400, 'REVIEW_DISPLAY_RECORD_INVALID');
  return { targetLocale: 'en-US', sourceHash: record.sourceHash, text: validText(record.text), revision: record.revision,
    editedByUser: true, translatorVersion: VERSION, updatedAt: record.updatedAt };
}
function snapshot(review, record = null) {
  const hash = sourceHash(review);
  return { sourceHash: hash, targetLocale: 'en-US', translation: record,
    status: !record ? 'missing' : record.sourceHash === hash ? 'current' : 'stale' };
}
function check(review, record, request) {
  const current = snapshot(review, record);
  if (request.targetLocale !== 'en-US' || !hashOk(request.sourceHash) || !Number.isSafeInteger(request.expectedRevision)
    || request.expectedRevision < 0 || request.expectedRevision >= Number.MAX_SAFE_INTEGER) throw fail(400, 'REVIEW_DISPLAY_REQUEST_INVALID');
  if (request.sourceHash !== current.sourceHash) throw fail(409, 'REVIEW_DISPLAY_SOURCE_CHANGED');
  if (request.expectedRevision !== (record?.revision || 0)) throw fail(409, 'REVIEW_DISPLAY_CHANGED');
  return current;
}
function apply(review, record) {
  if (!review || review.status !== 'done') return review;
  const copy = record || (review.displayCopy ? normalize(review.displayCopy) : null);
  return { ...review, displayCopy: copy, displayCopyStatus: snapshot(review, copy).status };
}
class ReviewDisplayStore {
  constructor(root) { this.root = root; this.queues = new Map(); }
  file(pid, gid) {
    if (!/^[a-f0-9-]{36}$/i.test(pid) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(gid)) throw fail(400, 'REVIEW_DISPLAY_REQUEST_INVALID');
    return path.join(this.root, pid, 'review-displays', gid + '.json');
  }
  get(pid, gid) {
    try {
      const file = this.file(pid, gid);
      if (fs.statSync(file).size > 256 * 1024) throw Error('Too large');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc.schemaVersion !== 1 || doc.profileId !== pid || doc.gameId !== gid) throw Error('Wrong owner');
      return normalize(doc.record);
    } catch (error) { if (error.code === 'ENOENT') return null; if (error.errorCode === 'REVIEW_DISPLAY_REQUEST_INVALID') throw error;
      throw fail(503, 'REVIEW_DISPLAY_STORAGE_FAILED'); }
  }
  async put(pid, gid, resolve, request) {
    const file = this.file(pid, gid), prior = this.queues.get(file) || Promise.resolve();
    const job = prior.catch(() => {}).then(async () => {
      const review = resolve(), record = this.get(pid, gid) || review.displayCopy || null;
      const before = check(review, record, request), next = normalize({ targetLocale: 'en-US', sourceHash: before.sourceHash,
        text: request.text, revision: (record?.revision || 0) + 1, editedByUser: true, updatedAt: new Date().toISOString() });
      const tmp = tmpPathFor(file);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({ schemaVersion: 1, profileId: pid, gameId: gid, record: next }));
        if (sourceHash(resolve()) !== before.sourceHash) throw fail(409, 'REVIEW_DISPLAY_SOURCE_CHANGED');
        await fs.promises.rename(tmp, file);
      } finally { await fs.promises.unlink(tmp).catch(() => {}); }
      return snapshot(review, next);
    });
    this.queues.set(file, job);
    try { return await job; } finally { if (this.queues.get(file) === job) this.queues.delete(file); }
  }
}
module.exports = { MAX_TEXT, VERSION, fail, sourceHash, validText, normalize, snapshot, check, apply, ReviewDisplayStore };
