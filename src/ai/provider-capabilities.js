/** In-memory, bounded evidence for one completion endpoint/model/configuration. */
'use strict';
const crypto = require('node:crypto');
const { fingerprint } = require('./gateway/model-connection');

const LEVELS = {
  stream: ['usage', 'plain', 'off'],
  structured: ['json_schema', 'json_object', 'off'],
  effort: ['supported', 'off'],
  maxTokensField: ['max_tokens', 'max_completion_tokens'],
};
class ProviderCapabilities {
  constructor({ limit = 256 } = {}) { this.limit = Math.max(1, limit); this.records = new Map(); }
  key(config, endpoint, model) {
    // Credentials affect access but are never retained in keys, records, logs or saves.
    const configuration = fingerprint({ ...config, baseUrl: endpoint, model });
    return crypto.createHash('sha256').update(JSON.stringify([
      'chat-completions', endpoint, model, configuration, config._capabilityRevision || 0,
    ])).digest('hex');
  }
  acquire(config, endpoint, model) {
    const key = this.key(config, endpoint, model);
    const record = this.records.get(key) || { stream: 'usage', structured: 'json_schema', effort: 'supported', maxTokensField: 'max_tokens' };
    if (!record.effort) record.effort = 'supported';
    if (!record.maxTokensField) record.maxTokensField = 'max_tokens';
    this.records.delete(key); this.records.set(key, record);
    while (this.records.size > this.limit) this.records.delete(this.records.keys().next().value);
    // Evicted/reset records are detached: a late response cannot change a newer generation.
    return record;
  }
  current(field, config, endpoint, model) {
    return this.records.get(this.key(config, endpoint, model))?.[field] || LEVELS[field][0];
  }
  downgrade(record, field, sentLevel) {
    const levels = LEVELS[field];
    const next = Math.min(levels.length - 1, levels.indexOf(sentLevel) + 1);
    // Parallel rejections of the SAME level advance once, never usage -> off by accident.
    record[field] = levels[Math.max(next, levels.indexOf(record[field]))];
    return record[field];
  }
  reset(field) {
    for (const [key, record] of this.records) this.records.set(key, { ...record, [field]: LEVELS[field][0] });
  }
}
module.exports = { ProviderCapabilities };
