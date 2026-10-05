'use strict';
// Display copies belong to the owner-private annotation document, never the game or AI memory.
const crypto = require('crypto');
const TARGET = 'en-US';
const VIEWER_SCOPE = 'owner-private';
const MAX_TEXT = 2000;
const VERSION = 'note-display-v1';
const fail = (code, errorCode) => Object.assign(new Error(errorCode), { code, errorCode });
const sourceHash = text => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
const validSeat = seat => /^[1-9][0-9]{0,2}$/.test(String(seat));

function validText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT
    || /\p{Script=Han}/u.test(text) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) {
    throw fail(400, 'NOTE_TRANSLATION_TEXT_INVALID');
  }
  return text;
}

function normalizeRecord(raw) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object'
    || raw.targetLocale !== TARGET || raw.viewerScope !== VIEWER_SCOPE
    || !/^[a-f0-9]{64}$/.test(raw.sourceHash || '')
    || !Number.isSafeInteger(raw.sourceRevision) || raw.sourceRevision < 0
    || !Number.isSafeInteger(raw.revision) || raw.revision < 1
    || typeof raw.editedByUser !== 'boolean'
    || typeof raw.translatorVersion !== 'string' || !/^[a-z0-9-]{1,64}$/.test(raw.translatorVersion)
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) {
    throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
  }
  return { targetLocale: TARGET, viewerScope: VIEWER_SCOPE, sourceHash: raw.sourceHash,
    sourceRevision: raw.sourceRevision, revision: raw.revision, text: validText(raw.text),
    editedByUser: raw.editedByUser, translatorVersion: raw.translatorVersion, updatedAt: raw.updatedAt };
}

function normalizeMap(raw) {
  if (raw === undefined) return {};
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || Object.keys(raw).length > 999) {
    throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
  }
  const out = {};
  for (const [seat, value] of Object.entries(raw)) {
    if (!validSeat(seat)) throw fail(400, 'NOTE_TRANSLATION_RECORD_INVALID');
    out[seat] = normalizeRecord(value);
  }
  return out;
}

function snapshot(doc, seat) {
  const sourceNote = doc.seats?.[seat]?.note || '';
  const translation = doc.noteTranslations?.[seat] || null;
  const hash = sourceHash(sourceNote);
  return { sourceNote, sourceHash: hash, sourceRevision: doc.revision,
    status: !translation ? 'missing' : translation.sourceHash === hash && sourceNote ? 'current' : 'stale',
    translation, targetLocale: TARGET, viewerScope: VIEWER_SCOPE };
}

function displayMap(doc) {
  const out = {};
  for (const seat of new Set([...Object.keys(doc.seats || {}), ...Object.keys(doc.noteTranslations || {})])) {
    out[seat] = snapshot(doc, seat);
  }
  return out;
}

function checkSnapshot(doc, seat, hash, revision) {
  if (!validSeat(seat) || !/^[a-f0-9]{64}$/.test(hash || '') || !Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw fail(400, 'NOTE_TRANSLATION_REQUEST_INVALID');
  }
  const current = snapshot(doc, seat);
  if (!current.sourceNote) throw fail(400, 'NOTE_TRANSLATION_SOURCE_EMPTY');
  if (current.sourceHash !== hash) throw fail(409, 'NOTE_TRANSLATION_SOURCE_CHANGED');
  if ((current.translation?.revision || 0) !== revision) throw fail(409, 'NOTE_TRANSLATION_CHANGED');
  return current;
}

module.exports = { TARGET, VIEWER_SCOPE, MAX_TEXT, VERSION, fail, sourceHash, validSeat, validText,
  normalizeRecord, normalizeMap, snapshot, displayMap, checkSnapshot };
