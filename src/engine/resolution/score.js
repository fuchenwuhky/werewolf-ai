/**
 * score.js — 对局评分（借鉴 AIWolfGame 的 MVP 量化体系，规则针对本项目角色调整）
 *
 * 纯函数：从终局状态 + 全量事件流计算每个玩家的得分明细。只在对局结束后调用。
 * 维度：胜负 / 存活 / 发言参与 / 放逐投票准确率 / 技能价值。
 *
 * **行为契约（改动即为口径变更，不是重构）**：
 *  ① 每项权重与封顶值固定（见各评分函数的注释）；
 *  ② 加分是**顺序累加**，明细数组顺序 = 加分调用顺序，浮点累加顺序不可调整；
 *  ③ 只读事件流与终局状态，不消耗随机数、不发射事件、不改对局对象。
 */
'use strict';
const { ROLES } = require('../rules/roles');

/**
 * 初始化所有玩家的初始得分记录行
 *
 * 约定：行按 `game.players` 顺序插入 Map（决定同分时的展示顺序）；
 * 下划线字段是内部统计，不对外输出（见 `_buildScoreList`）。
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
 * 累计一次白天公开发言。
 *
 * 约定：只认 `context === 'day'` 的发言（夜间狼队对话、遗言不计入发言参与分）。
 *
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {Map<number, object>} rows - 座位得分行映射
 * @returns {boolean} 是否已消费该事件
 */
function _takeSpeech(e, d, rows) {
  if (e.type !== 'speech' || d.context !== 'day') return false;
  const r = rows.get(e.actor);
  if (r) r._speeches++;
  return true;
}

/**
 * 收集一次放逐投票的票向。
 *
 * 约定：只认 `vote` 与 `pk` 两个阶段的 `vote_cast`；无目标的票（弃票）不入账，
 * 因此弃票既不加分也不减分。
 *
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {Map<number, object>} rows - 座位得分行映射
 * @returns {boolean} 是否已消费该事件
 */
function _takeVote(e, d, rows) {
  if (e.type !== 'vote_cast') return false;
  if (e.phase === 'vote' || e.phase === 'pk') {
    const r = rows.get(e.actor);
    if (r && d.target) r._votes.push(d.target);
  }
  return true;
}

/**
 * 采集夜间狼刀与守护目标。
 *
 * 约定：同一天重复记录时后写覆盖先写；无目标的记录（空刀/空守）不入账。
 *
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {Map<number, number>} dayWolfKill - 每日狼刀目标映射（写出）
 * @param {Map<number, number>} dayGuard - 每日守护目标映射（写出）
 * @returns {boolean} 是否已消费该事件
 */
function _takeNightTargets(e, d, dayWolfKill, dayGuard) {
  if (e.type === 'wolf_kill' && d.target) {
    dayWolfKill.set(e.day, d.target);
    return true;
  }
  if (e.type === 'night_guard' && d.target) {
    dayGuard.set(e.day, d.target);
    return true;
  }
  return false;
}

/**
 * 记录当日公布的死因清单。
 *
 * 约定：只保留 cause 字段（供判定"当夜是否有狼刀致死"），缺 deaths 数组时记为空数组。
 *
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {Map<number, string[]>} dayDeaths - 每日死因映射（写出）
 * @returns {boolean} 是否已消费该事件
 */
function _takeDeaths(e, d, dayDeaths) {
  if (e.type !== 'deaths') return false;
  // 死因清单只保留 cause 字段，顺序与事件一致
  dayDeaths.set(e.day, (d.deaths || []).map((x) => x.cause));
  return true;
}

/**
 * 判断石像鬼查验是否命中好人身份。
 *
 * 约定：以角色目录的 category 判定"非狼"（不是最终阵营），未知角色不算命中。
 *
 * @param {object} d - 事件数据
 * @returns {boolean} 是否为非狼身份
 */
function _isGoodCheckHit(d) {
  return !!(d.role && ROLES[d.role] && ROLES[d.role].category !== 'wolf');
}

/**
 * 累计查验次数与命中次数。
 *
 * 约定：预言家按 `isWolf` 记命中；石像鬼按"验出非狼身份"记命中（见 `_isGoodCheckHit`）；
 * 两者共用同一对计数器，因此同一玩家只会走其中一条分支。
 *
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {Map<number, object>} rows - 座位得分行映射
 * @returns {boolean} 是否已消费该事件
 */
function _takeChecks(e, d, rows) {
  const isSeer = e.type === 'seer_check';
  if (!isSeer && e.type !== 'gargoyle_check') return false;
  const r = rows.get(e.actor);
  if (r) {
    r._checks++;
    if (isSeer) {
      if (d.isWolf) r._checksHit++;
    } else if (_isGoodCheckHit(d)) r._checksHit++;
  }
  return true;
}

/**
 * 从全量事件流中抽取发言、投票、技能与死亡台账统计
 *
 * 提取范围与旧实现逐条一致：白天发言、vote/pk 投票、狼刀、守护、死亡公布、预言家与石像鬼查验。
 * 事件类型互斥，因此按类型分派不改变统计结果；事件流顺序即各统计的累加顺序。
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
    if (_takeSpeech(e, d, rows)) continue;
    if (_takeVote(e, d, rows)) continue;
    if (_takeNightTargets(e, d, dayWolfKill, dayGuard)) continue;
    if (_takeDeaths(e, d, dayDeaths)) continue;
    _takeChecks(e, d, rows);
  }

  return { dayWolfKill, dayGuard, dayDeaths };
}

/**
 * 统计狼队成功刀死玩家的夜数
 *
 * 约定：需要"当日死因含 wolf_kill"且"当日有狼刀记录"同时成立；
 * 该值是全队共享的加分基数，不区分具体是哪只狼提的刀。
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
 * 判断某座位在终局阵营下是否属于狼人阵营。
 *
 * 约定：座位不存在或阵营无法判定时返回 false（不给分也不扣分）。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {boolean} 是否狼人阵营
 */
function _isWolfTarget(game, seat) {
  const tp = game.player(seat);
  return !!(tp && game.factionOf(tp) === 'wolf');
}

/**
 * 统计该玩家放逐票中投向狼人阵营的次数。
 *
 * 约定：按投票事件条数计（同一天重复投票也各计一次），弃票不入账因此不参与统计。
 *
 * @param {object} r - 玩家得分行对象
 * @param {import('./game').Game} game - 对局实例
 * @returns {number} 投中狼的次数
 */
function _countVoteHits(r, game) {
  let hits = 0;
  // 逐票判定：目标存在且终局阵营为狼才计一次命中
  for (const t of r._votes) {
    if (_isWolfTarget(game, t)) hits++;
  }
  return hits;
}

/**
 * 查验类角色（预言家／石像鬼）的验人命中加分。
 *
 * 权重：预言家每验出一狼 +5；石像鬼每验出一个非狼身份 +4。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 * @returns {boolean} 是否命中查验类加分
 */
function _scoreCheckHits(r, ctx) {
  if (r.role === 'seer' && r._checksHit) {
    ctx.add(r.seat, r._checksHit * 5, `验出狼 ${r._checksHit} 次`, 'check_hits', { n: r._checksHit });
    return true;
  }
  if (r.role === 'gargoyle' && r._checksHit) {
    ctx.add(r.seat, r._checksHit * 4, `验出好人身份 ${r._checksHit} 次`, 'gargoyle_check_hits', { n: r._checksHit });
    return true;
  }
  return false;
}

/**
 * 狼队共享的刀人得手加分。
 *
 * 权重：每得手一夜 +3，全队每名狼各计一次（不按提刀人分摊）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} role - 角色配置元数据
 * @param {object} ctx - 技能评分上下文
 */
function _scoreWolfTeam(r, role, ctx) {
  if (role.team === 'wolf' && ctx.wolfKillHits) {
    ctx.add(r.seat, ctx.wolfKillHits * 3, `狼刀得手 ${ctx.wolfKillHits} 夜（全队共享）`, 'wolf_hits', { n: ctx.wolfKillHits });
  }
}

/**
 * 女巫用毒的加减分。
 *
 * 权重：毒中狼人阵营 +10；毒到好人阵营 -10。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 * @param {number} target - 毒药目标座位
 */
function _addPoisonScore(r, ctx, target) {
  const hitWolf = _isWolfTarget(ctx.game, target);
  ctx.add(r.seat, hitWolf ? 10 : -10, `毒${hitWolf ? '中狼' : '错人'}`, hitWolf ? 'poison_wolf' : 'poison_good');
}

/**
 * 女巫技能评分。
 *
 * 权重：每次解药救人 +3（需同时有解药标记与刀口目标）；毒药按 `_addPoisonScore` 计。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreWitch(r, ctx) {
  for (const e of ctx.events) {
    const d = e.data || {};
    if (e.actor !== r.seat) continue;
    if (e.type === 'witch_action' && d.antidote && d.killTarget) {
      ctx.add(r.seat, 3, '解药救人', 'antidote');
    }
    if (e.type === 'witch_action' && d.poison) {
      _addPoisonScore(r, ctx, d.poison);
    }
  }
}

/**
 * 猎人技能评分。
 *
 * 权重：开枪命中狼人阵营 +10；打到好人阵营 -10。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreHunter(r, ctx) {
  for (const e of ctx.events) {
    const d = e.data || {};
    if (e.type !== 'shoot' || e.actor !== r.seat || !d.target) continue;
    const hitWolf = _isWolfTarget(ctx.game, d.target);
    ctx.add(r.seat, hitWolf ? 10 : -10, `枪${hitWolf ? '中狼' : '错好人'}`, hitWolf ? 'shot_wolf' : 'shot_good');
  }
}

/**
 * 骑士技能评分。
 *
 * 权重：决斗命中狼人阵营 +10；决斗好人阵营 -5（失误扣分比猎人轻）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreKnight(r, ctx) {
  for (const e of ctx.events) {
    const d = e.data || {};
    if (e.type !== 'duel' || e.actor !== r.seat || !d.target) continue;
    const hitWolf = _isWolfTarget(ctx.game, d.target);
    ctx.add(r.seat, hitWolf ? 10 : -5, `决斗${hitWolf ? '成功' : '失误'}`, hitWolf ? 'duel_win' : 'duel_fail');
  }
}

/**
 * 判定某夜守护是否真的挡下狼刀。
 *
 * 约定：守护目标与当夜狼刀目标一致，且当日死因里没有狼刀，才算守刀成功。
 *
 * @param {object} ctx - 技能评分上下文
 * @param {number} day - 天数
 * @param {number} target - 守护目标座位
 * @returns {boolean} 是否挡下狼刀
 */
function _guardSavedNight(ctx, day, target) {
  const kill = ctx.dayWolfKill.get(day);
  const deaths = ctx.dayDeaths.get(day) || [];
  return !!(kill && kill === target && !deaths.includes('wolf_kill'));
}

/**
 * 守卫技能评分。
 *
 * 权重：每成功守刀一夜 +5（`_guards` 原始记录未参与计分，沿用旧口径）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreGuard(r, ctx) {
  let savedNights = 0;
  for (const [day, target] of ctx.dayGuard) {
    if (_guardSavedNight(ctx, day, target)) savedNights++;
  }
  if (savedNights) ctx.add(r.seat, savedNights * 5, `守刀成功 ${savedNights} 夜`, 'guard', { n: savedNights });
}

/**
 * 白狼王技能评分。
 *
 * 权重：自爆并带走一人 +8（无目标自爆不计分）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreWhiteWolfKing(r, ctx) {
  for (const e of ctx.events) {
    if (e.type === 'explode' && e.actor === r.seat && e.data && e.data.target) {
      ctx.add(r.seat, 8, '自爆带走一人', 'explode');
    }
  }
}

/**
 * 白痴技能评分。
 *
 * 权重：翻牌免死 +5，整局最多计一次（存在即加分，不按次数累加）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} ctx - 技能评分上下文
 */
function _scoreIdiot(r, ctx) {
  // 逐事件判断是否存在"白痴翻牌免死"记录（只认本座位的记录）
  const saved = ctx.events.some((e) => e.type === 'idiot_save' && e.data.seat === r.seat);
  if (saved) ctx.add(r.seat, 5, '白痴翻牌免死', 'idiot');
}

/**
 * 角色专属技能评分函数表。
 *
 * 角色互斥（一个玩家只有一个角色），因此查表命中即唯一，表内顺序不影响结果；
 * 与角色无关的"查验命中"和"狼队共享"两项在 `_scoreRoleSkills` 里按固定先后单独处理。
 */
const ROLE_SKILL_SCORERS = new Map([
  ['witch', _scoreWitch],
  ['hunter', _scoreHunter],
  ['knight', _scoreKnight],
  ['guard', _scoreGuard],
  ['whitewolfking', _scoreWhiteWolfKing],
  ['idiot', _scoreIdiot],
]);

/**
 * 针对具体角色计算技能价值评分
 *
 * 加分顺序固定：查验命中 → 狼队共享 → 角色专属，保证 `details`/`detailEntries` 顺序不变
 * （明细顺序进入复盘与统计展示，调序即为行为变更）。
 *
 * @param {object} r - 玩家得分行对象
 * @param {object} role - 角色配置元数据
 * @param {object} ctx - 技能评分上下文（事件流、各类台账映射、狼刀得手夜数与加分回调）
 */
function _scoreRoleSkills(r, role, ctx) {
  _scoreCheckHits(r, ctx);
  _scoreWolfTeam(r, role, ctx);
  const scorer = ROLE_SKILL_SCORERS.get(r.role);
  if (scorer) scorer(r, ctx);
}

/**
 * 结算单个玩家的基础分（与角色无关的部分）。
 *
 * 权重与累加顺序固定：阵营获胜 +20 → 存活到最后 +10 → 发言参与（每次 1 分、封顶 8 分）
 * → 投中狼（每次 +6）。胜负判定只在已分出 good/wolf 时成立。
 *
 * @param {object} r - 玩家得分行对象
 * @param {import('./game').Game} game - 对局实例
 * @param {Function} add - 加分回调
 */
function _scoreBaseRow(r, game, add) {
  const won = (game.winner === 'good' || game.winner === 'wolf') && (game.factionOf(game.player(r.seat)) === 'wolf') === (game.winner === 'wolf');
  if (won) add(r.seat, 20, '阵营获胜', 'win');
  if (r.alive) add(r.seat, 10, '存活到最后', 'survive');
  if (r._speeches) add(r.seat, Math.min(8, r._speeches), `发言 ${r._speeches} 次`, 'speech', { n: r._speeches });
  const voteHits = _countVoteHits(r, game);
  if (voteHits) add(r.seat, voteHits * 6, `投中狼 ${voteHits} 次`, 'vote_hits', { n: voteHits });
}

/**
 * 组装对外输出的得分行列表。
 *
 * 约定：只投影公开字段（内部下划线统计不外泄），顺序沿用 `rows` 的插入顺序。
 *
 * @param {Map<number, object>} rows - 座位得分行映射
 * @returns {Array<object>} 得分行列表
 */
function _buildScoreList(rows) {
  // 逐行投影：只保留公开字段，内部下划线统计不外泄
  return [...rows.values()].map((r) => ({
    seat: r.seat,
    name: r.name,
    role: r.role,
    team: r.team,
    alive: r.alive,
    score: r.score,
    details: r.details,
    detailEntries: r.detailEntries,
  }));
}

/**
 * 生成 MVP 标题文案。
 *
 * 约定：没有得分行（空局）时返回空串；否则为"本局 MVP：N号 名字（角色名，X 分）"。
 *
 * @param {object|null} mvp - 最高分得分行
 * @returns {string} 标题文案
 */
function _mvpTitle(mvp) {
  if (!mvp) return '';
  return `本局 MVP：${mvp.seat}号 ${mvp.name}（${ROLES[mvp.role].name}，${mvp.score} 分）`;
}

/**
 * 纯函数计算对局评分与 MVP
 * 从终局状态 + 全量事件流计算每个玩家的得分明细。
 *
 * 不消耗随机数、不发射事件、不修改 `game`；同分时保持 `game.players` 顺序，
 * MVP 即排序后的首行。
 *
 * @param {import('./game').Game} game - 对局实例
 * @returns {{ rows: Array<object>, mvp: object|null, title: string }}
 */
function computeScores(game) {
  const events = game.events;
  const rows = _initScoreRows(game);

  // 加分回调：写总分并同步追加明细文本与结构化明细（两者一一对应，供复盘与统计消费）
  const add = (seat, pts, why, ...rest) => {
    const [code, params = {}] = rest;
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
  const ctx = { events, game, dayGuard, dayWolfKill, dayDeaths, wolfKillHits, add };

  for (const r of rows.values()) {
    _scoreBaseRow(r, game, add);
    // 技能价值（角色元数据缺失时按"无角色技能"处理，与旧实现同样会取到 undefined.team）
    _scoreRoleSkills(r, ROLES[r.role], ctx);
  }

  const list = _buildScoreList(rows);
  // 按总分降序：同分时保持原始顺序（稳定排序），MVP 即首行
  list.sort((a, b) => b.score - a.score);
  const mvp = list[0] || null;
  return { rows: list, mvp, title: _mvpTitle(mvp) };
}

module.exports = { computeScores };
