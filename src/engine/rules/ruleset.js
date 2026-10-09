'use strict';
const crypto = require('node:crypto');

const CURRENT_RULESET = Object.freeze({ id: 'werewolf-2026-10-01', version: '1', boardVersion: '1' });
const LEGACY_RULESET = Object.freeze({ id: 'legacy-1.5.2', version: '1', boardVersion: 'legacy-1.5.2' });

// Stable across object insertion order and game ID remapping. Arrays keep their semantic order.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  }
  return value;
}

function rulesDigest(board, rules) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical({ board, rules }))).digest('hex');
}

function captureRuleset(board, rules, { boardId, saved, legacy = false } = {}) {
  const spec = legacy ? LEGACY_RULESET : CURRENT_RULESET;
  const versioned = saved && ['rulesetId', 'rulesetVersion', 'boardVersion', 'rulesDigest'].some(k => saved[k] !== undefined);
  if (versioned && ['rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest']
    .some(k => typeof saved[k] !== 'string' || !saved[k].trim())) {
    throw new Error('存档规则版本元数据不完整');
  }
  if (saved?.rulesetId && ![CURRENT_RULESET.id, LEGACY_RULESET.id].includes(saved.rulesetId)) {
    throw new Error('尚不支持此规则版本：' + saved.rulesetId);
  }
  if (saved?.rulesetId && saved.rulesetId !== spec.id) throw new Error('存档规则版本与恢复模式不一致');
  if (saved?.rulesetVersion && saved.rulesetVersion !== spec.version) throw new Error('尚不支持此规则版本');
  if (saved?.boardVersion && saved.boardVersion !== spec.boardVersion) throw new Error('尚不支持此板型版本');
  const digest = rulesDigest(board, rules);
  if (saved?.rulesDigest && saved.rulesDigest !== digest) throw new Error('存档规则摘要不一致，无法按原规则恢复');
  return {
    rulesetId: spec.id,
    rulesetVersion: spec.version,
    boardId: saved?.boardId || boardId || 'custom',
    boardVersion: saved?.boardVersion || spec.boardVersion,
    rulesDigest: digest,
  };
}

module.exports = { CURRENT_RULESET, LEGACY_RULESET, canonical, rulesDigest, captureRuleset };
