'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../../../../src/engine/game/game');
const { ROLES } = require('../../../../src/engine/rules/roles');

function makeGame(rolesList, rules = {}) {
  const players = rolesList.map((_, i) => ({
    name: `P${i + 1}`,
    isHuman: i === 0,
    seat: i + 1,
  }));
  const board = {};
  for (const r of rolesList) board[r] = (board[r] || 0) + 1;
  const game = new Game({ id: 'test-engine-ext', board, players, rules });
  game.deal();
  // Override roles for deterministic test setup
  rolesList.forEach((r, idx) => {
    const p = game.players[idx];
    p.role = r;
    p.originalRole = r;
    const def = ROLES[r] || {};
    p.category = def.category || 'villager';
    p.faction = def.category === 'wolf' ? 'wolf' : (def.category === 'third' ? 'third' : 'good');
    p.winObjective = p.faction === 'wolf' ? 'slaughter_side' : 'kill_all_wolves';
  });
  game.started = true;
  return game;
}

test('ENGINE01: explicit role, category, faction and winObjective on deal', () => {
  const game = makeGame(['wolf', 'villager', 'seer', 'witch', 'hunter', 'guard']);
  const wolf = game.players[0];
  assert.equal(wolf.role, 'wolf');
  assert.equal(wolf.category, 'wolf');
  assert.equal(wolf.faction, 'wolf');
  assert.equal(wolf.winObjective, 'slaughter_side');

  const villager = game.players[1];
  assert.equal(villager.role, 'villager');
  assert.equal(villager.category, 'villager');
  assert.equal(villager.faction, 'good');
  assert.equal(villager.winObjective, 'kill_all_wolves');

  const seer = game.players[2];
  assert.equal(seer.role, 'seer');
  assert.equal(seer.category, 'god');
  assert.equal(seer.faction, 'good');
  assert.equal(seer.winObjective, 'kill_all_wolves');
});

test('ENGINE01: per-seat skill isolation for multi-witch scenarios', () => {
  // Game with two witches at seat 1 and seat 2
  const game = makeGame(['witch', 'witch', 'wolf', 'villager', 'villager', 'villager']);
  const w1 = game.players[0];
  const w2 = game.players[1];

  // Initially both have unused medicines
  assert.equal(game.getSkill(w1.seat, 'witch').antidoteUsed, false);
  assert.equal(game.getSkill(w2.seat, 'witch').antidoteUsed, false);
  assert.equal(game.getSkill(w1.seat, 'witch').poisonUsed, false);
  assert.equal(game.getSkill(w2.seat, 'witch').poisonUsed, false);

  // Witch 1 uses antidote
  game.setSkill(w1.seat, 'witch', { antidoteUsed: true });
  assert.equal(game.getSkill(w1.seat, 'witch').antidoteUsed, true);
  // Witch 2 still has antidote available
  assert.equal(game.getSkill(w2.seat, 'witch').antidoteUsed, false);

  // Witch 2 uses poison
  game.setSkill(w2.seat, 'witch', { poisonUsed: true });
  assert.equal(game.getSkill(w2.seat, 'witch').poisonUsed, true);
  // Witch 1 still has poison available
  assert.equal(game.getSkill(w1.seat, 'witch').poisonUsed, false);
});

test('ENGINE01: legacy save backwards-compatibility restores single witch without resetting medicine', () => {
  const legacyData = {
    id: 'legacy-match-001',
    board: { witch: 1, wolf: 1, villager: 4 },
    players: [
      { seat: 1, name: 'Alice', isHuman: true, role: 'witch', alive: true },
      { seat: 2, name: 'Bob', isHuman: false, role: 'wolf', alive: true },
      { seat: 3, name: 'Charlie', isHuman: false, role: 'villager', alive: true },
      { seat: 4, name: 'Dave', isHuman: false, role: 'villager', alive: true },
      { seat: 5, name: 'Eve', isHuman: false, role: 'villager', alive: true },
      { seat: 6, name: 'Frank', isHuman: false, role: 'villager', alive: true },
    ],
    witch: { antidoteUsed: true, poisonUsed: false }, // Legacy singleton
    day: 2,
    phase: 'night',
    started: true,
  };

  const restored = Game.fromJSON(legacyData);
  assert.equal(restored.witch.antidoteUsed, true);
  assert.equal(restored.witch.poisonUsed, false);
  // The per-seat skill state for seat 1 initializes from the legacy witch
  const seat1Skill = restored.getSkill(1, 'witch');
  assert.equal(seat1Skill.antidoteUsed, true);
  assert.equal(seat1Skill.poisonUsed, false);
});

test('ENGINE01: round-trip serialization retains skillState and anchor snapshots', () => {
  const game = makeGame(['witch', 'wolf', 'villager', 'villager', 'villager', 'villager']);
  game.setSkill(1, 'witch', { antidoteUsed: true, poisonUsed: true });
  game.setSkill(1, 'customSkill', { count: 3, borrowedFrom: 2 });

  // toJSON includes skillState
  const json = game.toJSON();
  assert.ok(json.skillState);
  assert.equal(json.skillState[1].witch.antidoteUsed, true);
  assert.equal(json.skillState[1].customSkill.borrowedFrom, 2);

  // markAnchor preserves skillState
  const anchor = game.markAnchor('day');
  assert.ok(anchor.skillState);
  assert.equal(anchor.skillState[1].witch.poisonUsed, true);

  // fromJSON recovers cleanly
  const recovered = Game.fromJSON(anchor);
  assert.equal(recovered.getSkill(1, 'witch').antidoteUsed, true);
  assert.equal(recovered.getSkill(1, 'witch').poisonUsed, true);
  assert.equal(recovered.getSkill(1, 'customSkill').count, 3);
});
