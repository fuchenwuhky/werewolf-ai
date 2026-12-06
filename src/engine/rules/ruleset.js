'use strict';
// R1-05：canonical 是纯函数且被平台层使用，已下沉到 platform/hash；本文件继续导出以兼容既有引用。
const { canonical } = require('../../platform/hash/canonical');
const crypto = require('node:crypto');

const CURRENT_RULESET = Object.freeze({ id: 'werewolf-2026-10-01', version: '1', boardVersion: '1' });
const LEGACY_RULESET = Object.freeze({ id: 'legacy-1.5.2', version: '1', boardVersion: 'legacy-1.5.2' });

// Stable across object insertion order and game ID remapping. Arrays keep their semantic order.

/** 保存对象是否带有任一规则版本字段 */
function hasSavedVersionField(saved) {
  if (!saved) return false;
  for (const k of ['rulesetId', 'rulesetVersion', 'boardVersion', 'rulesDigest']) {
    if (saved[k] !== undefined) return true;
  }
  return false;
}

/** 必填版本字段是否有缺失或空串 */
function hasMissingVersionField(saved) {
  for (const k of ['rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest']) {
    if (typeof saved[k] !== 'string' || !saved[k].trim()) return true;
  }
  return false;
}

/** 规则 ID 必须是已知版本 */
function assertSupportedRulesetId(saved) {
  if (saved?.rulesetId && ![CURRENT_RULESET.id, LEGACY_RULESET.id].includes(saved.rulesetId)) {
    throw new Error('尚不支持此规则版本：' + saved.rulesetId);
  }
}

/** 存档版本字段必须与恢复模式一致 */
function assertRulesetMatches(saved, spec) {
  if (saved?.rulesetId && saved.rulesetId !== spec.id) throw new Error('存档规则版本与恢复模式不一致');
  if (saved?.rulesetVersion && saved.rulesetVersion !== spec.version) throw new Error('尚不支持此规则版本');
  if (saved?.boardVersion && saved.boardVersion !== spec.boardVersion) throw new Error('尚不支持此板型版本');
}

/** 校验存档里的规则版本元数据是否受支持且与恢复模式一致 */
function assertRulesetCompatible(saved, spec) {
  assertSupportedRulesetId(saved);
  assertRulesetMatches(saved, spec);
}

/** 摘要不一致时拒绝恢复 */
function assertRulesetDigest(saved, digest) {
  if (saved?.rulesDigest && saved.rulesDigest !== digest) throw new Error('存档规则摘要不一致，无法按原规则恢复');
}

/** 组装当前规则版本元数据 */
function buildRulesetResult(saved, spec, boardId, digest) {
  return {
    rulesetId: spec.id,
    rulesetVersion: spec.version,
    boardId: saved?.boardId || boardId || 'custom',
    boardVersion: saved?.boardVersion || spec.boardVersion,
    rulesDigest: digest,
  };
}

/** 计算板子与规则的稳定摘要（与对象插入顺序和局 ID 无关） */
function rulesDigest(board, rules) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical({ board, rules }))).digest('hex');
}

/** 捕获/恢复规则版本元数据，并拒绝不完整或不兼容的存档 */
function captureRuleset(board, rules, { boardId, saved, legacy = false } = {}) {
  const spec = legacy ? LEGACY_RULESET : CURRENT_RULESET;
  if (hasSavedVersionField(saved) && hasMissingVersionField(saved)) {
    throw new Error('存档规则版本元数据不完整');
  }
  assertRulesetCompatible(saved, spec);
  const digest = rulesDigest(board, rules);
  assertRulesetDigest(saved, digest);
  return buildRulesetResult(saved, spec, boardId, digest);
}

module.exports = { CURRENT_RULESET, LEGACY_RULESET, canonical, rulesDigest, captureRuleset };
