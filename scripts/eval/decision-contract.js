#!/usr/bin/env node
/** Fixed-snapshot structural checks, not a claim about a real model's speech quality. No network. */
'use strict';
const { Game } = require('../../src/engine/game/game');
const E = require('../../src/ai/agent/decision/decision-evidence');
const context = require('../../src/ai/context/context');
const { schemaFor } = require('../../src/ai/agent/prompts/schemas');
/** 空日志函数 */
const noop = () => {};
const log = { debug: noop, info: noop, warn: noop, error: noop };
const CASE_NAMES = ['campaign-position2', 'campaign-restart', 'day-position2', 'sheriff-pk', 'exile-pk', 'lastwords', 'no-evidence', 'long-history'];

/** 构造单个决策合同测试对局 */
function createCaseGame(name, contentLocale) {
  const g = new Game({
    id: `contract-${name}-${contentLocale}`,
    board: { wolf: 1, seer: 1, villager: 4 },
    players: Array.from(
      { length: 6 },
      // 生成默认玩家名
      (_, i) => ({ name: `P${i + 1}` })),
    logger: log,
    contentLocale,
    seed: 9,
  });
  g.players.forEach(
    // 分配固定测试角色：1狼2预言家其余平民
    (p, i) => { p.role = i === 0 ? 'wolf' : i === 1 ? 'seer' : 'villager'; });
  g.day = 1;
  g.phase = 'sheriff';
  return g;
}

/** 注入非空证据场景的基础事件 */
function seedBaseEvidence(g, contentLocale) {
  g.phase = 'night';
  g.emit('seer_check', { actor: 2, visibleTo: [2], data: { target: 4, isWolf: false } });
  g.phase = 'sheriff';
  g.emit('speech', { actor: 1, data: { context: 'sheriff', text: contentLocale === 'en-US' ? 'I claim to be a Seer.' : '我是预言家。' } });
  g.emit('claim', { actor: 1, data: { kind: 'seer', subject: 0, value: 'self', verifiedBy: null } });
}

/** 配置平票 PK 场景 */
function configurePkScenario(g, name, req, expected) {
  const isSheriff = name === 'sheriff-pk';
  g.phase = isSheriff ? 'sheriff' : 'pk';
  g.emit('system', { visibleTo: 'all', data: { code: isSheriff ? 'sheriff_tie' : 'exile_tie' } });
  g.emit('speech', { actor: 3, data: { context: 'pk', text: 'PK_STATEMENT' } });
  Object.assign(req, {
    task: isSheriff ? 'sheriff_speech' : 'pk_speech',
    speechRound: isSheriff ? 'sheriff_pk' : 'exile_pk',
    canWithdraw: false,
    speechOrder: [3, 2],
  });
  expected.said = [3];
  expected.waiting = [];
}

/** 按场景名配置阶段、请求与期望状态 */
function configureCaseScenario(g, name, req, expected) {
  if (name === 'campaign-restart') {
    g.emit('phase', { data: { code: 'sheriff' } });
    expected.said = [];
    expected.waiting = [1, 3];
    return;
  }
  if (name === 'day-position2') {
    g.phase = 'speech';
    g.emit('phase', { data: { code: 'speech' } });
    g.emit('speech', { actor: 1, data: { context: 'day', text: 'CURRENT_STATEMENT' } });
    Object.assign(req, { task: 'speech', speechRound: 'day' });
    return;
  }
  if (name === 'sheriff-pk' || name === 'exile-pk') { configurePkScenario(g, name, req, expected); return; }
  if (name === 'lastwords') {
    g.player(2).alive = false;
    g.phase = 'dawn';
    Object.assign(req, { task: 'lastwords', speechOrder: [] });
    expected.said = [];
    expected.waiting = [];
    return;
  }
  if (name === 'no-evidence') { expected.said = []; expected.waiting = [1, 3]; }
}

/** 构造单个场景的固定快照夹具 */
function buildCaseFixture(name, contentLocale) {
  const g = createCaseGame(name, contentLocale);
  const req = { task: 'sheriff_speech', speechRound: 'campaign', canWithdraw: true, speechOrder: [1, 2, 3], candidates: [1, 3, 4, 5, 6] };
  const expected = { said: [1], waiting: [3] };
  if (name !== 'no-evidence') seedBaseEvidence(g, contentLocale);
  configureCaseScenario(g, name, req, expected);
  if (name === 'long-history') {
    for (let i = 0; i < 60; i++) g.emit('speech', { actor: 1, data: { context: 'sheriff', text: `HISTORY_${i}` } });
  }
  const hidden = g.emit('wolf_propose', { actor: 1, visibleTo: [1], data: { text: 'HIDDEN_SENTINEL' } });
  const noise = g.emit('ai_reasoning', { actor: 1, visibleTo: 'god', data: { text: 'REASONING_SENTINEL' } });
  const visibleEvents = structuredClone(g.visibleEvents(2, 0)), visibleUntilSeq = g.seq;
  const future = g.emit('speech', { actor: 3, data: { context: 'sheriff', text: 'FUTURE_SENTINEL' } });
  return {
    name: `${name}/${contentLocale}`,
    g,
    player: g.player(2),
    req,
    expected,
    state: { digests: new Map(), visibleEvents, visibleUntilSeq },
    invalidIds: [hidden.seq, noise.seq, future.seq],
  };
}

/** 生成覆盖中英文与各轮次的固定契约测试用例 */
function cases() {
  const out = [];
  for (const contentLocale of ['zh-CN', 'en-US']) {
    for (const name of CASE_NAMES) out.push(buildCaseFixture(name, contentLocale));
  }
  return out;
}

/** 评估单条契约夹具 */
function evaluateFixture(f) {
  const contract = E.build(f.g, f.player, f.req, f.state);
  const text = context.assemble(f.g, f.player, f.req, { ...f.state, decisionEvidence: contract }).text;
  const schema = schemaFor(f.req.task, f.req, { aliveSeats: f.g.aliveSeats(), seat: f.player.seat, decisionEvidence: contract }).json_schema.schema;
  const check = {
    round: JSON.stringify(contract.said) === JSON.stringify(f.expected.said) && JSON.stringify(contract.waiting) === JSON.stringify(f.expected.waiting),
    noLeak: !/HIDDEN_SENTINEL|REASONING_SENTINEL|FUTURE_SENTINEL/.test(text),
    missingRejected: !!E.validate({ text: 'Legacy-shaped fresh response.' }, contract),
    emptyAllowed: E.validate({ intent: 'question', evidenceIds: [] }, contract) === null,
    illegalRejected: f.invalidIds.every(
      // 非法/隐藏/未来 ID 必须全部被拒
      id => !!E.validate({ intent: 'report', evidenceIds: [id] }, contract)),
    strictFields: ['intent', 'evidenceIds'].every(
      // schema 必须要求返回 intent 与 evidenceIds
      key => schema.required.includes(key)),
    bounded: contract.records.length <= E.MAX_RECORDS,
  };
  return { name: f.name, pass: Object.values(check).every(Boolean), checks: check };
}

/** 批量运行决策证据契约评估 */
function evaluate(fixtures = cases()) {
  const results = fixtures.map(
    // 逐条评估夹具
    f => evaluateFixture(f));
  return {
    version: E.VERSION,
    mode: 'offline-structural',
    modelCalls: 0,
    pass: results.every(
      // 全部夹具通过才算整体通过
      r => r.pass),
    total: results.length,
    results,
  };
}
if (require.main === module) {
  const result = evaluate();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.pass ? 0 : 1;
}
module.exports = { cases, evaluate };
