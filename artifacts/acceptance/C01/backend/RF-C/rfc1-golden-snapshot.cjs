// RF-C1 金标准快照（**改前**运行，改后逐条比对）
//
// 依 DEC-20261008-005 §2 第 3 项：先用当前实现取"输入 → 输出"金标准，再移动代码，最后逐条比对。
// 覆盖：摘要（digest）、兼容合同（contractOf）、acceptedKey／candidateKey／keyOf、
// 失败代码（failure）、完整性校验（intact），以及**真实 journal 往返**（seal → accepted 命中 → 载荷一致）。
//
// 运行：node artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs [--out <file>]
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const J = require(path.join(ROOT, 'src/ai/context/journal.js'));

/**
 * 跑一个可能抛错的调用，如实记录结果：命中／未命中／抛出的失败码。
 *
 * @param {Function} fn 待执行调用
 * @returns {{found?: boolean, errorCode?: string}} 结果摘要
 */
function probe(fn) {
  try {
    const hit = fn();
    return { found: !!hit };
  } catch (e) {
    return { errorCode: e && e.code };
  }
}

/** 收集全部纯函数输出（键序无关，便于稳定比对） */
function pureSnapshot() {
  const inputs = [
    { b: 1, a: 2 },
    { a: 2, b: 1 },
    [1, { z: 1, a: [2, 3] }],
    null, undefined, 0, -0, 1.5, 'x', '', true, false,
    { nested: { deep: { c: 3, a: 1, b: 2 } } },
    { arr: [{ y: 2, x: 1 }, 'z'] },
  ];
  // 注意：`digest(undefined)` 会抛（JSON.stringify(undefined) 不是字符串）——
  // 这是**既有行为**，金标准要如实记录，而不是让快照崩掉。
  const digests = inputs.map((v) => {
    try { return { ok: true, value: J.digest(v) }; } catch (e) { return { ok: false, error: e.code || e.name }; }
  });
  const codes = ['JOURNAL_STORAGE_UNAVAILABLE', 'JOURNAL_LEGACY_UNVERIFIED', 'JOURNAL_CORRUPT', 'JOURNAL_HISTORY_CONFLICT', 'SOMETHING_ELSE'];
  const failures = codes.map((c) => {
    const f = J.failure(c);
    return { code: c, message: f.message, fatal: f.fatal, local: f.local, kind: f.kind, retryable: f.retryable, name: f.name };
  });
  const games = [
    { contentLocale: 'zh-CN', rulesetId: 'r1', rulesetVersion: '2', rulesDigest: 'abc' },
    { contentLocale: 'en-US' },
    {},
  ];
  const contracts = games.map((g) => J.contractOf(g, 'ph', null, 'snap'));
  const contractsWithSchema = games.map((g) => J.contractOf(g, 'ph', { s: 1 }, { t: 2 }));
  const point = { gameId: 'g1', day: 2, phase: 'day', seat: 3, task: 'speak', ordinal: 1, contentLocale: 'zh-CN' };
  const keys = {
    accepted: J.acceptedKeyOf(point),
    acceptedNoLocale: J.acceptedKeyOf({ ...point, contentLocale: undefined }),
    candidate: J.candidateKeyOf(point),
    candidateVariant: J.candidateKeyOf(point, 'retry-note'),
    keyOf: J.keyOf({ gameId: 'g1', day: 2, phase: 'day', seq: 9, seat: 3, task: 'speak', variant: '', contentLocale: 'zh-CN' }),
    sha1: J.sha1('hello'),
  };
  // 注：`intact` 是模块内部函数（未导出），其效果由下面的 journal 往返用"损坏文件"覆盖。
  return { digests, failures, contracts, contractsWithSchema, keys };
}

/** 真实 journal 往返：seal → accepted 命中；损坏文件 → 失败码 */
function journalRoundTrip() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ww-rfc1-'));
  const out = { steps: [] };
  try {
    const store = new J.DecisionJournal(dir, { enabled: true });
    const game = { contentLocale: 'zh-CN', rulesetId: 'r1', rulesetVersion: '2', rulesDigest: 'd' };
    const point = { gameId: 'g1', day: 1, phase: 'night', seat: 2, task: 'kill', ordinal: 1, contentLocale: 'zh-CN' };
    const requestHash = J.digest({ task: 'kill', seat: 2 });
    const compatibility = J.contractOf(game, '', null, requestHash);
    const payload = { choice: 5, why: '理由' };
    store.seal('g1', point, {
      value: payload, requestHash, compatibility,
      trace: [{ type: 'ai_thinking', actor: 2, visibleTo: [2], data: {}, text: 't', ts: 123 }],
      agentState: { turns: 1, lastReasoning: 'r', lightDays: [] },
      usage: { promptTokens: 10, cachedTokens: 2, completionTokens: 3 },
    });
    out.steps.push({ step: 'seal', ok: true });
    const hit = store.accepted('g1', point, requestHash, compatibility);
    out.steps.push({
      step: 'accepted-hit',
      found: !!hit,
      payload: hit && hit.payload,
      usage: hit && hit.usage,
      traceTs: hit && hit.meta.trace.map((t) => t.ts),
      agentStateTurns: hit && hit.meta.agentState && hit.meta.agentState.turns,
    });
    // 请求哈希不同 → 既有行为是**抛 JOURNAL_HISTORY_CONFLICT**（fail-closed，不是当 miss）
    out.steps.push({ step: 'different-request-hash', ...probe(() => store.accepted('g1', point, J.digest({ task: 'other' }), compatibility)) });
    // 兼容合同不同 → 同样必须 fail-closed
    out.steps.push({ step: 'different-contract', ...probe(() => store.accepted('g1', point, requestHash, { ...compatibility, version: 'other' })) });

    // 损坏记录 → failure 码
    const file = path.join(dir, 'g1.jsonl');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, `${original}{ not json\n`, 'utf8');
    let code = null;
    try { store.accepted('g1', point, requestHash, compatibility); } catch (e) { code = e.code; }
    out.steps.push({ step: 'corrupt-file', errorCode: code });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return out;
}

const snapshot = {
  generatedBy: 'artifacts/acceptance/C01/backend/RF-C/rfc1-golden-snapshot.cjs',
  note: 'RF-C1 金标准：改动前后必须逐条一致（DEC-20261008-005 §2 第 3 项）',
  pure: pureSnapshot(),
  journal: journalRoundTrip(),
};

const outIdx = process.argv.indexOf('--out');
const outFile = outIdx >= 0 ? process.argv[outIdx + 1] : path.join(__dirname, 'rfc1-golden.json');
fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2) + '\n');
console.log('金标准已写：' + path.basename(outFile));
console.log(`  纯函数：${snapshot.pure.digests.length} 个摘要 / ${snapshot.pure.failures.length} 个失败码 / ${snapshot.pure.contracts.length} 份合同 / 键与完整性各若干`);
console.log(`  journal 往返步骤：${snapshot.journal.steps.length}`);
for (const s of snapshot.journal.steps) console.log('    ' + JSON.stringify(s).slice(0, 130));
