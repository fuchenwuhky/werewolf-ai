'use strict';
const crypto = require('crypto');

const NAME_MAX = 20;
const BIO_MAX = 100;
const bad = message => { throw Object.assign(new Error(message), { code: 400 }); };
const hashSource = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function englishText(value, max, field) {
  if (typeof value !== 'string') bad(`${field} must be a string`);
  const text = value.trim();
  if ([...text].length > max) bad(`${field} is too long (maximum ${max} characters)`);
  if (/\p{Script=Han}|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    bad(`${field} must not contain Chinese text or control characters`);
  }
  return text;
}

function englishName(value = '') { return englishText(value, NAME_MAX, 'englishName'); }

/** A manually confirmed display copy, independent of the original biography. */
function makeEnglishBio(value, sourceBio, previous) {
  const text = englishText(value, BIO_MAX, 'englishBio');
  if (!text) return null;
  const revision = (Number.isSafeInteger(previous?.revision) ? previous.revision : 0) + 1;
  if (!Number.isSafeInteger(revision)) bad('englishBio revision exhausted');
  return { text, sourceBio, sourceHash: hashSource(sourceBio),
    revision, editedByUser: true };
}

/** Import/export validates provenance before writes and projects only supported fields. */
function normalizeEnglishBio(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) bad('englishBio must be a display-copy record');
  const text = englishText(value.text, BIO_MAX, 'englishBio.text');
  if (!text) bad('englishBio.text must not be empty');
  if (typeof value.sourceBio !== 'string' || [...value.sourceBio].length > BIO_MAX) bad('Invalid englishBio.sourceBio');
  if (value.sourceHash !== hashSource(value.sourceBio)) bad('englishBio source hash does not match');
  if (!Number.isSafeInteger(value.revision) || value.revision < 1 || value.editedByUser !== true) bad('Invalid englishBio provenance');
  return { text, sourceBio: value.sourceBio, sourceHash: value.sourceHash, revision: value.revision, editedByUser: true };
}

module.exports = { englishName, makeEnglishBio, normalizeEnglishBio, hashSource };
