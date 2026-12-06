'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Game } = require('../../../../src/engine/game/game');
const { mergeRules } = require('../../../../src/engine/rules/rules');
const { _internals, secretVote } = require('../../../../src/engine/phases/flow');
const { Api } = require('../../../../src/api');
const { rulesDigest } = require('../../../../src/engine/rules/ruleset');
const { taskInstruction, buildPersonalPrompt, buildCommonPrompt } = require('../../../../src/ai/agent/prompts/prompts');
const { privateLedger } = require('../../../../src/ai/context/context');
const { renderEvent } = require('../../../../src/engine/render/render');
const transfer = require('../../../../src/profiles/transfer/transfer');
const { makeDataDir, savesOf, terminateAfter } = require('../../../helpers/helpers-tmpdir');
const log = { debug() {}, info() {}, warn() {}, error() {} };

function game(extra = {}) {
  const board = { wolf: 1, hiddenwolf: 1, seer: 1, crow: 1, villager: 2 };
  const g = new Game({ id: 'ruleset-case', board, players: Array.from({ length: 6 }, (_, i) => ({ name: `P${i + 1}` })),
    logger: log, stepPauseMs: 0, ...extra });
  ['wolf', 'hiddenwolf', 'seer', 'crow', 'villager', 'villager'].forEach((r, i) => { g.player(i + 1).role = r; });
  g.started = true;
  return g;
}

function legacy(g) {
  const doc = JSON.parse(JSON.stringify(g.toJSON()));
  for (const k of ['rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest']) delete doc[k];
  for (const k of ['hiddenWolfTakeover', 'crowVoteBonus', 'crowNoRepeat']) delete doc.rules[k];
  doc.rules.revealOnDeath = true;
  return Game.fromJSON(doc, { logger: log, stepPauseMs: 0 });
}

test('新局采用暗牌；普通死亡在玩家视图中不提前揭示身份', async () => {
  const g = game();
  assert.equal(g.rules.revealOnDeath, false);
  await _internals.settleDeath(g, 5, 'poison');
  assert.equal(g.player(5).revealed, false);
  assert.equal(g.visibleEvents(3).some(e => e.type === 'role_reveal' && e.actor === 5), false);
  const api = Object.create(Api.prototype);
  api.games = new Map();
  const view = api.buildView({ game: g, tokens: {}, mock: true }, 3, 0);
  assert.equal(view.players.find(p => p.seat === 5).role, undefined);
  g.finish();
  assert.equal(g.player(5).revealed, true, '终局仍公开全部身份');
});

test('旧存档缺少规则版本时保留翻牌、半票和无接刀行为', () => {
  const g = legacy(game());
  g.player(1).alive = false;
  assert.equal(g.rulesetId, 'legacy-1.5.2');
  assert.equal(g.rules.revealOnDeath, true);
  assert.equal(g.rules.crowVoteBonus, 0.5);
  assert.equal(g.rules.crowNoRepeat, false);
  assert.deepEqual(g.nightWolves(), []);
  const restored = Game.fromJSON(g.toJSON(), { logger: log });
  assert.equal(restored.rulesetId, g.rulesetId);
  assert.equal(restored.rules.crowVoteBonus, 0.5);
});

test('新局隐狼只在其他狼人全部出局后接刀，恢复后仍可执行夜刀', async () => {
  const g = game();
  assert.deepEqual(g.nightWolves().map(p => p.seat), [1]);
  g.player(1).alive = false;
  assert.deepEqual(g.nightWolves().map(p => p.seat), [2]);
  g.markAnchor('night');
  const restored = Game.fromJSON(g._anchor, { logger: log, stepPauseMs: 0 });
  assert.deepEqual(restored.nightWolves().map(p => p.seat), [2]);
  restored.night = { wolfKill: 0 };
  restored.ask = async (seat, req) => {
    assert.equal(seat, 2);
    assert.equal(req.task, 'wolf_kill');
    return { target: 5 };
  };
  await _internals.wolfStep(restored);
  assert.equal(restored.night.wolfKill, 5);
  assert.equal(restored.visibleEvents(3).some(e => e.type === 'wolf_kill'), false);
});

test('隐狼不能在尚未接刀时看见或操作狼聊', () => {
  const g = game();
  g.player(2).isHuman = true;
  g.wolfTalk = { active: true, round: 1, rounds: 2, queue: [] };
  const api = Object.create(Api.prototype);
  api.games = new Map();
  const entry = { game: g, tokens: { player: 'local-test-token' }, mock: true };
  assert.equal(api.buildView(entry, 2, 0).wolfTalk, null);
  let response;
  api.json = (_res, status, body) => { response = { status, body }; };
  api.wolfTalk({}, entry, { token: entry.tokens.player, kind: 'say', text: 'Forbidden message' });
  assert.equal(response.status, 403);
  assert.deepEqual(g.wolfTalk.queue, []);
});

test('乌鸦新局加一票、旧局仍加半票，竞选票不加成', async () => {
  for (const [g, bonus] of [[game(), 1], [legacy(game()), 0.5]]) {
    g.activeCurse = [5];
    g.ask = async () => ({ target: 5 });
    const args = { voters: [3, 4, 6], candidates: [5, 6], allowNone: true };
    const r = await secretVote(g, { ...args, task: 'vote' });
    assert.equal(r.tally[5], 3 + bonus);
    const election = await secretVote(g, { ...args, task: 'sheriff_vote' });
    assert.equal(election.tally[5], 3);
  }
});

test('乌鸦不可连续同目标：按座位记录，跨存档恢复仍生效', async () => {
  const g = game();
  let requested;
  g.night = { curses: [] };
  g.ask = async (_seat, req) => { requested = req; return { target: req.candidates[0] }; };
  await _internals.crowStep(g);
  const target = g.night.curses[0].target;
  g.markAnchor('night');
  const restored = Game.fromJSON(g._anchor, { logger: log });
  restored.night = { curses: [] };
  restored.ask = g.ask;
  await _internals.crowStep(restored);
  assert.equal(requested.candidates.includes(target), false);
  assert.notEqual(restored.night.curses[0].target, target);
  const old = legacy(game());
  old.night = { curses: [] };
  old.lastCurseMap = { 4: target };
  old.ask = g.ask;
  await _internals.crowStep(old);
  assert.equal(requested.candidates.includes(target), true, '旧版仍允许连续诅咒');
});

test('规则合并不修改调用方对象，复用同一份配置不丢遗言设置', () => {
  const input = { lastWords: { exiled: false }, revealOnDeath: true };
  const saved = JSON.stringify(input);
  assert.equal(mergeRules(input).lastWords.exiled, false);
  assert.equal(JSON.stringify(input), saved);
  assert.equal(mergeRules(input).lastWords.exiled, false);
});

test('建局规则版本、摘要与板型标识完整跨锚点和恢复往返', () => {
  const g = game({ boardId: 'custom' });
  g.markAnchor('night');
  assert.equal(typeof g.rulesetVersion, 'string');
  assert.match(g.rulesDigest, /^[a-f0-9]{64}$/);
  const restored = Game.fromJSON(g._anchor, { logger: log });
  for (const field of ['rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest']) {
    assert.equal(restored[field], g[field], field);
  }
  assert.equal(restored.rules.revealOnDeath, false);
});

test('导出保留规则版本与终止语义，重映射 gameId 不改变规则摘要', (t) => {
  const dataDir = makeDataDir('ruleset-export');
  terminateAfter(t, null, dataDir);
  const g = game();
  g.terminate('Manually ended');
  g.finish();
  fs.mkdirSync(savesOf(dataDir), { recursive: true });
  fs.writeFileSync(path.join(savesOf(dataDir), 'g-test.json'), JSON.stringify({ ownerProfileId: 'test-profile', game: g.toJSON() }));
  const [exported] = transfer.collectExportableGames(savesOf(dataDir), 'test-profile');
  assert.equal(exported.rulesetVersion, g.rulesetVersion);
  assert.equal(exported.rulesDigest, g.rulesDigest);
  assert.equal(exported.terminated, true);
  assert.equal(exported.terminationReason, 'manual');
  const remapped = Game.fromJSON({ ...exported, id: 'remapped-game' }, { logger: log });
  assert.equal(remapped.rulesDigest, g.rulesDigest);
});

test('新终止字段跨语言与恢复，不靠中文原因判断；自然胜利不会带终止标记', () => {
  const g = game();
  g.terminate('User stopped the game');
  g.finish();
  const restored = Game.fromJSON(g.toJSON(), { logger: log });
  assert.equal(restored.terminated, true);
  assert.equal(restored.terminationReason, 'manual');
  const normal = game();
  normal.player(1).alive = normal.player(2).alive = false;
  normal.finish();
  assert.equal(normal.terminated, false);
});

test('规则摘要顺序稳定，配置在建局后不能修改；损坏或未知版本不能静默恢复', () => {
  const input = { lastWords: { exiled: false }, crowVoteBonus: 1 };
  const g = game({ rules: input });
  input.lastWords.exiled = true;
  assert.equal(g.rules.lastWords.exiled, false);
  assert.throws(() => { g.rules.crowVoteBonus = 0.5; }, TypeError);
  assert.throws(() => { g.rules.lastWords.exiled = true; }, TypeError);
  assert.throws(() => { g.rules.nightOrder.reverse(); }, TypeError);
  assert.throws(() => { g.board.wolf = 2; }, TypeError);
  assert.equal(rulesDigest({ crow: 1, wolf: 2 }, { b: [1, 2], a: true }), rulesDigest({ wolf: 2, crow: 1 }, { a: true, b: [1, 2] }));
  assert.notEqual(rulesDigest({ wolf: 2 }, { order: [1, 2] }), rulesDigest({ wolf: 2 }, { order: [2, 1] }));
  const tampered = JSON.parse(JSON.stringify(g.toJSON()));
  tampered.rules.crowVoteBonus = 0.5;
  assert.throws(() => Game.fromJSON(tampered), /规则摘要不一致/);
  assert.throws(() => Game.fromJSON({ ...g.toJSON(), rulesetId: 'future-unknown' }), /不支持/);
  assert.throws(() => Game.fromJSON({ ...g.toJSON(), rulesetVersion: '99' }), /不支持/);
  assert.throws(() => Game.fromJSON({ ...g.toJSON(), rulesDigest: undefined }), /不完整/);
  assert.throws(() => Game.fromJSON({ ...g.toJSON(), boardVersion: '99' }), /不支持/);
});

test('提示词与事件描述读取实际票权；隐狼私密账本正确表达接刀且不泄漏旧刀口', () => {
  for (const [g, bonus] of [[game(), 1], [legacy(game()), 0.5]]) {
    assert.ok(taskInstruction(g, g.player(4), { task: 'crow_curse', candidates: [5] }).includes(`+${bonus}票`));
    assert.ok(buildCommonPrompt(g).includes(`+${bonus}票`));
    const e = { type: 'crow_curse', actor: 4, data: { target: 5, voteBonus: bonus } };
    assert.ok(renderEvent(g, e, 4).includes(`多 ${bonus} 票`));
    const vote = { type: 'vote_reveal', data: { task: 'vote', votes: [], tally: { 5: bonus }, curseBonus: { 5: bonus } } };
    assert.ok(renderEvent(g, vote, 4).includes(`5号+${bonus}票`));
  }
  const g = game();
  g.emit('wolf_kill', { visibleTo: [1], data: { target: 5 } });
  assert.ok(privateLedger(g, g.player(2), g.visibleEvents(2)).join('\n').includes('当前未接刀'));
  assert.equal(privateLedger(g, g.player(2), g.visibleEvents(2)).join('\n').includes('历史刀口'), false);
  g.player(1).alive = false;
  assert.ok(privateLedger(g, g.player(2), g.visibleEvents(2)).join('\n').includes('你已接刀'));
  assert.ok(buildPersonalPrompt(g, g.player(2)).includes('全出局后获得夜刀'));
  g.lastCurseMap[4] = 5;
  assert.ok(privateLedger(g, g.player(4), []).join('\n').includes('5号（本夜不可再选）'));
  const old = legacy(game());
  assert.ok(buildPersonalPrompt(old, old.player(2)).includes('全程不接刀'));
});

test('乌鸦无合法目标时跳过；空过打断连续目标限制，不发无效请求', async () => {
  const g = game();
  for (const p of g.players) p.alive = p.seat === 4 || p.seat === 5;
  g.lastCurseMap[4] = 5;
  g.night = { curses: [] };
  g.ask = async () => { throw new Error('没有候选不应发起请求'); };
  await _internals.crowStep(g);
  assert.deepEqual(g.night.curses, []);
  assert.equal(g.lastCurseMap[4], undefined);
  g.ask = async (_seat, req) => ({ target: req.candidates[0] });
  await _internals.crowStep(g);
  assert.equal(g.night.curses[0].target, 5);
});

test('导入新增语义字段必须先校验，拒绝坏类型而不篡改旧包', () => {
  const g = game();
  g.finish();
  const pkg = transfer.buildExportPackage({ profile: { nickname: 'Test' }, games: [g.toJSON()], notes: {} });
  assert.equal(transfer.validateImportPackage(pkg).games[0].rulesDigest, g.rulesDigest);
  for (const [field, value] of [['terminated', 'false'], ['rulesetVersion', 2], ['rulesDigest', 'invalid'], ['terminationReason', {}]]) {
    const invalid = JSON.parse(JSON.stringify(pkg));
    invalid.games[0][field] = value;
    assert.throws(() => transfer.validateImportPackage(invalid), e => e.code === 400);
  }
  const old = JSON.parse(JSON.stringify(pkg));
  for (const field of ['rulesetId', 'rulesetVersion', 'boardId', 'boardVersion', 'rulesDigest', 'terminated', 'terminationReason']) delete old.games[0][field];
  assert.equal(transfer.validateImportPackage(old).games.length, 1);
});

test('版本化导入在写盘前拒绝规则篡改、缺字段和未知版本，旧版规则仍能完整往返', () => {
  const g = game();
  g.finish();
  const pkg = transfer.buildExportPackage({ profile: { nickname: 'Test' }, games: [g.toJSON()] });
  const mutations = [
    doc => { doc.rules.crowVoteBonus = 0.5; },
    doc => { doc.board.villager += 1; },
    doc => { delete doc.rulesDigest; },
    doc => { doc.rulesetId = null; },
    doc => { doc.rulesetId = 'future-unknown'; },
    doc => { doc.rulesetVersion = '99'; },
    doc => { doc.boardVersion = '99'; },
    doc => { doc.boardId = ''; },
    doc => { doc.rules = null; },
    doc => { doc.board = null; },
  ];
  for (const mutate of mutations) {
    const invalid = JSON.parse(JSON.stringify(pkg));
    mutate(invalid.games[0]);
    assert.throws(() => transfer.validateImportPackage(invalid), e => e.code === 400 && /规则快照/.test(e.message));
  }
  const old = legacy(game());
  old.finish();
  const oldPkg = transfer.buildExportPackage({ profile: { nickname: 'Legacy' }, games: [old.toJSON()] });
  assert.equal(transfer.validateImportPackage(oldPkg).games[0].rules.crowVoteBonus, 0.5);
});
