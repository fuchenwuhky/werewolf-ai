/**
 * review.js — 局后复盘的事实抽取（AI 教练的事实层，P2-4）
 *
 * 分层理由：**事实由确定性代码算，AI 只负责把事实讲成人话**。
 *  ① 可测：不需要任何 LLM 就能断言"第 2 天你投了 5 号，5 号是狼"；
 *  ② 不会编：模型手里只有实测出来的日子/座位/角色，没有"记错局势"的空间；
 *  ③ 省钱：事实层零成本，只有最后成文才花一次调用（单 key 单并发下这点很重要）。
 *
 * 纯函数、无 IO、无 AI 依赖（engine 层不得反向依赖 ai 层，见 scripts/lint.js）。
 *
 * 提取范围是本文件的**行为契约**：哪些事件算事实、字段怎么派生、转折点保留多少条，
 * 都直接影响教练文案与前端展示，调整即为行为变更而非重构。
 */
'use strict';
const { ROLES } = require('../rules/roles');
const { computeScores } = require('./score');
const { evaluateAssessments, extractTurningPoints } = require('./review-assessment');

/**
 * 判定座位在**终局视角**下的归属阵营。
 *
 * 约定：取最终胜负阵营（`game.categoryOf`）而不是静态的 `ROLES[role].team`，
 * 因为暗恋者等角色会随绑定对象变动阵营；座位或角色无效时返回 null，
 * 由调用方按"无法判定阵营"处理（不猜成好人）。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {'wolf'|'good'|null} 阵营标识；无法判定时为 null
 */
const teamOf = (game, seat) => {
  const p = game.player(seat);
  if (!p || !p.role || !ROLES[p.role]) return null;
  // 整改 LOGIC-01：复盘归属用最终胜负阵营（暗恋者随绑定对象变动），不再读静态 ROLES.team
  return game.categoryOf(p) === 'wolf' ? 'wolf' : 'good';
};

/**
 * 角色标识转中文名。
 *
 * 约定：未知角色不抛错——优先回落成角色标识本身，连标识都没有时统一显示"未知"，
 * 保证复盘文案在脏数据下也能成句。
 *
 * @param {string} role - 角色标识
 * @returns {string} 中文角色名或回落值
 */
const roleName = (role) => (role && ROLES[role] ? ROLES[role].name : role || '未知');

/**
 * 座位号转玩家显示名。
 *
 * 约定：座位不存在时回落成"N号"，避免复盘文案出现 undefined。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {string} 玩家名或"N号"
 */
const nameOf = (game, seat) => {
  const p = game.player(seat);
  return p ? p.name : `${seat}号`;
};

/**
 * 死亡台账（P1-6 引入）：比从事件流反推更完整（放逐不一定发 deaths 事件）。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @returns {{ day: number|null, cause: string|null, alive: boolean }|null} 台账；座位无效返回 null
 */
function deathInfo(game, seat) {
  const p = game.player(seat);
  if (!p) return null;
  return { day: p.deathDay || null, cause: p.deathCause || null, alive: !!p.alive };
}

/** 出局原因标识到中文的对照表（键即事件里的 deathCause 取值，供 causeCn 使用） */
const CAUSE_CN = {
  wolf_kill: '被狼刀', vote_out: '被放逐', poison: '被女巫毒', shot: '被开枪带走', explode_self: '自爆', duel: '决斗出局',
};

/**
 * 出局原因标识转中文。
 *
 * 约定：对照表未覆盖的原因原样透出，原因缺失时统一显示"出局"，保证文案不为空。
 *
 * @param {string} c - 出局原因标识
 * @returns {string} 中文原因
 */
const causeCn = (c) => CAUSE_CN[c] || c || '出局';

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
 * 把一条放逐记录映射成 [日期, 记录] 键值对，供按日索引。
 *
 * @param {{ day: number }} e - 放逐记录
 * @returns {[number, object]} 键值对
 */
function _exileByDay(e) {
  return [e.day, e];
}

/**
 * 投票阶段标识转中文。
 *
 * 约定：只区分 PK 轮与警长竞选，其余（含未知阶段）一律按放逐投票展示。
 *
 * @param {string} phase - 事件阶段
 * @returns {string} 中文阶段名
 */
function _voteStageCn(phase) {
  if (phase === 'pk') return 'PK 轮';
  if (phase === 'sheriff') return '警长竞选';
  return '放逐投票';
}

/**
 * 判定本轮放逐者与该票目标的关系。
 *
 * 约定：本轮无放逐记录时座位为 null 且不构成"投中放逐对象"；弃票永远不算投中。
 *
 * @param {{ target?: number }} mine - 该座位的投票条目
 * @param {boolean} abstained - 是否弃票
 * @param {{ seat: number }|null} exiled - 本轮放逐记录
 * @returns {{ exiledSeat: number|null, exiledWasMyTarget: boolean }} 关系结果
 */
function _exileRelation(mine, abstained, exiled) {
  if (!exiled) return { exiledSeat: null, exiledWasMyTarget: false };
  return { exiledSeat: exiled.seat, exiledWasMyTarget: !abstained && exiled.seat === mine.target };
}

/**
 * 组装一条投票记录的展示字段。
 *
 * 约定：弃票（无 target）时目标座位记 0，目标名/角色/阵营全部为 null 且 hitWolf 为 false；
 * exiledWasMyTarget 只在"本轮被放逐者正是我的投票目标"时为 true。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {object} e - 投票公示事件
 * @param {{ seat: number, target?: number }} mine - 该座位的投票条目
 * @param {Map<number, object>} exileOfDay - 每日放逐映射
 * @returns {object} 投票记录
 */
function _buildVoteRecord(game, e, mine, exileOfDay) {
  const abstained = !mine.target;
  const targetTeam = abstained ? null : teamOf(game, mine.target);
  const exiled = exileOfDay.get(e.day) || null;
  const relation = _exileRelation(mine, abstained, exiled);
  return {
    day: e.day,
    phase: e.phase,
    stage: _voteStageCn(e.phase),
    abstained,
    target: mine.target || 0,
    targetName: abstained ? null : nameOf(game, mine.target),
    targetRole: abstained ? null : (game.player(mine.target) || {}).role,
    targetTeam,
    hitWolf: targetTeam === 'wolf',
    exiledSeat: relation.exiledSeat,
    exiledWasMyTarget: relation.exiledWasMyTarget,
  };
}

/**
 * 提取指定座位的公开投票记录
 *
 * 提取范围：只认 `vote_reveal` 事件里 `data.votes` 数组中该座位的条目，
 * 事件流顺序即记录顺序（同一天可能同时有警长竞选与放逐投票两条）。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @param {Map<number, object>} exileOfDay - 每日放逐映射
 * @returns {Array<object>}
 */
function _extractPlayerVotes(game, seat, exileOfDay) {
  const votes = [];
  for (const e of game.events || []) {
    // 只处理结构完整的投票公示事件：其余事件（含无 votes 数组的脏数据）直接跳过
    if (e.type !== 'vote_reveal' || !e.data || !Array.isArray(e.data.votes)) continue;
    // 逐条比对座位号，取本轮该座位的投票条目；没有该座位的票就跳过该事件
    const mine = e.data.votes.find((v) => v.seat === seat);
    if (!mine) continue;
    votes.push(_buildVoteRecord(game, e, mine, exileOfDay));
  }
  return votes;
}

/**
 * 提取指定座位的白天公开发言统计
 *
 * 提取范围：只统计 `context === 'day'` 的发言（夜间狼队对话、遗言等不计入）。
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
 * 提取预言家查验记录。
 *
 * 约定：只收本座位发起、且带目标的查验；isWolf 直接取事件里的判定结果。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeSeerCheck(acc, e, d) {
  if (e.actor !== acc.seat || !d.target) return;
  acc.checks.push({
    day: e.day,
    target: d.target,
    targetName: nameOf(acc.game, d.target),
    isWolf: !!d.isWolf,
    targetRole: (acc.game.player(d.target) || {}).role,
  });
}

/**
 * 组装女巫用药记录的展示字段。
 *
 * 约定：解药只在同时记录到 killTarget 时才算"救人"（savedSeat/savedName 有值），
 * 毒药目标为 0/空视为未用毒（三个 poison* 字段为 null）。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 * @param {number} poison - 毒药目标座位（0 表示未用毒）
 * @returns {object} 用药记录
 */
function _witchActRecord(acc, e, d, poison) {
  return {
    day: e.day,
    antidote: !!d.antidote,
    savedSeat: d.antidote ? (d.killTarget || null) : null,
    savedName: d.antidote && d.killTarget ? nameOf(acc.game, d.killTarget) : null,
    poisonSeat: poison || null,
    poisonName: poison ? nameOf(acc.game, poison) : null,
    poisonTeam: poison ? teamOf(acc.game, poison) : null,
  };
}

/**
 * 提取女巫用药记录。
 *
 * 约定：只收本座位发起的用药；解药与毒药可发生在同一夜，同一条记录里两个字段各自独立。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeWitchAction(acc, e, d) {
  if (e.actor !== acc.seat) return;
  const poison = d.poison || 0;
  acc.witchActs.push(_witchActRecord(acc, e, d, poison));
}

/**
 * 提取守卫守护记录，并判定该夜是否真的挡下狼刀。
 *
 * 约定：blockedKill 需要同时满足"守护目标等于当夜狼刀目标"与"当日无人死于狼刀"，
 * 因此单独看守护目标不能归因成挡刀成功。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeNightGuard(acc, e, d) {
  if (e.actor !== acc.seat) return;
  const t = d.target || 0;
  const blocked = !!t && acc.wolfKillTargetOn.get(e.day) === t && !acc.killedByWolfOn(e.day);
  acc.guards.push({ day: e.day, target: t || null, targetName: t ? nameOf(acc.game, t) : null, blockedKill: blocked });
}

/**
 * 提取狼队刀人记录。
 *
 * 约定：只有狼阵营玩家的复盘才收集（好人看不到狼刀）；
 * succeeded 以死亡台账为准（死因是狼刀且死亡日就是当夜），而不是"刀了就一定死"。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeWolfKill(acc, e, d) {
  if (acc.myTeam !== 'wolf' || !d.target) return;
  const victim = acc.game.player(d.target) || {};
  acc.myKills.push({
    day: e.day,
    target: d.target,
    targetName: nameOf(acc.game, d.target),
    targetRole: victim.role,
    succeeded: victim.deathCause === 'wolf_kill' && victim.deathDay === e.day,
  });
}

/**
 * 提取猎人开枪记录。
 *
 * 约定：targetTeam 取终局阵营，hitWolf 是它的派生结果（命中狼人阵营即为 true）。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeShoot(acc, e, d) {
  if (e.actor !== acc.seat || !d.target) return;
  const team = teamOf(acc.game, d.target);
  acc.shots.push({ day: e.day, target: d.target, targetName: nameOf(acc.game, d.target), targetTeam: team, hitWolf: team === 'wolf' });
}

/**
 * 提取骑士决斗记录。
 *
 * 约定：targetTeam 取终局阵营，hitWolf 是它的派生结果（命中狼人阵营即为 true）。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeDuel(acc, e, d) {
  if (e.actor !== acc.seat || !d.target) return;
  const team = teamOf(acc.game, d.target);
  acc.duels.push({ day: e.day, target: d.target, targetName: nameOf(acc.game, d.target), targetTeam: team, hitWolf: team === 'wolf' });
}

/**
 * 提取白狼王自爆记录。
 *
 * 约定：自爆允许没有目标（无目标自爆也要记账），此时 target/targetName 为 null。
 *
 * @param {object} acc - 技能提取累加器
 * @param {object} e - 事件
 * @param {object} d - 事件数据
 */
function _takeExplode(acc, e, d) {
  if (e.actor !== acc.seat) return;
  acc.explodes.push({ day: e.day, target: d.target || null, targetName: d.target ? nameOf(acc.game, d.target) : null });
}

/**
 * 技能事件类型 → 提取函数的分发表。
 *
 * 键为事件类型，值为累加器函数；一个事件只可能命中一个类型，
 * 因此分发表与原 `else if` 分支链等价，各明细数组内部仍按事件流顺序排列。
 */
const SKILL_EVENT_TAKERS = new Map([
  ['seer_check', _takeSeerCheck],
  ['witch_action', _takeWitchAction],
  ['night_guard', _takeNightGuard],
  ['wolf_kill', _takeWolfKill],
  ['shoot', _takeShoot],
  ['duel', _takeDuel],
  ['explode', _takeExplode],
]);

/**
 * 提取指定座位的技能动作执行明细
 *
 * 提取范围：预言家查验、女巫用药、守卫守护、狼刀（仅狼阵营）、猎人开枪、骑士决斗、白狼王自爆；
 * 按事件类型分派，返回的每个数组都保持事件流原始顺序。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @param {{ wolfKillTargetOn: Map<number, number>, killedByWolfOn: (day: number) => boolean, myTeam: string }} ctx - 判定上下文
 * @returns {{ checks: Array<object>, witchActs: Array<object>, guards: Array<object>, myKills: Array<object>, shots: Array<object>, duels: Array<object>, explodes: Array<object> }}
 */
function _extractSkillActions(game, seat, ctx) {
  const acc = {
    game,
    seat,
    myTeam: ctx.myTeam,
    wolfKillTargetOn: ctx.wolfKillTargetOn,
    killedByWolfOn: ctx.killedByWolfOn,
    checks: [],
    witchActs: [],
    guards: [],
    myKills: [],
    shots: [],
    duels: [],
    explodes: [],
  };
  for (const e of game.events || []) {
    const taker = SKILL_EVENT_TAKERS.get(e.type);
    if (taker) taker(acc, e, e.data || {});
  }
  // 对外只透出七类明细数组（累加器自身的判定上下文不外泄）
  const { checks, witchActs, guards, myKills, shots, duels, explodes } = acc;
  return { checks, witchActs, guards, myKills, shots, duels, explodes };
}

/**
 * 提取指定座位的警长竞选与当选状态
 *
 * 约定：后出现的事件覆盖先出现的（run/elect 的日期以最后一次为准），
 * 从未参选也未当选时返回全 false、day 为 null。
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
 * 构建"每日狼刀目标"映射。
 *
 * 约定：只收带 target 的狼刀事件；同一天重复记录时后写覆盖先写（与原实现一致）。
 *
 * @param {Array<object>} events - 对局事件流
 * @returns {Map<number, number>} 日期 → 狼刀目标座位
 */
function _wolfKillTargetByDay(events) {
  const map = new Map();
  for (const e of events) {
    if (e.type === 'wolf_kill' && e.data && e.data.target) map.set(e.day, e.data.target);
  }
  return map;
}

/**
 * 构造"该玩家是否在第 day 天死于狼刀"的判定函数。
 *
 * @param {number} day - 天数
 * @returns {(p: object) => boolean} 判定函数
 */
function _diedByWolfOn(day) {
  // 逐玩家比对死因与死亡日：两者同时吻合才算当夜被狼刀带走
  return (p) => p.deathCause === 'wolf_kill' && p.deathDay === day;
}

/**
 * 取指定座位在评分结果里的行。
 *
 * @param {object} scores - computeScores 的结果
 * @param {number} seat - 座位号
 * @returns {object|null} 得分行；找不到返回 null
 */
function _myScoreRow(scores, seat) {
  // 逐行比对座位号，命中即返回
  return scores.rows.find((r) => r.seat === seat) || null;
}

/**
 * 调用事后视角评估，生成失误/高光/说明条目。
 *
 * 入参映射固定：投票、查验、用药、守护、狼刀、开枪、决斗、自爆八类事实全部交给
 * review-assessment 统一判定，本函数不自行筛选或排序。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {number} seat - 座位号
 * @param {{ myTeam: string, votes: Array<object>, skills: object }} ctx - 评估上下文
 * @returns {{ missteps: string[], highlights: string[], notes: string[], assessmentEntries: object }} 评估结果
 */
function _assessReviewFacts(game, seat, ctx) {
  return evaluateAssessments({
    votes: ctx.votes,
    checks: ctx.skills.checks,
    witchActs: ctx.skills.witchActs,
    guards: ctx.skills.guards,
    myKills: ctx.skills.myKills,
    shots: ctx.skills.shots,
    duels: ctx.skills.duels,
    explodes: ctx.skills.explodes,
    myTeam: ctx.myTeam,
    seat,
    game,
    roleName,
    teamOf,
  });
}

/**
 * 阵营中文名。
 *
 * 约定：狼人阵营优先；好人侧再区分神职与村民（按最终身份类别，不按静态表）。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {object} me - 本人玩家对象
 * @param {string} myTeam - 本人阵营
 * @returns {string} 阵营中文名
 */
function _teamCn(game, me, myTeam) {
  if (myTeam === 'wolf') return '狼人阵营';
  return game.categoryOf(me) === 'god' ? '神职阵营' : '村民阵营';
}

/**
 * 判定本局是否属于"我所在阵营获胜"。
 *
 * 约定：只有分出胜负（winner 为 good/wolf）时才可能为 true，平局或未结束一律 false。
 *
 * @param {import('./game').Game} game - 对局实例
 * @param {string} myTeam - 本人阵营
 * @returns {boolean} 是否获胜
 */
function _wonFlag(game, myTeam) {
  const decided = game.winner === 'good' || game.winner === 'wolf';
  return decided && (myTeam === 'wolf') === (game.winner === 'wolf');
}

/**
 * 死亡描述文案。
 *
 * 约定：存活显示"存活到最后"，否则显示"第 N 天<中文死因>"（死因缺失时回落为"出局"）。
 *
 * @param {{ alive: boolean, day: number|null, cause: string|null }} death - 死亡台账
 * @returns {string} 描述文案
 */
function _deathDesc(death) {
  return death.alive ? '存活到最后' : `第${death.day}天${causeCn(death.cause)}`;
}

/**
 * 打包该座位的评分摘要。
 *
 * 约定：无评分行时整体为 null（前端按"无评分"渲染），有则原样透出总分与两类明细。
 *
 * @param {object|null} myRow - 该座位的得分行
 * @returns {{ total: number, details: string[], detailEntries: Array<object> }|null} 评分摘要
 */
function _scoreSection(myRow) {
  return myRow ? { total: myRow.score, details: myRow.details, detailEntries: myRow.detailEntries } : null;
}

/**
 * 打包全场 MVP 摘要。
 *
 * 约定：无 MVP（空局）时为 null；角色名走 roleName 以保证未知角色也能显示。
 *
 * @param {object} scores - computeScores 的结果
 * @returns {{ seat: number, name: string, role: string, roleName: string, score: number }|null} MVP 摘要
 */
function _mvpSection(scores) {
  const mvp = scores.mvp;
  return mvp ? { seat: mvp.seat, name: mvp.name, role: mvp.role, roleName: roleName(mvp.role), score: mvp.score } : null;
}

/**
 * 组装复盘事实结构体。
 *
 * 字段与顺序是前端与教练提示词共同消费的契约：缺失字段一律显式给 null/0/空，
 * 转折点截断为前 24 条（上限不变）。
 *
 * @param {object} f - 已提取好的各部分事实
 * @returns {object} 复盘事实结构体
 */
function _buildFacts(f) {
  const { game, seat, me, myTeam, scores, myRow, death, speeches, speechesByDay, sheriff } = f;
  const { votes, skills, assessments, exiles, turningPoints } = f;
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
    teamCn: _teamCn(game, me, myTeam),
    won: _wonFlag(game, myTeam),
    death,
    deathDesc: _deathDesc(death),
    score: _scoreSection(myRow),
    mvp: _mvpSection(scores),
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

/**
 * 抽取人类座位（seat）的复盘事实。
 *
 * 对局结束后角色已公开，因此这里可以放心使用真实阵营做"事后视角"的判定。
 * 提取顺序固定：先算评分与放逐/狼刀台账，再按事件流抽投票/发言/技能/警长事实，
 * 最后交给 review-assessment 做得失评估并截断转折点；座位无效时返回 null。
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
  const myRow = _myScoreRow(scores, seat);

  // 死亡台账与狼刀目标提取（守卫挡刀判定依赖"当夜是否真有狼刀致死"）
  const exiles = _extractExiles(game);
  const exileOfDay = new Map(exiles.map(_exileByDay));
  /** 判定指定日是否真的有人被狼刀致死（守卫挡刀判定的依据） */
  const killedByWolfOn = (day) => game.players.some(_diedByWolfOn(day));
  const wolfKillTargetOn = _wolfKillTargetByDay(events);

  // 投票、发言、技能与警长信息提取
  const votes = _extractPlayerVotes(game, seat, exileOfDay);
  const { speeches, speechesByDay } = _extractSpeeches(game, seat);
  const skills = _extractSkillActions(game, seat, { wolfKillTargetOn, killedByWolfOn, myTeam });
  const sheriff = _extractSheriffInfo(game, seat);

  // 事后视角的得失评估
  const assessments = _assessReviewFacts(game, seat, { myTeam, votes, skills });

  const turningPoints = extractTurningPoints(game, exiles, roleName, causeCn);
  const death = deathInfo(game, seat);

  return _buildFacts({
    game, seat, me, myTeam, scores, myRow, death, speeches, speechesByDay,
    sheriff, votes, skills, assessments, exiles, turningPoints,
  });
}

/**
 * 全局唯一的人类座位（单人对局的教练对象）。
 *
 * 约定：按玩家顺序取第一个 isHuman 标记的座位；全 AI 局返回 null，
 * 由调用方决定"上帝视角"或直接拒绝。
 *
 * @param {import('./game').Game} game - 对局实例
 * @returns {number|null} 人类座位号；没有人类玩家返回 null
 */
function humanSeatOf(game) {
  // 逐玩家判断 isHuman 标记，命中即取座位号
  const p = (game.players || []).find((x) => x.isHuman);
  return p ? p.seat : null;
}

module.exports = { reviewFacts, humanSeatOf, roleName, causeCn, CAUSE_CN };
