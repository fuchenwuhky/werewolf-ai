/**
 * score.js — 对局评分（借鉴 AIWolfGame 的 MVP 量化体系，规则针对本项目角色调整）
 *
 * 纯函数：从终局状态 + 全量事件流计算每个玩家的得分明细。只在对局结束后调用。
 * 维度：胜负 / 存活 / 发言参与 / 放逐投票准确率 / 技能价值。
 */
'use strict';
const { ROLES } = require('../rules/roles');

/**
 * 初始化所有玩家的初始得分记录行
 *
 * @param {import('./game').Game} game - 对局实例
 * @returns {Map<number, object>} 座位号到得分行对象的映射表
 */
function _initScoreRows(game) {
  const rows = new Map();
  for (const p of game.players) {
    rows.set(p.seat, {
      seat: p.seat,
      name: p.name,
      role: p.role,
      team: game.factionOf(p),
      alive: p.alive,
      score: 0,
      details: [],
      detailEntries: [],
      _speeches: 0,
      _votes: [],
      _checks: 0,
      _checksHit: 0,
      _guards: [],
      _kills: [],
    });
  }
  return rows;
}

/**
 * 从全量事件流中抽取发言、投票、技能与死亡台账统计
 *
 * @param {Array<object>} events - 对局事件列表
 * @param {Map<number, object>} rows - 座位得分行映射
 * @returns {{ dayWolfKill: Map<number, number>, dayGuard: Map<number, number>, dayDeaths: Map<number, string[]> }}
 */
function _extractScoreAggregates(events, rows) {
  const dayWolfKill = new Map();
  const dayGuard = new Map();
  const dayDeaths = new Map();

  for (const e of events) {
    const d = e.data || {};
    if (e.type === 'speech' && d.context === 'day') {
      const r = rows.get(e.actor);
      if (r) r._speeches++;
    } else if (e.type === 'vote_cast' && (e.phase === 'vote' || e.phase === 'pk')) {
      const r = rows.get(e.actor);
      if (r && d.target) r._votes.push(d.target);
    } else if (e.type === 'wolf_kill' && d.target) {
      dayWolfKill.set(e.day, d.target);
    } else if (e.type === 'night_guard' && d.target) {
      dayGuard.set(e.day, d.target);
    } else if (e.type === 'deaths') {
      dayDeaths.set(e.day, (d.deaths || []).map((x) => x.cause));
    } else if (e.type === 'seer_check') {
      const r = rows.get(e.actor);
      if (r) {
        r._checks++;
        if (d.isWolf) r._checksHit++;
      }
    } else if (e.type === 'gargoyle_check') {
      const r = rows.get(e.actor);
      if (r) {
        r._checks++;
        if (d.role && ROLES[d.role] && ROLES[d.role].category !== 'wolf') r._checksHit++;
      }
    }
  }

  return { dayWolfKill, dayGuard, dayDeaths };
}

/**
 * 统计狼队成功刀死玩家的夜数
 *
 * @param {Map<number, string[]>} dayDeaths - 每日公布的死因数组映射
 * @param {Map<number, number>} dayWolfKill - 每日狼刀目标映射
 * @returns {number} 狼刀命中得手总次数
 */
function _countWolfKillHits(dayDeaths, dayWolfKill) {
  let hits = 0;
  for (const [day, causes] of dayDeaths) {
    if (causes.includes('wolf_kill') && dayWolfKill.has(day)) hits++;
  }
  return hits;
}

/**
 * 针对具体角色计算技能价值评分
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} role - 角色配置元数据
 * @param {Array<object>} events - 对局事件流
 * @param {import('./game').Game} game - 对局实例
 * @param {Map<number, number>} dayGuard - 每日守护目标
 * @param {Map<number, number>} dayWolfKill - 每日狼刀目标
 * @param {Map<number, string[]>} dayDeaths - 每日死因记录
 * @param {number} wolfKillHits - 狼队得手夜数
 * @param {(seat: number, pts: number, why: string, code: string, params?: object) => void} add - 加分回调
 */
function _scoreRoleSkills(r, role, events, game, dayGuard, dayWolfKill, dayDeaths, wolfKillHits, add) {
  if (r.role === 'seer' && r._checksHit) {
    add(r.seat, r._checksHit * 5, `验出狼 ${r._checksHit} 次`, 'check_hits', { n: r._checksHit });
  }
  if (r.role === 'gargoyle' && r._checksHit) {
    add(r.seat, r._checksHit * 4, `验出好人身份 ${r._checksHit} 次`, 'gargoyle_check_hits', { n: r._checksHit });
  }
  if (role.team === 'wolf' && wolfKillHits) {
    add(r.seat, wolfKillHits * 3, `狼刀得手 ${wolfKillHits} 夜（全队共享）`, 'wolf_hits', { n: wolfKillHits });
  }
  if (r.role === 'witch') {
    for (const e of events) {
      const d = e.data || {};
      if (e.actor !== r.seat) continue;
      if (e.type === 'witch_action' && d.antidote && d.killTarget) {
        add(r.seat, 3, '解药救人', 'antidote');
      }
      if (e.type === 'witch_action' && d.poison) {
        const tp = game.player(d.poison);
        add(r.seat, tp && game.factionOf(tp) === 'wolf' ? 10 : -10, `毒${tp && game.factionOf(tp) === 'wolf' ? '中狼' : '错人'}`, tp && game.factionOf(tp) === 'wolf' ? 'poison_wolf' : 'poison_good');
      }
    }
  }
  if (r.role === 'hunter') {
    for (const e of events) {
      const d = e.data || {};
      if (e.type === 'shoot' && e.actor === r.seat && d.target) {
        const tp = game.player(d.target);
        add(r.seat, tp && game.factionOf(tp) === 'wolf' ? 10 : -10, `枪${tp && game.factionOf(tp) === 'wolf' ? '中狼' : '错好人'}`, tp && game.factionOf(tp) === 'wolf' ? 'shot_wolf' : 'shot_good');
      }
    }
  }
  if (r.role === 'knight') {
    for (const e of events) {
      const d = e.data || {};
      if (e.type === 'duel' && e.actor === r.seat && d.target) {
        const tp = game.player(d.target);
        add(r.seat, tp && game.factionOf(tp) === 'wolf' ? 10 : -5, `决斗${tp && game.factionOf(tp) === 'wolf' ? '成功' : '失误'}`, tp && game.factionOf(tp) === 'wolf' ? 'duel_win' : 'duel_fail');
      }
    }
  }
  if (r.role === 'guard') {
    let savedNights = 0;
    for (const [day, target] of dayGuard) {
      const kill = dayWolfKill.get(day);
      const deaths = dayDeaths.get(day) || [];
      if (kill && kill === target && !deaths.includes('wolf_kill')) savedNights++;
    }
    if (savedNights) add(r.seat, savedNights * 5, `守刀成功 ${savedNights} 夜`, 'guard', { n: savedNights });
  }
  if (r.role === 'whitewolfking') {
    for (const e of events) {
      if (e.type === 'explode' && e.actor === r.seat && e.data && e.data.target) {
        add(r.seat, 8, '自爆带走一人', 'explode');
      }
    }
  }
  if (r.role === 'idiot') {
    if (events.some((e) => e.type === 'idiot_save' && e.data.seat === r.seat)) {
      add(r.seat, 5, '白痴翻牌免死', 'idiot');
    }
  }
}

/**
 * 纯函数计算对局评分与 MVP
 * 从终局状态 + 全量事件流计算每个玩家的得分明细。
 *
 * @param {import('./game').Game} game - 对局实例
 * @returns {{ rows: Array<object>, mvp: object|null, title: string }}
 */
function computeScores(game) {
  const events = game.events;
  const rows = _initScoreRows(game);

  const add = (seat, pts, why, code, params = {}) => {
    const r = rows.get(seat);
    if (!r) return;
    r.score += pts;
    if (why) {
      const original = `${pts > 0 ? '+' : ''}${pts} ${why}`;
      r.details.push(original);
      r.detailEntries.push({ points: pts, code, params, original });
    }
  };

  const { dayWolfKill, dayGuard, dayDeaths } = _extractScoreAggregates(events, rows);
  const wolfKillHits = _countWolfKillHits(dayDeaths, dayWolfKill);

  for (const r of rows.values()) {
    const role = ROLES[r.role];
    const won = (game.winner === 'good' || game.winner === 'wolf') && (game.factionOf(game.player(r.seat)) === 'wolf') === (game.winner === 'wolf');
    if (won) add(r.seat, 20, '阵营获胜', 'win');
    if (r.alive) add(r.seat, 10, '存活到最后', 'survive');

    // 发言参与（封顶 8 分）
    if (r._speeches) add(r.seat, Math.min(8, r._speeches), `发言 ${r._speeches} 次`, 'speech', { n: r._speeches });

    // 放逐投票准确率
    let voteHits = 0;
    for (const t of r._votes) {
      const tp = game.player(t);
      if (tp && game.factionOf(tp) === 'wolf') voteHits++;
    }
    if (voteHits) add(r.seat, voteHits * 6, `投中狼 ${voteHits} 次`, 'vote_hits', { n: voteHits });

    // 技能价值
    _scoreRoleSkills(r, role, events, game, dayGuard, dayWolfKill, dayDeaths, wolfKillHits, add);
  }

  const list = [...rows.values()].map((r) => ({
    seat: r.seat,
    name: r.name,
    role: r.role,
    team: r.team,
    alive: r.alive,
    score: r.score,
    details: r.details,
    detailEntries: r.detailEntries,
  }));
  list.sort((a, b) => b.score - a.score);
  const mvp = list[0] || null;
  return { rows: list, mvp, title: mvp ? `本局 MVP：${mvp.seat}号 ${mvp.name}（${ROLES[mvp.role].name}，${mvp.score} 分）` : '' };
}

module.exports = { computeScores };
