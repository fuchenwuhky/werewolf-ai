/**
 * review.js — 局后复盘的事实抽取（AI 教练的事实层，P2-4）
 *
 * 分层理由：**事实由确定性代码算，AI 只负责把事实讲成人话**。
 *  ① 可测：不需要任何 LLM 就能断言"第 2 天你投了 5 号，5 号是狼"；
 *  ② 不会编：模型手里只有实测出来的日子/座位/角色，没有"记错局势"的空间；
 *  ③ 省钱：事实层零成本，只有最后成文才花一次调用（单 key 单并发下这点很重要）。
 *
 * 纯函数、无 IO、无 AI 依赖（engine 层不得反向依赖 ai 层，见 scripts/lint.js）。
 */
'use strict';
const { ROLES } = require('../rules/roles');
const { computeScores } = require('./score');
const { evaluateAssessments, extractTurningPoints } = require('./review-assessment');

const teamOf = (game, seat) => {
  const p = game.player(seat);
  if (!p || !p.role || !ROLES[p.role]) return null;
  // 整改 LOGIC-01：复盘归属用最终胜负阵营（暗恋者随绑定对象变动），不再读静态 ROLES.team
  return game.categoryOf(p) === 'wolf' ? 'wolf' : 'good';
};
const roleName = (role) => (role && ROLES[role] ? ROLES[role].name : role || '未知');
const nameOf = (game, seat) => {
  const p = game.player(seat);
  return p ? p.name : `${seat}号`;
};

/** 死亡台账（P1-6 引入）：比从事件流反推更完整（放逐不一定发 deaths 事件） */
function deathInfo(game, seat) {
  const p = game.player(seat);
  if (!p) return null;
  return { day: p.deathDay || null, cause: p.deathCause || null, alive: !!p.alive };
}

const CAUSE_CN = {
  wolf_kill: '被狼刀', vote_out: '被放逐', poison: '被女巫毒', shot: '被开枪带走', explode_self: '自爆', duel: '决斗出局',
};
const causeCn = (c) => CAUSE_CN[c] || c || '出局';

/**
 * 抽取人类座位（seat）的复盘事实。
 * 对局结束后角色已公开，因此这里可以放心使用真实阵营做"事后视角"的判定。
 */
/**
 * 提取全场被放逐出局的玩家信息
 *
 * @param {import('./game').Game} game - 对局实例
 * @returns {Array<{ day: number, seat: number, name: string, role: string, team: string }>}
 */
function _extractExiles(game) {
  const exiles = [];
  for (const p of game.players) {
    if (p.deathCause === 'vote_out' && p.deathDay) {
      exiles.push({ day: p.deathDay, seat: p.seat, name: p.name, role: p.role, team: teamOf(game, p.seat) });
    }
  }
  return exiles;
}

/**
 * 提取指定座位的公开投票记录
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @param {Map<number, object>} exileOfDay - 每日放逐映射
 * @returns {Array<object>}
 */
function _extractPlayerVotes(game, seat, exileOfDay) {
  const votes = [];
  const events = game.events || [];
  for (const e of events) {
    if (e.type !== 'vote_reveal' || !e.data || !Array.isArray(e.data.votes)) continue;
    const mine = e.data.votes.find((v) => v.seat === seat);
    if (!mine) continue;
    const abstained = !mine.target;
    const tTeam = abstained ? null : teamOf(game, mine.target);
    const ex = exileOfDay.get(e.day) || null;
    votes.push({
      day: e.day,
      phase: e.phase,
      stage: e.phase === 'pk' ? 'PK 轮' : e.phase === 'sheriff' ? '警长竞选' : '放逐投票',
      abstained,
      target: mine.target || 0,
      targetName: abstained ? null : nameOf(game, mine.target),
      targetRole: abstained ? null : (game.player(mine.target) || {}).role,
      targetTeam: tTeam,
      hitWolf: tTeam === 'wolf',
      exiledSeat: ex ? ex.seat : null,
      exiledWasMyTarget: !!(ex && !abstained && ex.seat === mine.target),
    });
  }
  return votes;
}

/**
 * 提取指定座位的白天公开发言统计
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {{ speeches: number, speechesByDay: Record<number, number> }}
 */
function _extractSpeeches(game, seat) {
  const speechesByDay = {};
  let speeches = 0;
  for (const e of game.events || []) {
    if (e.type === 'speech' && e.actor === seat && e.data && e.data.context === 'day') {
      speeches++;
      speechesByDay[e.day] = (speechesByDay[e.day] || 0) + 1;
    }
  }
  return { speeches, speechesByDay };
}

/**
 * 提取指定座位的技能动作执行明细
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @param {Map<number, number>} wolfKillTargetOn - 每日狼刀目标映射
 * @param {(day: number) => boolean} killedByWolfOn - 判定指定日狼刀是否得手
 * @param {string} myTeam - 玩家阵营 ('good' | 'wolf')
 * @returns {object}
 */
function _extractSkillActions(game, seat, wolfKillTargetOn, killedByWolfOn, myTeam) {
  const checks = [];
  const witchActs = [];
  const guards = [];
  const myKills = [];
  const shots = [];
  const duels = [];
  const explodes = [];
  for (const e of game.events || []) {
    const d = e.data || {};
    if (e.type === 'seer_check' && e.actor === seat && d.target) {
      checks.push({ day: e.day, target: d.target, targetName: nameOf(game, d.target), isWolf: !!d.isWolf, targetRole: (game.player(d.target) || {}).role });
    } else if (e.type === 'witch_action' && e.actor === seat) {
      const poison = d.poison || 0;
      witchActs.push({
        day: e.day,
        antidote: !!d.antidote,
        savedSeat: d.antidote ? (d.killTarget || null) : null,
        savedName: d.antidote && d.killTarget ? nameOf(game, d.killTarget) : null,
        poisonSeat: poison || null,
        poisonName: poison ? nameOf(game, poison) : null,
        poisonTeam: poison ? teamOf(game, poison) : null,
      });
    } else if (e.type === 'night_guard' && e.actor === seat) {
      const t = d.target || 0;
      const blocked = !!t && wolfKillTargetOn.get(e.day) === t && !killedByWolfOn(e.day);
      guards.push({ day: e.day, target: t || null, targetName: t ? nameOf(game, t) : null, blockedKill: blocked });
    } else if (e.type === 'wolf_kill' && myTeam === 'wolf' && d.target) {
      const victim = game.player(d.target) || {};
      myKills.push({
        day: e.day,
        target: d.target,
        targetName: nameOf(game, d.target),
        targetRole: victim.role,
        succeeded: victim.deathCause === 'wolf_kill' && victim.deathDay === e.day,
      });
    } else if (e.type === 'shoot' && e.actor === seat && d.target) {
      shots.push({ day: e.day, target: d.target, targetName: nameOf(game, d.target), targetTeam: teamOf(game, d.target), hitWolf: teamOf(game, d.target) === 'wolf' });
    } else if (e.type === 'duel' && e.actor === seat && d.target) {
      duels.push({ day: e.day, target: d.target, targetName: nameOf(game, d.target), targetTeam: teamOf(game, d.target), hitWolf: teamOf(game, d.target) === 'wolf' });
    } else if (e.type === 'explode' && e.actor === seat) {
      explodes.push({ day: e.day, target: d.target || null, targetName: d.target ? nameOf(game, d.target) : null });
    }
  }
  return { checks, witchActs, guards, myKills, shots, duels, explodes };
}

/**
 * 提取指定座位的警长竞选与当选状态
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {{ ran: boolean, elected: boolean, day: number|null }}
 */
function _extractSheriffInfo(game, seat) {
  let sheriff = { ran: false, elected: false, day: null };
  for (const e of game.events || []) {
    if (e.type === 'sheriff_run' && e.actor === seat) sheriff = { ...sheriff, ran: !!e.data.run, day: e.day };
    if (e.type === 'sheriff_elected' && e.data && e.data.seat === seat) sheriff = { ...sheriff, elected: true, day: e.day };
  }
  return sheriff;
}

/**
 * 抽取人类座位（seat）的复盘事实
 * 对局结束后角色已公开，因此这里可以放心使用真实阵营做"事后视角"的判定。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 目标玩家座位号
 * @returns {object|null} 复盘事实结构体，若座位无效返回 null
 */
function reviewFacts(game, seat) {
  const me = game.player(seat);
  if (!me) return null;
  const myTeam = teamOf(game, seat);
  const events = game.events || [];
  const scores = computeScores(game);
  const myRow = scores.rows.find((r) => r.seat === seat) || null;

  // 死亡台账与狼刀目标提取
  const exiles = _extractExiles(game);
  const exileOfDay = new Map(exiles.map((e) => [e.day, e]));
  const killedByWolfOn = (day) => game.players.some((p) => p.deathCause === 'wolf_kill' && p.deathDay === day);
  const wolfKillTargetOn = new Map();
  for (const e of events) {
    if (e.type === 'wolf_kill' && e.data && e.data.target) wolfKillTargetOn.set(e.day, e.data.target);
  }

  // 投票、发言、技能与警长信息提取
  const votes = _extractPlayerVotes(game, seat, exileOfDay);
  const { speeches, speechesByDay } = _extractSpeeches(game, seat);
  const skills = _extractSkillActions(game, seat, wolfKillTargetOn, killedByWolfOn, myTeam);
  const sheriff = _extractSheriffInfo(game, seat);

  // 事后视角的得失评估
  const assessments = evaluateAssessments({
    votes,
    checks: skills.checks,
    witchActs: skills.witchActs,
    guards: skills.guards,
    myKills: skills.myKills,
    shots: skills.shots,
    duels: skills.duels,
    explodes: skills.explodes,
    myTeam,
    seat,
    game,
    roleName,
    teamOf,
  });

  const turningPoints = extractTurningPoints(game, exiles, roleName, causeCn);
  const death = deathInfo(game, seat);

  return {
    gameId: game.id,
    contentLocale: game.contentLocale || 'zh-CN',
    finished: !!game.finished,
    winner: game.winner || null,
    winReason: game.winReason || null,
    days: game.day || 0,
    seat,
    name: me.name,
    role: me.role,
    roleName: roleName(me.role),
    team: myTeam,
    teamCn: myTeam === 'wolf' ? '狼人阵营' : game.categoryOf(me) === 'god' ? '神职阵营' : '村民阵营',
    won: (game.winner === 'good' || game.winner === 'wolf') && (myTeam === 'wolf') === (game.winner === 'wolf'),
    death,
    deathDesc: death.alive ? '存活到最后' : `第${death.day}天${causeCn(death.cause)}`,
    score: myRow ? { total: myRow.score, details: myRow.details, detailEntries: myRow.detailEntries } : null,
    mvp: scores.mvp ? { seat: scores.mvp.seat, name: scores.mvp.name, role: scores.mvp.role, roleName: roleName(scores.mvp.role), score: scores.mvp.score } : null,
    speeches,
    speechesByDay,
    sheriff,
    votes,
    checks: skills.checks,
    witchActs: skills.witchActs,
    guards: skills.guards,
    kills: skills.myKills,
    shots: skills.shots,
    duels: skills.duels,
    explodes: skills.explodes,
    missteps: assessments.missteps,
    highlights: assessments.highlights,
    notes: assessments.notes,
    assessmentEntries: assessments.assessmentEntries,
    exiles,
    turningPoints: turningPoints.slice(0, 24),
  };
}

/** 全局唯一的人类座位（单人对局的教练对象）；找不到返回 null */
function humanSeatOf(game) {
  const p = (game.players || []).find((x) => x.isHuman);
  return p ? p.seat : null;
}

module.exports = { reviewFacts, humanSeatOf, roleName, causeCn, CAUSE_CN };
