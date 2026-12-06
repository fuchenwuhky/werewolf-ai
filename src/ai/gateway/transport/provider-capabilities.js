/** In-memory, bounded evidence for one completion endpoint/model/configuration. */
'use strict';
const crypto = require('node:crypto');
const { fingerprint } = require('./model-connection');

const LEVELS = {
  stream: ['usage', 'plain', 'off'],
  structured: ['json_schema', 'json_object', 'off'],
  effort: ['supported', 'off'],
  maxTokensField: ['max_tokens', 'max_completion_tokens'],
};
class ProviderCapabilities {
  /** 创建有界的能力证据表；limit 为最多保留的端点/模型组合数。 */
  constructor({ limit = 256 } = {}) { this.limit = Math.max(1, limit); this.records = new Map(); }
  /** 生成不含凭证的稳定 key；凭证只参与 fingerprint，不写入 key。 */
  key(config, endpoint, model) {
    // Credentials affect access but are never retained in keys, records, logs or saves.
    const configuration = fingerprint({ ...config, baseUrl: endpoint, model });
    return crypto.createHash('sha256').update(JSON.stringify([
      'chat-completions', endpoint, model, configuration, config._capabilityRevision || 0,
    ])).digest('hex');
  }
  /** 取得或创建记录并按 LRU 截断；被逐出的旧记录不会接收迟到响应。 */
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
  /** 读取字段当前等级；没有记录时返回该字段默认等级。 */
  current(field, config, endpoint, model) {
    return this.records.get(this.key(config, endpoint, model))?.[field] || LEVELS[field][0];
  }
  /** 把字段降一级；同一等级的并行拒绝只前进一次，避免误跳到 off。 */
  downgrade(record, field, sentLevel) {
    const levels = LEVELS[field];
    const next = Math.min(levels.length - 1, levels.indexOf(sentLevel) + 1);
    // Parallel rejections of the SAME level advance once, never usage -> off by accident.
    record[field] = levels[Math.max(next, levels.indexOf(record[field]))];
    return record[field];
  }
  /** 把指定字段重置为默认等级，保留其他字段与记录。 */
  reset(field) {
    for (const [key, record] of this.records) this.records.set(key, { ...record, [field]: LEVELS[field][0] });
  }
}
module.exports = { ProviderCapabilities };
