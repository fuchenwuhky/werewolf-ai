/**
 * @file 决策 journal 的**中性合同**：摘要、失败码、兼容合同与键构造。
 *
 * ## 为什么单独成层（R1-05）
 * 引擎需要"决策历史"（`engine/game/decision-history.js`），而决策历史需要
 * journal 的摘要与合同工具。这些工具过去长在 `ai/context/journal.js` 里，
 * 于是引擎只能经根级中转模块去拿 —— 形成"引擎反向依赖 AI"，违反 PLN §4／GOV §6.5。
 *
 * 本模块把**纯合同**（无 IO、无 AI 依赖）下沉到平台层：
 *   · 平台层不依赖 AI／引擎／前端（`canonical` 也已下沉到 `platform/hash/`）；
 *   · `ai/context/journal.js` 继续对外导出同样的名字（公开 API 不变）；
 *   · 引擎改为依赖本模块，依赖方向变为 `platform ← engine`，合法。
 *
 * ## 语义必须逐条等价
 * 摘要算法、失败码文案与字段、兼容合同字段、键构造规则**一律照搬**，
 * 由 `artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs` 的金标准逐条比对。
 */
'use strict';
const crypto = require('crypto');
const { canonical } = require('../hash/canonical');

/** Legacy key family, not an invalidation switch. Paid history must retain its keys. */
const PROMPT_VERSION = 'p1';
const CONTRACT_VERSION = 'decision-2026-10-03-1';

/**
 * 内容摘要：先做键序规范化再 sha256。
 *
 * 注意：`digest(undefined)` 会抛（`JSON.stringify(undefined)` 不是字符串）——这是既有行为，
 * 金标准已记录，本次下沉**不改**。
 *
 * @param {*} value 任意可序列化值
 * @returns {string} 十六进制摘要
 */
const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

/**
 * 构造 journal 失败对象（带失败码与"致命/本地/不可重试"语义）。
 *
 * @param {string} [code] 失败码
 * @returns {Error} 带 code／fatal／local／kind／retryable 的错误
 */
function failure(code = 'JOURNAL_STORAGE_UNAVAILABLE') {
  return Object.assign(new Error(code === 'JOURNAL_LEGACY_UNVERIFIED'
    ? 'This legacy reply has no acceptance proof and its prompt cannot be verified. Recovery is paused; no replacement model request was sent.'
    : code === 'JOURNAL_CORRUPT'
      ? 'The private decision journal contains an incomplete or damaged record. Recovery is paused; no replacement model request was sent.'
    : code === 'JOURNAL_HISTORY_CONFLICT'
      ? 'The sealed decision does not match this game, request or rule version. Recovery is paused; no replacement model request was sent.'
      : 'The private decision journal could not be read or saved. Recovery is paused to avoid repeating a paid request.'),
  { code, fatal: true, local: true, kind: 'storage', retryable: false });
}

/**
 * 兼容合同：判定"这条已封存记录是否仍适用于当前对局／请求／规则版本"。
 *
 * @param {object} game 对局（读取 contentLocale／rulesetId／rulesetVersion／rulesDigest）
 * @param {string} promptHash 提示词哈希
 * @param {object|null} [schema] 输出 schema（参与 schemaHash）
 * @param {string} [snapshot] 快照来源（默认与 promptHash 相同）
 * @returns {object} 兼容合同
 */
function contractOf(game, promptHash, schema = null, snapshot = promptHash) {
  return { version: CONTRACT_VERSION, promptHash, schemaHash: digest(schema), snapshotHash: digest(snapshot),
    contentLocale: game.contentLocale || 'zh-CN', rulesetId: game.rulesetId || 'legacy-1.5.2',
    rulesetVersion: game.rulesetVersion || '1', rulesDigest: game.rulesDigest || null };
}

/**
 * 已接受记录的键（按决策点稳定构造）。
 *
 * @param {{gameId: string, day: number, phase: string, seat: number, task: string, ordinal: number, contentLocale?: string}} point 决策点
 * @returns {string} accepted 键
 */
function acceptedKeyOf(point) {
  return 'accepted.' + digest({ family: 'accepted-1', gameId: point.gameId, day: point.day, phase: point.phase,
    seat: point.seat, task: point.task, ordinal: point.ordinal, contentLocale: point.contentLocale || 'zh-CN' }).slice(0, 32);
}

/**
 * 候选记录的键（同一决策点的不同问法）。
 *
 * @param {object} point 决策点
 * @param {string} [variant] 变体标识（通常是重试说明）
 * @returns {string} candidate 键
 */
function candidateKeyOf(point, variant = '') {
  return 'candidate.' + digest([acceptedKeyOf(point), variant]).slice(0, 32);
}

/**
 * sha1（用于与旧格式对照，不用于安全用途）。
 *
 * @param {string} s 输入字符串
 * @returns {string} 十六进制 sha1
 */
function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

module.exports = { PROMPT_VERSION, CONTRACT_VERSION, digest, failure, contractOf, acceptedKeyOf, candidateKeyOf, sha1 };
