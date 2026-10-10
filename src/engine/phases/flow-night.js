/**
 * flow-night.js — 夜晚各角色行动、依赖分波执行与伤害结算
 *
 * 负责神职与特殊角色夜晚行动（暗恋者、守墓人、守卫、摄梦人、石像鬼、预言家、女巫、乌鸦等）、
 * 夜晚行动依赖拓扑波次并发执行、固定时间停顿防推断、以及伤害汇总落定。
 *
 * 本文件是随机数消耗与事件发射最密集的地方，改动必须保持等价，行为约定如下：
 * · 步骤顺序完全由 game.rules.nightOrder 决定，不得在本文件内重排；
 * · 各角色行动按 aliveOfRole 返回的座位升序逐个询问，一次询问对应一次 emit；
 * · 女巫必须排在狼人之后（见 NIGHT_DEPS），否则读不到当夜刀口；
 * · 某步骤当夜没有存活行动者时补一次固定停顿，避免用响应时长反推身份。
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

/**
 * 夜晚步骤注册表（键名必须与 rules.nightOrder 中的步骤名一致）
 *
 * 每项四个字段：label 是给玩家看的步骤标题；present 判断本夜是否登场；
 * actors 给出本步的行动者（空列表会触发固定停顿）；run 是本步实现。
 */
const NIGHT_STEPS = {
  admirer: {
    label: '暗恋者 · 一瞥惊心',
    // 登场条件：仅首夜，且板子里配了暗恋者
    present: (g) => g.day === 1 && (g.board.admirer || 0) > 0,
    // 行动者：存活的暗恋者（按座位升序）
    actors: (g) => g.aliveOfRole('admirer'),
    run: admirerStep,
  },
  gravedigger: {
    label: '守墓人 · 墓碑低语',
    // 登场条件：次夜起，且板子里配了守墓人
    present: (g) => g.day > 1 && (g.board.gravedigger || 0) > 0,
    // 行动者：存活的守墓人（按座位升序）
    actors: (g) => g.aliveOfRole('gravedigger'),
    run: gravediggerStep,
  },
  guard: {
    label: '守卫 · 执灯守夜',
    // 登场条件：板子里配了守卫，每夜都登场
    present: (g) => (g.board.guard || 0) > 0,
    // 行动者：存活的守卫（按座位升序）
    actors: (g) => g.aliveOfRole('guard'),
    run: guardStep
  },
  dreamer: {
    label: '摄梦人 · 邀你入梦',
    // 登场条件：板子里配了摄梦人，每夜都登场
    present: (g) => (g.board.dreamer || 0) > 0,
    // 行动者：存活的摄梦人（按座位升序）
    actors: (g) => g.aliveOfRole('dreamer'),
    run: dreamerStep
  },
  gargoyle: {
    label: '石像鬼 · 凝眸辨形',
    // 登场条件：板子里配了石像鬼，每夜都登场
    present: (g) => (g.board.gargoyle || 0) > 0,
    // 行动者：存活的石像鬼（按座位升序）
    actors: (g) => g.aliveOfRole('gargoyle'),
    run: gargoyleStep,
  },
  wolf: {
    label: '狼人 · 狼影掠过',
    // 登场条件：场上存在狼人角色（含已出局者，故只作粗筛，不决定谁动刀）
    present: (g) => g.wolves().length > 0,
    // 行动者：今夜真正接刀的存活狼人（普通狼死光后由石像鬼／隐狼接刀，规则见 getNightWolves）
    actors: (g) => g.nightWolves(),
    run: wolfStep
  },
  wolfbeauty: {
    label: '狼美人 · 魅影低语',
    // 登场条件：板子里配了狼美人，每夜都登场
    present: (g) => (g.board.wolfbeauty || 0) > 0,
    // 行动者：存活的狼美人（按座位升序）
    actors: (g) => g.aliveOfRole('wolfbeauty'),
    run: wolfbeautyStep
  },
  seer: {
    label: '预言家 · 天眼窥探',
    // 登场条件：板子里配了预言家，每夜都登场
    present: (g) => (g.board.seer || 0) > 0,
    // 行动者：存活的预言家（按座位升序）
    actors: (g) => g.aliveOfRole('seer'),
    run: seerStep
  },
  witch: {
    label: '女巫 · 药釜轻倾',
    // 登场条件：板子里配了女巫，每夜都登场
    present: (g) => (g.board.witch || 0) > 0,
    // 行动者：存活的女巫（按座位升序）
    actors: (g) => g.aliveOfRole('witch'),
    run: witchStep
  },
  crow: {
    label: '乌鸦 · 黢羽盘旋',
    // 登场条件：板子里配了乌鸦，每夜都登场
    present: (g) => (g.board.crow || 0) > 0,
    // 行动者：存活的乌鸦（按座位升序）
    actors: (g) => g.aliveOfRole('crow'),
    run: crowStep
  },
};

/** 夜晚步骤依赖关系图：女巫须等待狼刀目标确定（键为被依赖方，值为前置步骤列表） */
const NIGHT_DEPS = { witch: ['wolf'] };

/**
 * 运行单个夜晚步骤（该步当夜无人可行动时补一次固定停顿防时长反推）
 * @param {object} game - 对局实例
 * @param {string} step - 步骤键名（NIGHT_STEPS 的键）
 * @returns {Promise<void>} 步骤执行完成
 */
async function runNightStep(game, step) {
  const cap = NIGHT_STEPS[step];
  await cap.run(game);
  if (!cap.actors(game).length) await sleep(game.stepPauseMs != null ? game.stepPauseMs : 2000);
}

/**
 * 按依赖波次并发执行夜晚步骤
 *
 * 每一波只放行「依赖已满足」的步骤并发跑；若出现互相等待（依赖成环）则退化为
 * 串行推进队首，保证不死循环。波内步骤互不依赖，因此并发不影响结果。
 *
 * @param {object} game - 对局实例
 * @param {Array<string>} steps - 本夜待执行步骤列表（顺序取自 rules.nightOrder）
 * @returns {Promise<void>} 全部步骤执行完成
 */
async function runNightWaves(game, steps) {
  const done = new Set();
  const rest = [...steps];
  while (rest.length) {
    // 就绪判定：依赖要么已完成，要么本夜根本不执行
    const ready = rest.filter((s) => (NIGHT_DEPS[s] || []).every(
      // 逐项依赖核对：已完成，或该依赖本夜不执行
      (d) => done.has(d) || !steps.includes(d)
    ));
    // 无就绪步骤（依赖成环）时退化为串行推进队首，避免死循环
    const wave = ready.length ? ready : [rest[0]];
    // 同波次并发执行：波内步骤互不依赖，执行顺序不影响结果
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
 * @returns {Promise<void>} 行动完成
 */
async function admirerStep(game) {
  if (game.day !== 1) return;
  for (const a of game.aliveOfRole('admirer')) {
    // 候选：除自己以外的全部存活座位（按座位升序）
    const candidates = game.aliveSeats().filter((x) => x !== a.seat);
    if (!candidates.length) continue;
    // 询问暗恋对象；AI 校验失败或超时时兜底选第一个候选
    const v = await askValidated(game, a.seat, { task: 'admirer_crush', candidates }, fb(() => ({ target: candidates[0] })));
    game.crush[a.seat] = v.target;
    game.emit('admirer_crush', { actor: a.seat, visibleTo: [a.seat], data: { target: v.target } });
  }
}

/**
 * 守卫守护行动（受不连守规则限制）
 *
 * 候选为全部存活座位（含自己）；开启 guardNoRepeat 时剔除上一夜自己守过的座位，
 * 目标 0 表示空守。每夜把本夜选择写入 lastProtectMap，供下一夜的不连守判定使用。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function guardStep(game) {
  const guards = game.aliveOfRole('guard');
  for (const g of guards) {
    let candidates = game.aliveSeats();
    if (game.rules.guardNoRepeat && game.lastProtectMap && game.lastProtectMap[g.seat]) {
      // 不连守：把上一夜已守过的座位从候选中剔除
      candidates = candidates.filter((s) => s !== game.lastProtectMap[g.seat]);
    }
    // 询问守护目标；AI 失败兜底为空守（目标 0）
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
 *
 * 候选为除自己以外的存活座位；事件里的 consecutive 表示本次目标与上一夜相同，
 * 由伤害结算据此判定连摄暴毙。lastDreamMap 由 resolveNightDeaths 统一更新。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function dreamerStep(game) {
  for (const d of game.aliveOfRole('dreamer')) {
    // 候选：除自己以外的全部存活座位
    const candidates = game.aliveSeats().filter((x) => x !== d.seat);
    if (!candidates.length) continue;
    // 询问摄梦目标；AI 失败兜底为第一个候选
    const v = await askValidated(game, d.seat, { task: 'night_dream', candidates }, fb(() => ({ target: candidates[0] })));
    const consecutive = !!(game.lastDreamMap && game.lastDreamMap[d.seat] === v.target);
    game.night.dreamActions.push({ seat: d.seat, target: v.target });
    game.emit('night_dream', { actor: d.seat, visibleTo: [d.seat], data: { target: v.target, consecutive } });
  }
}

/**
 * 狼美人魅惑行动
 *
 * 候选只能是非狼阵营的存活座位（按角色类别判定，故隐狼等也排除），
 * 且不含自己；结果写入 night.charmActions 供伤害结算处理殉情。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function wolfbeautyStep(game) {
  for (const w of game.aliveOfRole('wolfbeauty')) {
    // 候选筛选：跳过自己，再排除阵营类别为狼的座位
    const candidates = game.aliveSeats().filter((x) => {
      if (x === w.seat) return false;
      return ROLES[game.player(x).role].category !== 'wolf';
    });
    if (!candidates.length) continue;
    // 询问魅惑目标；AI 失败兜底为第一个候选
    const v = await askValidated(game, w.seat, { task: 'wolfbeauty_charm', candidates }, fb(() => ({ target: candidates[0] })));
    game.night.charmActions.push({ seat: w.seat, target: v.target });
    game.emit('wolfbeauty_charm', { actor: w.seat, visibleTo: [w.seat], data: { target: v.target } });
  }
}

/**
 * 乌鸦诅咒行动
 *
 * 候选为除自己以外的存活座位；开启 crowNoRepeat 时排除上一夜已诅咒过的座位。
 * 若筛完无人可选，则清掉自己的 lastCurseMap 记录后跳过（不产生任何事件），
 * 这样下一夜不会因为一条陈旧记录继续把自己卡死。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function crowStep(game) {
  for (const c of game.aliveOfRole('crow')) {
    const previous = game.lastCurseMap[c.seat];
    // 候选：除自己以外；开启不重复诅咒时再排除上一夜已诅咒的座位
    const candidates = game.aliveSeats().filter(x => x !== c.seat && (!game.rules.crowNoRepeat || x !== previous));
    if (!candidates.length) {
      delete game.lastCurseMap[c.seat];
      continue;
    }
    // 询问诅咒目标；AI 失败兜底为第一个候选
    const v = await askValidated(game, c.seat, { task: 'crow_curse', candidates }, fb(() => ({ target: candidates[0] })));
    game.night.curses.push({ seat: c.seat, target: v.target });
    game.lastCurseMap[c.seat] = v.target;
    game.emit('crow_curse', { actor: c.seat, visibleTo: [c.seat], data: { target: v.target, voteBonus: game.rules.crowVoteBonus } });
  }
}

/**
 * 守墓人验尸行动（次夜起得知前日被放逐者真实阵营）
 *
 * 只认「前一自然日」的放逐记录：lastExiled.day 必须正好是 game.day - 1，
 * 否则按无记录处理（target 0、isWolf/role 为 null）。先发信息事件再要求确认，
 * 保证玩家看到的内容与事件流一致。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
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
    // 询问确认；AI 失败兜底为已确认（只影响交互，验尸信息已在上面发出）
    await askValidated(game, g.seat, req, fb(() => ({ confirmed: true })));
  }
}

/**
 * 石像鬼查验具体身份行动
 *
 * 候选为除自己以外的存活座位；查验结果只在事件里回给石像鬼本人，
 * 不写入任何公共状态。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function gargoyleStep(game) {
  for (const g of game.aliveOfRole('gargoyle')) {
    // 候选：除自己以外的全部存活座位
    const candidates = game.aliveSeats().filter((x) => x !== g.seat);
    if (!candidates.length) continue;
    // 询问查验目标；AI 失败兜底为第一个候选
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
 *
 * isWolf 的判据：角色类别是狼，且不是 hiddenwolf、也不是 admirer——
 * 后两者无论实际阵营如何都返回好人结果，这是规则约定而非实现细节。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
 */
async function seerStep(game) {
  const seers = game.aliveOfRole('seer');
  for (const s of seers) {
    // 候选：除自己以外的全部存活座位
    const candidates = game.aliveSeats().filter((x) => x !== s.seat);
    if (!candidates.length) continue;
    // 询问查验目标；AI 失败兜底为第一个候选
    const v = await askValidated(game, s.seat, { task: 'seer_check', candidates }, fb(() => ({ target: candidates[0] })));
    const target = game.player(v.target);
    const isWolf = target.role !== 'hiddenwolf' && target.role !== 'admirer' && ROLES[target.role].category === 'wolf';
    game.emit('seer_check', { actor: s.seat, visibleTo: [s.seat], data: { target: v.target, isWolf } });
  }
}

/**
 * 女巫用药行动（受自救规则及单夜单药限制）
 *
 * 必须先读 game.night.wolfKill（因此女巫步骤依赖狼人步骤）。可解救的前提是
 * 解药未用且当夜确实有刀口（killTarget > 0）；自救是否允许由 rules.witchSelfSave
 * 的 always / firstNight / noFirstNight 三档决定。用药即写回技能状态，
 * 保证同一夜不会重复用药、跨夜不会二次用药。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 行动完成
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
    // 询问用药；AI 失败兜底为不用药（不解救、不毒人）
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
 *
 * 伤害判据全部交给 resolveNightDamage（守卫/解救/连摄/毒杀等规则集中在那里），
 * 本函数只负责落定 pendingDeaths、留存 lastNightDeaths 快照，
 * 并把本夜行动折叠成下一夜需要的状态：lastDreamMap（连摄判定）、
 * charmMap（殉情关系）、activeCurse（白天加票，去重后按首次出现顺序）。
 *
 * @param {object} game - 对局实例
 * @returns {void} 无返回值，结果写回对局状态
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
  // 本夜诅咒去重后作为白天加票依据（同一目标被多次诅咒只算一次）
  game.activeCurse = [...new Set(curses.map((c) => c.target))];
}

/**
 * 夜晚阶段主状态机入口
 *
 * 执行顺序固定为：推进天数 → 重置本夜状态容器 → 广播 phase 事件 →
 * （次夜起）等待上一白天反思落盘 → 广播步骤清单 → 按 nightOrder 执行各步骤 →
 * 统一结算伤害。天数必须先加，后面的步骤与事件都以新天数记账。
 *
 * @param {object} game - 对局实例
 * @returns {Promise<void>} 夜晚阶段结束
 */
async function nightPhase(game) {
  if (typeof game.markAnchor === 'function') game.markAnchor('night');
  game.day++;
  game.phase = 'night';
  game.night = { guardActions: [], dreamActions: [], charmActions: [], curses: [], wolfKill: 0, saved: false, poisonTargets: [] };
  game.activeCurse = [];
  game.emit('phase', { data: { code: 'night', title: `第${game.day}夜 · 天黑请闭眼` } });

  if (game.day > 1 && typeof game.waitReflection === 'function') await game.waitReflection(game.day - 1);

  // 按规则夜序筛出本夜真正登场的步骤（未登记或 present 为假的直接跳过）
  const activeSteps = game.rules.nightOrder.filter((s) => NIGHT_STEPS[s] && NIGHT_STEPS[s].present(game));
  // 逐个广播步骤提示：index/total 供前端画进度，顺序即实际执行顺序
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
