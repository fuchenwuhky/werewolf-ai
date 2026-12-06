/**
 * @file review-assessment.js - 局后复盘得失评估与关键转折点计算
 * @description 结合玩家视角、阵营胜负与局势演化，生成得失评价、高光/失误事实记录及转折点列表。
 */
'use strict';

/** 评估投票得失（含弃票、警长竞选与放逐投票） */
function assessVotes(ctx, votes) {
  const iAmWolf = ctx.myTeam === 'wolf';
  for (const v of votes) {
    const where = `第${v.day}天${v.stage}投给 ${v.target}号${v.targetName}（${ctx.roleName(v.targetRole)}）`;
    if (v.abstained) {
      ctx.addFact('notes', `第${v.day}天${v.stage}：没有投票（弃票、失去投票权或已出局）`, 'vote_abstain', v);
      continue;
    }
    if (v.phase === 'sheriff') {
      const ally = v.targetTeam === ctx.myTeam;
      ctx.addFact(ally ? 'highlights' : 'missteps', `${where} —— 支持${ally ? '本方' : '敌方'}警长候选人`, ally ? 'sheriff_ally' : 'sheriff_enemy', v);
      continue;
    }
    assessExileVote(ctx, v, where, iAmWolf);
  }
}

/** 评估单次放逐投票的得失 */
function assessExileVote(ctx, v, where, iAmWolf) {
  if (ctx.helpsMe(v.targetTeam)) {
    const suffix = v.exiledWasMyTarget ? '，且目标当天被放逐' : '';
    const text = iAmWolf ? `${where} —— 投向${ctx.allyCn(v.targetTeam)}，符合狼队利益${suffix}` : `${where} —— 投中狼人`;
    ctx.addFact('highlights', text, 'vote_enemy', v);
  } else if (v.target === ctx.seat) {
    ctx.addFact('notes', `${where} —— 投给了自己`, 'vote_self', v);
  } else if (iAmWolf) {
    ctx.addFact('notes', `${where} —— 投了自己队友${v.exiledWasMyTarget ? '，且当天被放逐的就是他' : ''}（若是为藏身份的倒钩，可能是有意为之）`, 'vote_teammate', v);
  } else {
    ctx.addFact('missteps', `${where} —— 投到了好人${v.exiledWasMyTarget ? '，且当天被放逐的就是他' : ''}`, 'vote_ally', v);
  }
}

/** 评估预言家查验与守卫守护 */
function assessChecksAndGuards(ctx, checks, guards) {
  for (const c of checks) {
    const where = `第${c.day}夜查验 ${c.target}号${c.targetName}（${ctx.roleName(c.targetRole)}）`;
    if (c.isWolf) ctx.addFact('highlights', `${where} —— 验出狼人`, 'check_wolf', c);
    else ctx.addFact('notes', `${where} —— 查验结果为非狼，不代表准确身份或最终阵营`, 'check_good', c);
  }
  for (const gd of guards) {
    const where = `第${gd.day}夜守护 ${gd.target}号${gd.targetName}`;
    if (gd.blockedKill) ctx.addFact('highlights', `${where} —— 守中刀口且未记录狼刀死亡，不能单独归因于守护`, 'guard_block', gd);
    else if (gd.target) ctx.addFact('notes', `${where} —— 未确认挡下狼刀`, 'guard_no_block', gd);
  }
}

/** 评估女巫解药与毒药使用 */
function assessWitchActs(ctx, witchActs) {
  for (const w of witchActs) {
    if (w.antidote && w.savedSeat) {
      const savedTeam = ctx.teamOf(ctx.game, w.savedSeat);
      const savedRole = (ctx.game.player(w.savedSeat) || {}).role;
      const where = `第${w.day}夜对 ${w.savedSeat}号${w.savedName}（${ctx.roleName(savedRole)}）使用解药`;
      const params = { ...w, target: w.savedSeat, targetRole: savedRole };
      if (!ctx.helpsMe(savedTeam)) ctx.addFact('highlights', where, 'save_ally', params);
      else ctx.addFact('missteps', `${where} —— 解药用于敌方（${ctx.allyCn(savedTeam)}）`, 'save_enemy', params);
    }
    if (w.poisonSeat) {
      const poisonRole = (ctx.game.player(w.poisonSeat) || {}).role;
      const where = `第${w.day}夜对 ${w.poisonSeat}号${w.poisonName}（${ctx.roleName(poisonRole)}）使用毒药`;
      const params = { ...w, target: w.poisonSeat, targetRole: poisonRole };
      if (ctx.helpsMe(w.poisonTeam)) ctx.addFact('highlights', `${where} —— 毒药目标是敌方`, 'poison_enemy', params);
      else ctx.addFact('missteps', `${where} —— 毒药目标是己方`, 'poison_ally', params);
    }
  }
}

/** 评估单次定向攻击（开枪/决斗） */
function assessTargetedStrike(ctx, item, verb, codePrefix) {
  const targetRole = (ctx.game.player(item.target) || {}).role;
  const targetLabel = `${item.target}号${item.targetName}（${ctx.roleName(targetRole)}）`;
  const where = verb === '开枪' ? `第${item.day}天向 ${targetLabel}开枪` : `第${item.day}天决斗 ${targetLabel}`;
  const enemy = ctx.helpsMe(item.targetTeam);
  ctx.addFact(enemy ? 'highlights' : 'missteps', `${where} —— ${verb}目标是${enemy ? '敌方' : '己方'}`, `${codePrefix}_${enemy ? 'enemy' : 'ally'}`, item);
}

/** 评估狼刀、开枪、决斗与自爆记录 */
function assessCombatActions(ctx, actions) {
  for (const k of actions.myKills) {
    const where = `第${k.day}夜狼队刀 ${k.target}号${k.targetName}（${ctx.roleName(k.targetRole)}）`;
    const text = k.succeeded ? `${where} —— 得手` : `${where} —— 未造成狼刀死亡`;
    ctx.addFact(k.succeeded ? 'highlights' : 'notes', text, k.succeeded ? 'kill_success' : 'kill_no_death', k);
  }
  for (const s of actions.shots) assessTargetedStrike(ctx, s, '开枪', 'shot');
  for (const d of actions.duels) assessTargetedStrike(ctx, d, '决斗', 'duel');
  for (const x of actions.explodes) {
    ctx.addFact('notes', `第${x.day}天自爆${x.target ? `并带走 ${x.target}号${x.targetName}` : ''}`, 'self_reveal', x);
  }
}

/**
 * 事后视角的得失评价与高光/失误/说明条目生成
 *
 * @param {object} params
 * @param {Array<object>} params.votes - 投票列表
 * @param {Array<object>} params.checks - 查验列表
 * @param {Array<object>} params.witchActs - 女巫行动列表
 * @param {Array<object>} params.guards - 守卫守护列表
 * @param {Array<object>} params.myKills - 狼刀列表
 * @param {Array<object>} params.shots - 猎人开枪列表
 * @param {Array<object>} params.duels - 骑士决斗列表
 * @param {Array<object>} params.explodes - 自爆列表
 * @param {string} params.myTeam - 玩家阵营
 * @param {number} params.seat - 座位号
 * @param {import('./game').Game} params.game - 对局实例
 * @param {(role: string) => string} params.roleName - 角色名格式化函数
 * @param {(game: any, seat: number) => string|null} params.teamOf - 阵营计算函数
 * @returns {{ highlights: string[], missteps: string[], notes: string[], assessmentEntries: { highlights: object[], missteps: object[], notes: object[] } }}
 */
function evaluateAssessments({ votes, checks, witchActs, guards, myKills, shots, duels, explodes, myTeam, seat, game, roleName, teamOf }) {
  /** 该阵营是否在帮“我”这一方 */
  function helpsMe(t) { return (t === 'wolf') !== (myTeam === 'wolf'); }
  /** 阵营的中文名 */
  function allyCn(t) { return t === 'wolf' ? '狼人' : '好人'; }
  const missteps = [];
  const highlights = [];
  const notes = [];
  const assessmentEntries = { highlights: [], missteps: [], notes: [] };
  const buckets = { highlights, missteps, notes };
  /** 记录一条可展示事实及其结构化条目 */
  function addFact(bucket, text, code, params) {
    buckets[bucket].push(text);
    assessmentEntries[bucket].push({ code, ...params });
  }
  const ctx = { myTeam, seat, game, roleName, teamOf, helpsMe, allyCn, addFact };
  assessVotes(ctx, votes);
  assessChecksAndGuards(ctx, checks, guards);
  assessWitchActs(ctx, witchActs);
  assessCombatActions(ctx, { myKills, shots, duels, explodes });
  return { highlights, missteps, notes, assessmentEntries };
}

/** 按“第N天”里的数字升序 */
function byDay(a, b) {
  return (parseInt(a.slice(1), 10) || 0) - (parseInt(b.slice(1), 10) || 0);
}

/**
 * 提取全局转折点事件（放逐与狼刀死亡）
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {Array<object>} exiles - 放逐列表
 * @param {(role: string) => string} roleName - 角色名格式化函数
 * @param {(cause: string) => string} causeCn - 出局原因格式化函数
 * @returns {string[]} 按日排序的转折点文字列表
 */
function extractTurningPoints(game, exiles, roleName, causeCn) {
  const turningPoints = [];
  for (const ex of exiles) {
    turningPoints.push(`第${ex.day}天放逐 ${ex.seat}号${ex.name}（${roleName(ex.role)}${ex.team === 'wolf' ? '，狼人' : '，好人'}）`);
  }
  for (const p of game.players) {
    if (p.deathCause === 'wolf_kill' && p.deathDay) turningPoints.push(`第${p.deathDay}夜 ${p.seat}号${p.name}（${roleName(p.role)}）${causeCn(p.deathCause)}`);
  }
  turningPoints.sort(byDay);
  return turningPoints;
}

module.exports = {
  evaluateAssessments,
  extractTurningPoints,
};
