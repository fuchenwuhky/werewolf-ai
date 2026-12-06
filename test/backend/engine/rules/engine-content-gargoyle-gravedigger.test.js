'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../../../../src/engine/game/game');
const { ROLES, BOARDS } = require('../../../../src/engine/rules/roles');
const { runGame, _internals } = require('../../../../src/engine/phases/flow');
const { computeScores } = require('../../../../src/engine/resolution/score');
const { makeMockAgentFactory, auditIsolation } = require('../../../../scripts/mock-agent');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function makeGame(opts = {}) {
  const board = opts.board || BOARDS.gargoyle12.roles;
  const seatCount = Object.values(board).reduce((a, b) => a + b, 0);
  const players = [];
  for (let i = 0; i < seatCount; i++) {
    players.push({ name: `P${i + 1}`, isHuman: opts.humanSeat != null && opts.humanSeat - 1 === i });
  }
  return new Game({
    id: opts.id || 'test-gargoyle-gravedigger',
    board,
    rules: opts.rules,
    players,
    agentFactory: makeMockAgentFactory(opts.rnd || Math.random, opts.mock || {}),
    stepPauseMs: opts.stepPauseMs != null ? opts.stepPauseMs : 1,
    logger: silentLogger,
  });
}

function assignRoles(game, map) {
  for (const p of game.players) p.role = map[p.seat] || 'villager';
  const wolfSeats = game.wolves().map((p) => p.seat);
  for (const w of game.wolves()) {
    const mates = wolfSeats.filter((s) => s !== w.seat);
    game.emit('teammates', { actor: w.seat, visibleTo: [w.seat], data: { seats: mates }, text: '' });
  }
  game.started = true;
}

test('石像鬼守墓人12人板型预设校验与角色属性', () => {
  const board = BOARDS.gargoyle12;
  assert.ok(board, 'BOARDS 应包含 gargoyle12');
  const count = Object.values(board.roles).reduce((a, b) => a + b, 0);
  assert.equal(count, 12);
  assert.deepEqual(board.roles, {
    wolf: 3,
    gargoyle: 1,
    villager: 4,
    seer: 1,
    witch: 1,
    hunter: 1,
    gravedigger: 1,
  });

  const gargoyle = ROLES.gargoyle;
  assert.equal(gargoyle.team, 'wolf');
  assert.equal(gargoyle.category, 'wolf');
  assert.equal(gargoyle.selfExplode, false);
  assert.equal(gargoyle.nightStep, 'gargoyle');

  const gravedigger = ROLES.gravedigger;
  assert.equal(gravedigger.team, 'good');
  assert.equal(gravedigger.category, 'god');
  assert.equal(gravedigger.nightStep, 'gravedigger');
});

test('石像鬼查验：每晚验出目标具体身份牌，且仅本人可见', async () => {
  const g = makeGame({ rnd: () => 0.5 });
  assignRoles(g, {
    1: 'wolf', 2: 'wolf', 3: 'wolf', 4: 'gargoyle',
    5: 'seer', 6: 'witch', 7: 'hunter', 8: 'gravedigger',
    9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });
  g.day = 1;
  g.phase = 'night';
  g.night = { guardActions: [], dreamActions: [], charmActions: [], curses: [], wolfKill: 0, saved: false, poisonTargets: [] };

  // mock 石像鬼查验 6号（女巫）
  let askCalled = false;
  g.ask = async (seat, req) => {
    if (req.task === 'gargoyle_check') {
      askCalled = true;
      assert.equal(seat, 4);
      assert.ok(req.candidates.includes(6));
      return { target: 6 };
    }
    return {};
  };

  await _internals.gargoyleStep(g);
  assert.ok(askCalled, 'gargoyleStep 应当调用 ask');

  const checkEvent = g.events.find((e) => e.type === 'gargoyle_check');
  assert.ok(checkEvent, '应记录 gargoyle_check 事件');
  assert.equal(checkEvent.actor, 4);
  assert.equal(checkEvent.data.target, 6);
  assert.equal(checkEvent.data.role, 'witch');
  assert.deepEqual(checkEvent.visibleTo, [4], '查验结果必须仅石像鬼本人可见');

  // 审计隔离性
  const leaks = auditIsolation(g);
  assert.equal(leaks.length, 0, '事件流不应存在可见性泄漏');
});

test('守墓人验尸：首夜不行动；第二夜起获知前一日白天放逐者阵营', async () => {
  const g = makeGame();
  assignRoles(g, {
    1: 'wolf', 2: 'wolf', 3: 'wolf', 4: 'gargoyle',
    5: 'seer', 6: 'witch', 7: 'hunter', 8: 'gravedigger',
    9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });

  // 第一夜：守墓人不行动
  g.day = 1;
  g.phase = 'night';
  let askCalled = false;
  g.ask = async () => { askCalled = true; return {}; };

  // 第一夜模拟执行
  if (g.day > 1) {
    await _internals.gravediggerStep(g);
  }
  assert.equal(askCalled, false, '第1夜守墓人不应行动');

  // 模拟第1天白天：放逐 1号（普通狼人）
  g.day = 1;
  g.phase = 'vote';
  await _internals.exile(g, 1);
  assert.deepEqual(g.lastExiled, { day: 1, seat: 1, role: 'wolf', isWolf: true });

  // 第2夜：守墓人行动
  g.day = 2;
  g.phase = 'night';
  let receivedExtra = null;
  g.ask = async (seat, req) => {
    if (req.task === 'gravedigger_confirm') {
      assert.equal(seat, 8);
      receivedExtra = req.extra;
      return { confirmed: true };
    }
    return {};
  };

  await _internals.gravediggerStep(g);
  assert.ok(receivedExtra, '守墓人应收到验尸确认请求');
  assert.equal(receivedExtra.target, 1);
  assert.equal(receivedExtra.exiledSeat, 1);
  assert.equal(receivedExtra.isWolf, true);

  const infoEvent = g.events.find((e) => e.type === 'gravedigger_info');
  assert.ok(infoEvent, '应产生 gravedigger_info 事件');
  assert.equal(infoEvent.actor, 8);
  assert.deepEqual(infoEvent.visibleTo, [8], '验尸结果仅守墓人可见');
  assert.equal(infoEvent.data.target, 1);
  assert.equal(infoEvent.data.isWolf, true);
});

test('守墓人验尸：前一日平安日（无人被放逐）或好人被放逐时的结果', async () => {
  const g = makeGame();
  assignRoles(g, {
    1: 'wolf', 2: 'wolf', 3: 'wolf', 4: 'gargoyle',
    5: 'seer', 6: 'witch', 7: 'hunter', 8: 'gravedigger',
    9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });

  // 模拟第1天白天：平票未出人
  g.lastExiled = null;
  g.day = 2;
  g.phase = 'night';

  let receivedExtra = null;
  g.ask = async (seat, req) => {
    if (req.task === 'gravedigger_confirm') {
      receivedExtra = req.extra;
      return { confirmed: true };
    }
    return {};
  };

  await _internals.gravediggerStep(g);
  assert.ok(receivedExtra);
  assert.equal(receivedExtra.target, 0);
  assert.equal(receivedExtra.exiledSeat, 0);
  assert.equal(receivedExtra.isWolf, null);

  // 模拟第2天白天：放逐 9号（平民，好人）
  g.day = 2;
  await _internals.exile(g, 9);
  assert.deepEqual(g.lastExiled, { day: 2, seat: 9, role: 'villager', isWolf: false });

  g.day = 3;
  await _internals.gravediggerStep(g);
  assert.equal(receivedExtra.target, 9);
  assert.equal(receivedExtra.exiledSeat, 9);
  assert.equal(receivedExtra.isWolf, false);
});

test('守墓人验尸：非投票放逐的死亡不计入验尸（夜杀/毒杀/枪杀）', async () => {
  const g = makeGame();
  assignRoles(g, {
    1: 'wolf', 2: 'wolf', 3: 'wolf', 4: 'gargoyle',
    5: 'seer', 6: 'witch', 7: 'hunter', 8: 'gravedigger',
    9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });

  g.lastExiled = null;
  // 模拟猎人开枪带走 2号
  await _internals.settleDeath(g, 2, 'shot');
  assert.equal(g.lastExiled, null, '开枪死亡不应更新 lastExiled');

  // 模拟女巫毒死 3号
  await _internals.settleDeath(g, 3, 'poison');
  assert.equal(g.lastExiled, null, '毒杀死亡不应更新 lastExiled');
});

test('狼队协作与接刀机制：普通狼在世时石像鬼不互认不带刀；普通狼灭绝后石像鬼独自带刀', async () => {
  const g = makeGame();
  assignRoles(g, {
    1: 'wolf', 2: 'wolf', 3: 'wolf', 4: 'gargoyle',
    5: 'seer', 6: 'witch', 7: 'hunter', 8: 'gravedigger',
    9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });

  // 1. 初始互认隔离
  const gargoylePlayer = g.player(4);
  const wolf1 = g.player(1);
  assert.deepEqual(g.matesOf(gargoylePlayer), [], '石像鬼不认识狼队友');
  assert.ok(!g.matesOf(wolf1).some((w) => w.seat === 4), '普通狼队友不认识石像鬼');

  // 2. 普通狼人存活时的夜刀成员
  const activeWolves = g.nightWolves();
  assert.equal(activeWolves.length, 3);
  assert.ok(!activeWolves.some((w) => w.seat === 4), '普通狼存活时石像鬼不参与夜刀');

  // 3. 所有普通狼出局
  g.player(1).alive = false;
  g.player(2).alive = false;
  g.player(3).alive = false;

  // 石像鬼接刀
  const takeoverWolves = g.nightWolves();
  assert.equal(takeoverWolves.length, 1);
  assert.equal(takeoverWolves[0].seat, 4, '普通狼出局后石像鬼应独自带刀');

  // 模拟接刀执行 wolfStep
  g.day = 2;
  g.phase = 'night';
  g.night = { guardActions: [], dreamActions: [], charmActions: [], curses: [], wolfKill: 0, saved: false, poisonTargets: [] };

  g.ask = async (seat, req) => {
    if (req.task === 'wolf_kill') {
      assert.equal(seat, 4);
      return { target: 5 }; // 刀预言家
    }
    return {};
  };

  await _internals.wolfStep(g);
  assert.equal(g.night.wolfKill, 5, '石像鬼带刀成功确定刀口');
});

test('阵营与外部技能交互：预言家验石像鬼为狼；骑士决斗石像鬼成功；胜负判定正确', async () => {
  const g = makeGame({ rnd: () => 0.0 });
  assignRoles(g, {
    1: 'wolf', 2: 'gargoyle', 3: 'seer', 4: 'witch', 5: 'hunter', 6: 'gravedigger',
    7: 'villager', 8: 'villager', 9: 'villager', 10: 'villager', 11: 'villager', 12: 'villager',
  });

  // 预言家查验石像鬼
  g.day = 1;
  g.phase = 'night';
  g.night = { guardActions: [], dreamActions: [], charmActions: [], curses: [], wolfKill: 0, saved: false, poisonTargets: [] };

  g.ask = async (seat, req) => {
    if (req.task === 'seer_check') return { target: 2 };
    return {};
  };

  await _internals.seerStep(g);
  const seerCheck = g.events.find((e) => e.type === 'seer_check');
  assert.ok(seerCheck);
  assert.equal(seerCheck.data.target, 2);
  assert.equal(seerCheck.data.isWolf, true, '预言家查验石像鬼应显为狼人');

  // 胜负判定：普通狼死但石像鬼活，好人未胜
  g.player(1).alive = false;
  assert.equal(g.checkWin(), null, '石像鬼存活时好人未胜');

  // 骑士决斗石像鬼（石像鬼是狼，决斗成功）
  const duelRes = await _internals.handleDuel(g, 5, 2);
  assert.equal(duelRes, 'dayEnded', '决斗石像鬼应成功并入夜');
  assert.equal(g.player(2).alive, false, '被决斗的石像鬼应出局');

  // 此时狼人全灭，好人获胜
  assert.equal(g.checkWin().winner, 'good', '狼人与石像鬼全出局后好人获胜');
});

test('完整对局模拟：gargoyle12 预设可自闭环完成整局、通过隔离审计并生成有效评分', async () => {
  const g = makeGame({
    board: BOARDS.gargoyle12.roles,
    rnd: Math.random,
    stepPauseMs: 0,
  });

  await runGame(g);
  assert.ok(['good', 'wolf', 'draw'].includes(g.winner), `有效胜负结算: ${g.winner}`);
  assert.equal(g.finished, true);

  // 全量事件隔离性审计
  const leaks = auditIsolation(g);
  assert.deepEqual(leaks, [], '整局事件流不应存在私密信息泄漏');

  // 评分计算
  const scoreSummary = computeScores(g);
  assert.ok(scoreSummary.rows.length === 12);
  assert.ok(scoreSummary.mvp, '应生成本局 MVP');
});
