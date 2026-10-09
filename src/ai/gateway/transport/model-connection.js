/** Device-only connection evidence. Never trusts client status or stores credentials. */
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DEFAULT_CONFIG } = require('../../../platform/config/config');
const { tmpPathFor } = require('../../../platform/persistence/tmp-files');

function fingerprint(config) {
  // Include advanced settings and credential order: a success only certifies this exact configuration.
  const values = Object.keys(DEFAULT_CONFIG).sort().map(key => [key, config[key] ?? DEFAULT_CONFIG[key]]);
  return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function validRecord(value) {
  return value?.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(value.fingerprint)
    && Number.isSafeInteger(value.revision) && value.revision >= 1
    && ['unverified', 'verified', 'failed'].includes(value.status)
    && (value.status === 'unverified' || (Number.isSafeInteger(value.checkedAt) && value.checkedAt > 0
      && Number.isFinite(value.latencyMs) && value.latencyMs >= 0));
}
class ModelConnection {
  constructor(file, { io = fs, now = Date.now } = {}) {
    this.file = file; this.io = io; this.now = now; this.attempt = 0; this.dirty = false;
    try { const record = JSON.parse(io.readFileSync(file, 'utf8')); this.record = validRecord(record) ? record : null; }
    catch (_) { this.record = null; }
  }
  persist() {
    const temporary = tmpPathFor(this.file);
    try {
      this.io.writeFileSync(temporary, JSON.stringify(this.record), { mode: 0o600 });
      this.io.renameSync(temporary, this.file); this.dirty = false;
    } catch (_) {
      this.dirty = true;
      try { this.io.unlinkSync(temporary); } catch (_) { /* Only this write's temporary file. */ }
      throw Object.assign(new Error('Connection verification could not be saved'), { errorCode: 'CONFIG_VERIFICATION_STORAGE', code: 500 });
    }
  }
  sync(config) {
    const hash = fingerprint(config);
    if (this.record?.fingerprint !== hash) {
      this.record = { schemaVersion: 1, fingerprint: hash, revision: (this.record?.revision || 0) + 1, status: 'unverified' };
      this.attempt++;
      // Changed evidence is invalidated before it can be read or a new test starts.
      this.dirty = true; // Initial revisions must also survive restart for creation guards.
    }
    if (this.dirty) this.persist();
    return this.snapshot();
  }
  snapshot() {
    const r = this.record;
    return { status: this.dirty ? 'unverified' : r?.status || 'unverified', revision: r?.revision || 0,
      checkedAt: !this.dirty && r && r.status !== 'unverified' ? r.checkedAt : null,
      latencyMs: !this.dirty && r && r.status !== 'unverified' ? r.latencyMs : null };
  }
  begin(config) {
    this.sync(config);
    const token = { fingerprint: this.record.fingerprint, revision: this.record.revision, attempt: ++this.attempt };
    this.record = { schemaVersion: 1, fingerprint: token.fingerprint, revision: token.revision, status: 'unverified' };
    this.persist(); // A crash or failed test must not resurrect the previous green indicator.
    return token;
  }
  complete(token, current, result) {
    this.sync(current);
    if (token.attempt !== this.attempt || token.revision !== this.record.revision || token.fingerprint !== this.record.fingerprint) return null;
    this.record = { schemaVersion: 1, fingerprint: token.fingerprint, revision: token.revision,
      status: result.ok === true ? 'verified' : 'failed', checkedAt: this.now(),
      latencyMs: Math.max(0, Number(result.latencyMs) || 0) };
    try { this.persist(); }
    catch (e) { this.record.status = 'unverified'; throw e; }
    return this.snapshot();
  }
}
module.exports = { ModelConnection, fingerprint };
