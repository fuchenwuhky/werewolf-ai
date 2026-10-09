/**
 * flow-night.js — 夜晚各角色行动、依赖分波执行与伤害结算
 *
 * 负责神职与特殊角色夜晚行动（暗恋者、守墓人、守卫、摄梦人、石像鬼、预言家、女巫、乌鸦等）、
 * 夜晚行动依赖拓扑波次并发执行、固定时间停顿防推断、以及伤害汇总落定。
 */
'use strict';

const { ROLES } = require('../rules/roles');
const { resolveNightDamage } = require('../resolution/damage');
const { askValidated, fb, sleep } = require('./flow-ask');
const {
  wolfVis,
  tallyWolfKill,
  conductWolfDiscussion,
  conductWolfKillVoting,
  wolfStep,
} = require('./flow-night-wolf');

/** 夜晚步骤注册表 */
const NIGHT_STEPS = {
  admirer: {
    label: '暗恋者 · 一瞥惊心',
    present: (g) => g.day === 1 && (g.board.admirer || 0) > 0,
    actors: (g) => g.aliveOfRole('admirer'),
    run: admirerStep,
  },
  gravedigger: {
    label: '守墓人 · 墓碑低语',
    present: (g) => g.day > 1 && (g.board.gravedigger || 0) > 0,
    actors: (g) => g.aliveOfRole('gravedigger'),
    run: gravediggerStep,
  },
  guard: { label: '守卫 · 执灯守夜', present: (g) => (g.board.guard || 0) > 0, actors: (g) => g.aliveOfRole('guard'), run: guardStep },
  dreamer: { label: '摄梦人 · 邀你入梦', present: (g) => (g.board.dreamer || 0) > 0, actors: (g) => g.aliveOfRole('dreamer'), run: dreamerStep },
  gargoyle: {
    label: '石像鬼 · 凝眸辨形',
    present: (g) => (g.board.gargoyle || 0) > 0,
    actors: (g) => g.aliveOfRole('gargoyle'),
    run: gargoyleStep,
  },
  wolf: { label: '狼人 · 狼影掠过', present: (g) => g.wolves().length > 0, actors: (g) => g.nightWolves(), run: wolfStep },
  wolfbeauty: { label: '狼美人 · 魅影低语', present: (g) => (g.board.wolfbeauty || 0) > 0, actors: (g) => g.aliveOfRole('wolfbeauty'), run: wolfbeautyStep },
  seer: { label: '预言家 · 天眼窥探', present: (g) => (g.board.seer || 0) > 0, actors: (g) => g.aliveOfRole('seer'), run: seerStep },
  witch: { label: '女巫 · 药釜轻倾', present: (g) => (g.board.witch || 0) > 0, actors: (g) => g.aliveOfRole('witch'), run: witchStep },
  crow: { label: '乌鸦 · 黢羽盘旋', present: (g) => (g.board.crow || 0) > 0, actors: (g) => g.aliveOfRole('crow'), run: crowStep },
};

/** 夜晚步骤依赖关系图：女巫须等待狼刀目标确定 */
const NIGHT_DEPS = { witch: ['wolf'] };

/**
 * 运行单个夜晚步骤（无人存活行动时补固定停顿防时长反推）
 * @param {object} game - 对局实例
 * @param {string} step - 步骤键名
 */
async function runNightStep(game, step) {
  const cap = NIGHT_STEPS[step];
  await cap.run(game);
  if (!cap.actors(game).length) await sleep(game.stepPauseMs != null ? game.stepPauseMs : 2000);
}

/**
 * 按依赖波次并发执行夜晚步骤
 * @param {object} game - 对局实例
 * @param {Array<string>} steps - 本夜待执行步骤列表
 */
async function runNightWaves(game, steps) {
  const done = new Set();
  const rest = [...steps];
  while (rest.length) {
    const ready = rest.filter((s) => (NIGHT_DEPS[s] || []).every((d) => done.has(d) || !steps.includes(d)));
    const wave = ready.length ? ready : [rest[0]];
    await Promise.all(wave.map((s) => runNightStep(game, s)));
    for (const s of wave) {
      done.add(s);
      rest.splice(rest.indexOf(s), 1);
    }
  }
}

/**
 * 暗恋者首夜行动：选择一名暗恋对象
 * @param {object} game - 对局实例
 */
async function admirerStep(game) {
  if (game.day !== 1) return;
  for (const a of game.aliveOfRole('admirer')) {
    const candidates = game.aliveSeats().filter((x) => x !== a.seat);
    if (!candidates.length) continue;
    const v = await askValidated(game, a.seat, { task: 'admirer_crush', candidates }, fb(() => ({ target: candidates[0] })));
    game.crush[a.seat] = v.target;
    game.emit('admirer_crush', { actor: a.seat, visibleTo: [a.seat], data: { target: v.target } });
  }
}

/**
 * 守卫守护行动（受不连守规则限制）
 * @param {object} game - 对局实例
 */
async function guardStep(game) {
  const guards = game.aliveOfRole('guard');
  for (const g of guards) {
    let candidates = game.aliveSeats();
    if (game.rules.guardNoRepeat && game.lastProtectMap && game.lastProtectMap[g.seat]) {
      candidates = candidates.filter((s) => s !== game.lastProtectMap[g.seat]);
    }
    const v = await askValidated(game, g.seat, { task: 'night_guard', candidates, allowNone: true }, fb(() => ({ target: 0 })));
    game.night.guardActions.push({ seat: g.seat, target: v.target });
    game.lastProtectMap = game.lastProtectMap || {};
    if (v.target) game.lastProtectMap[g.seat] = v.target;
    else delete game.lastProtectMap[g.seat];
    game.emit('night_guard', { actor: g.seat, visibleTo: [g.seat], data: { target: v.target } });
  }
}

/**
 * 摄梦人摄梦行动（连续两晚同一人暴毙）
 * @param {object} game - 对局实例
 */
async function dreamerStep(game) {
  for (const d of game.aliveOfRole('dreamer')) {
    const candidates = game.aliveSeats().filter((x) => x !== d.seat);
    if (!candidates.length) continue;
    const v = await askValidated(game, d.seat, { task: 'night_dream', candidates }, fb(() => ({ target: candidates[0] })));
    const consecutive = !!(game.lastDreamMap && game.lastDreamMap[d.seat] === v.target);
    game.night.dreamActions.push({ seat: d.seat, target: v.target });
    game.emit('night_dream', { actor: d.seat, visibleTo: [d.seat], data: { target: v.target, consecutive } });
  }
}

/**
 * 狼美人魅惑行动
 * @param {object} game - 对局实例
 */
async function wolfbeautyStep(game) {
  for (const w of game.aliveOfRole('wolfbeauty')) {
    const candidates = game.aliveSeats().filter((x) => {
      if (x === w.seat) return false;
      return ROLES[game.player(x).role].category !== 'wolf';
    });
    if (!candidates.length) continue;
    const v = await askValidated(game, w.seat, { task: 'wolfbeauty_charm', candidates }, fb(() => ({ target: candidates[0] })));
    game.night.charmActions.push({ seat: w.seat, target: v.target });
    game.emit('wolfbeauty_charm', { actor: w.seat, visibleTo: [w.seat], data: { target: v.target } });
  }
}

/**
 * 乌鸦诅咒行动
 * @param {object} game - 对局实例
 */
async function crowStep(game) {
  for (const c of game.aliveOfRole('crow')) {
    const previous = game.lastCurseMap[c.seat];
    const candidates = game.aliveSeats().filter(x => x !== c.seat && (!game.rules.crowNoRepeat || x !== previous));
    if (!candidates.length) {
      delete game.lastCurseMap[c.seat];
      continue;
    }
    const v = await askValidated(game, c.seat, { task: 'crow_curse', candidates }, fb(() => ({ target: candidates[0] })));
    game.night.curses.push({ seat: c.seat, target: v.target });
    game.lastCurseMap[c.seat] = v.target;
    game.emit('crow_curse', { actor: c.seat, visibleTo: [c.seat], data: { target: v.target, voteBonus: game.rules.crowVoteBonus } });
  }
}

/**
 * 守墓人验尸行动（次夜起得知前日被放逐者真实阵营）
 * @param {object} game - 对局实例
 */
async function gravediggerStep(game) {
  if (game.day < 2) return;
  const diggers = game.aliveOfRole('gravedigger');
  const prevExiled = (game.lastExiled && game.lastExiled.day === game.day - 1) ? game.lastExiled : null;
  for (const g of diggers) {
    const info = prevExiled
      ? { day: game.day - 1, target: prevExiled.seat, exiledSeat: prevExiled.seat, isWolf: prevExiled.isWolf, role: prevExiled.role }
      : { day: game.day - 1, target: 0, exiledSeat: 0, isWolf: null, role: null };
    game.emit('gravedigger_info', {
      actor: g.seat,
      visibleTo: [g.seat],
      data: info,
    });
    const req = { task: 'gravedigger_confirm', extra: info };
    await askValidated(game, g.seat, req, fb(() => ({ confirmed: true })));
  }
}

/**
 * 石像鬼查验具体身份行动
 * @param {object} game - 对局实例
 */
async function gargoyleStep(game) {
  for (const g of game.aliveOfRole('gargoyle')) {
    const candidates = game.aliveSeats().filter((x) => x !== g.seat);
    if (!candidates.length) continue;
    const v = await askValidated(game, g.seat, { task: 'gargoyle_check', candidates }, fb(() => ({ target: candidates[0] })));
    const target = game.player(v.target);
    game.emit('gargoyle_check', {
      actor: g.seat,
      visibleTo: [g.seat],
      data: { target: v.target, role: target.role },
    });
  }
}

/**
 * 预言家查验好人/狼人行动（隐狼与暗恋者永远显好人）
 * @param {object} game - 对局实例
 */
async function seerStep(game) {
  const seers = game.aliveOfRole('seer');
  for (const s of seers) {
    const candidates = game.aliveSeats().filter((x) => x !== s.seat);
    if (!candidates.length) continue;
    const v = await askValidated(game, s.seat, { task: 'seer_check', candidates }, fb(() => ({ target: candidates[0] })));
    const target = game.player(v.target);
    const isWolf = target.role !== 'hiddenwolf' && target.role !== 'admirer' && ROLES[target.role].category === 'wolf';
    game.emit('seer_check', { actor: s.seat, visibleTo: [s.seat], data: { target: v.target, isWolf } });
  }
}

/**
 * 女巫用药行动（受自救规则及单夜单药限制）
 * @param {object} game - 对局实例
 */
async function witchStep(game) {
  const witches = game.aliveOfRole('witch');
  for (const w of witches) {
    const killTarget = game.night.wolfKill;
    const selfSaveAllowed = game.rules.witchSelfSave === 'always' ||
      (game.rules.witchSelfSave === 'firstNight' && game.day === 1) ||
      (game.rules.witchSelfSave === 'noFirstNight' && game.day !== 1);
    const wSkill = game.getSkill(w.seat, 'witch');
    const canAntidote = !wSkill.antidoteUsed && killTarget > 0;
    const canPoison = !wSkill.poisonUsed;
    game.emit('witch_info', { actor: w.seat, visibleTo: [w.seat], data: { killTarget } });
    const req = { task: 'witch', extra: { killTarget, canAntidote, canPoison, selfSaveAllowed } };
    const v = await askValidated(game, w.seat, req, fb(() => ({ antidote: false, poison: 0 })));
    if (v.antidote) {
      game.setSkill(w.seat, 'witch', { antidoteUsed: true });
      game.night.saved = true;
    }
    if (v.poison) {
      game.setSkill(w.seat, 'witch', { poisonUsed: true });
      game.night.poisonTargets.push(v.poison);
    }
    game.emit('witch_action', {
      actor: w.seat,
      visibleTo: [w.seat],
      data: { antidote: v.antidote, killTarget, poison: v.poison },
    });
  }
}

/**
 * 结算夜晚全部技能伤害并更新跨夜状态
 * @param {object} game - 对局实例
 */
function resolveNightDeaths(game) {
  game.pendingDeaths = resolveNightDamage(game);
  game.lastNightDeaths = game.pendingDeaths.slice();

  const dreamActions = (game.night && game.night.dreamActions) || [];
  const charmActions = (game.night && game.night.charmActions) || [];
  const curses = (game.night && game.night.curses) || [];
  game.lastDreamMap = {};
  for (const a of dreamActions) game.lastDreamMap[a.seat] = a.target;
  for (const a of charmActions) game.charmMap[a.seat] = a.target;
  game.activeCurse = [...new Set(curses.map((c) => c.target))];
}

/**
 * 夜晚阶段主状态机入口
 * @param {object} game - 对局实例
 */
async function nightPhase(game) {
  if (typeof game.markAnchor === 'function') game.markAnchor('night');
  game.day++;
  game.phase = 'night';
  game.night = { guardActions: [], dreamActions: [], charmActions: [], curses: [], wolfKill: 0, saved: false, poisonTargets: [] };
  game.activeCurse = [];
  game.emit('phase', { data: { code: 'night', title: `第${game.day}夜 · 天黑请闭眼` } });

  if (game.day > 1 && typeof game.waitReflection === 'function') await game.waitReflection(game.day - 1);

  const activeSteps = game.rules.nightOrder.filter((s) => NIGHT_STEPS[s] && NIGHT_STEPS[s].present(game));
  activeSteps.forEach((s, i) => {
    game.emit('night_step', { data: { step: s, label: NIGHT_STEPS[s].label, index: i + 1, total: activeSteps.length } });
  });

  if (game.parallelLlm && activeSteps.length > 1) {
    await runNightWaves(game, activeSteps);
  } else {
    for (const step of activeSteps) await runNightStep(game, step);
  }
  resolveNightDeaths(game);
}

module.exports = {
  NIGHT_STEPS,
  NIGHT_DEPS,
  runNightStep,
  runNightWaves,
  admirerStep,
  guardStep,
  dreamerStep,
  wolfbeautyStep,
  crowStep,
  gravediggerStep,
  gargoyleStep,
  seerStep,
  witchStep,
  resolveNightDeaths,
  nightPhase,
  wolfVis,
  tallyWolfKill,
  conductWolfDiscussion,
  conductWolfKillVoting,
  wolfStep,
};
