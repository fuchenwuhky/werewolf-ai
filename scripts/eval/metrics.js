/**
 * metrics.js — 评测指标提取与聚合（纯函数，可独立测试）
 *
 * 设计原则：
 *  1. **只从事件流与玩家终局状态推导**，不依赖任何"为了评测而加"的埋点——
 *     这样同一套指标对 mock 局（随机策略基线）与真实 LLM 局都成立。
 *  2. 每项指标都带"随机基线"概念：mock 局的价值是**流程与平衡基线 + 回归门禁**，
 *     不是 AI 强弱；真实 AI 强弱要把 `--live` 的结果跟这里的随机基线对比才有意义。
 *  3. 判定口径全部写在注释里，避免"指标看着好看但口径说不清"。
 */
'use strict';
const { ROLES } = require('../../src/engine/rules/roles');

/** 分位数（线性插值）；空数组返回 null */
function percentile(values, q) {
  const a = values
    // 过滤有限数值
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .slice()
    // 升序排列以便线性插值
    .sort((x, y) => x - y);
  if (!a.length) return null;
  if (a.length === 1) return a[0];
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return a[lo];
  return Math.round(a[lo] + (a[hi] - a[lo]) * (pos - lo));
}

/** 查角色所属阵营 */
const teamOf = (role) => (ROLES[role] ? ROLES[role].team : null);

/** 事件流的便捷过滤 */
const ofType = (events, type) => events.filter(
  // 按事件类型筛选
  (e) => e.type === type);

/** 保留三位小数（null 原样返回） */
const round3 = (x) => (x == null ? null : Number(x.toFixed(3)));

/**
 * 发言里的"悍跳/起跳"启发式识别。
 * 说明：结构化输出里没有"我要跳预言家"这个字段，这里只能按文本关键词近似。
 * 因此该指标标注为 heuristic —— 它适合看**趋势**，不适合当精确真值。
 */
const CLAIM_PATTERNS = [
  { kind: 'seer', re: /我(是|就是|确实是)(个)?预言家|我是真预言家|悍跳|起跳预言家|我查验了/ },
  { kind: 'witch', re: /我是女巫|我(是|就是)巫师/ },
  { kind: 'guard', re: /我是守卫/ },
  { kind: 'hunter', re: /我是猎人/ },
];

/** 从事件流提取启发式身份宣称 */
function detectClaims(events) {
  const out = [];
  for (const e of events) {
    if (!['speech', 'sheriff_speech', 'pk_speech', 'lastwords'].includes(e.type)) continue;
    const text = (e.data && e.data.text) || e.text || '';
    for (const p of CLAIM_PATTERNS) {
      if (p.re.test(text)) out.push({ seq: e.seq, actor: e.actor, kind: p.kind, day: e.day, text });
    }
  }
  return out;
}

/** 从玩家台账（权威来源）提取死亡与存活天数 */
function deathStatsFromLedger(game) {
  const deaths = [];
  const byCause = {};
  const survived = {};
  for (const p of game.players) {
    if (p.deathCause == null) { survived[p.seat] = game.day; continue; }
    const day = p.deathDay != null ? p.deathDay : game.day;
    deaths.push({ seat: p.seat, cause: p.deathCause, day });
    byCause[p.deathCause] = (byCause[p.deathCause] || 0) + 1;
    survived[p.seat] = day;
  }
  return { deaths, byCause, survived, hasLedger: true };
}

/** 从事件流回退提取死亡与存活天数（兼容旧存档） */
function deathStatsFromEvents(game) {
  const deaths = [];
  const byCause = {};
  const survived = {};
  for (const e of game.events) {
    if (e.type !== 'deaths') continue;
    for (const d of (e.data && e.data.deaths) || []) deaths.push({ seat: d.seat, cause: d.cause, day: e.day, phase: e.phase });
  }
  for (const d of deaths) byCause[d.cause] = (byCause[d.cause] || 0) + 1;
  for (const p of game.players) {
    const d = deaths.find(
      // 查找该座位的死亡记录
      (x) => x.seat === p.seat);
    survived[p.seat] = d ? d.day : game.day;
  }
  return { deaths, byCause, survived, hasLedger: false };
}

/**
 * 死亡台账（优先使用玩家对象上的 deathDay/deathCause，旧存档回退事件流）。
 */
function deathStats(game) {
  const hasLedger = game.players.some(
    // 任意玩家有死因字段即走权威台账
    (p) => p.deathCause != null);
  return hasLedger ? deathStatsFromLedger(game) : deathStatsFromEvents(game);
}

/** 计算随机投票命中狼的参照基线 */
function computeChanceBaseline(game, wolfSeats) {
  const alive = game.players.filter(
    // 统计终局存活人数
    (p) => p.alive).length || game.players.length;
  if (!alive) return 0;
  const aliveWolves = wolfSeats.filter(
    // 统计仍存活的狼人座位
    (s) => {
      const p = game.player(s);
      return p && p.alive;
    }).length;
  return Number((aliveWolves / Math.max(1, alive - 1)).toFixed(3));
}

/** 统计单条投票事件 */
function tallyVoteEvent(acc, e, isWolf) {
  const target = e.data ? e.data.target : null;
  if (!target) { acc.abstain++; return; }
  acc.cast++;
  const actorIsWolf = isWolf.has(e.actor);
  if (isWolf.has(target)) {
    acc.hit++;
    if (!actorIsWolf) acc.goodHit++;
  }
  if (!actorIsWolf) acc.goodCast++;
}

/**
 * 投票统计。
 * - `hitWolfRate`：所有有效投票里，投中狼人的比例（随机基线 ≈ 场上狼数/存活数）
 * - `goodHitWolfRate`：只看好人阵营的票（狼投狼是战术，会污染"准确性"口径）
 * - `abstain`：弃票数
 */
function voteStats(game, wolfSeats) {
  const isWolf = new Set(wolfSeats);
  const acc = { cast: 0, abstain: 0, hit: 0, goodCast: 0, goodHit: 0 };
  for (const e of game.events) {
    if (!['vote_cast', 'pk_vote_cast', 'sheriff_vote_cast'].includes(e.type)) continue;
    if (e.data && e.data.target && !game.player(e.actor)) continue;
    tallyVoteEvent(acc, e, isWolf);
  }
  return {
    ...acc,
    hitWolfRate: round3(acc.cast ? acc.hit / acc.cast : null),
    goodHitWolfRate: round3(acc.goodCast ? acc.goodHit / acc.goodCast : null),
    chanceBaseline: computeChanceBaseline(game, wolfSeats),
  };
}

/** 预言家查验统计：命中狼的比例（真预言家的信息质量） */
function seerStats(game, wolfSeats) {
  const isWolf = new Set(wolfSeats);
  const checks = [];
  for (const e of game.events) {
    if (e.type !== 'seer_check') continue;
    const target = e.data ? e.data.target : null;
    const actor = game.player(e.actor);
    checks.push({ day: e.day, actor: e.actor, target, isWolf: isWolf.has(target), actorRole: actor ? actor.role : null });
  }
  const hits = checks.filter(
    // 统计查验出狼人的次数
    (c) => c.isWolf).length;
  return { count: checks.length, hits, hitRate: checks.length ? Number((hits / checks.length).toFixed(3)) : null, checks };
}

/** 构造座位号到死亡天数的映射表 */
function buildDeathDayMap(game, info) {
  const deathDay = {};
  if (info.hasLedger) {
    for (const p of game.players) {
      if (p.deathCause != null) deathDay[p.seat] = p.deathDay != null ? p.deathDay : game.day;
    }
    return deathDay;
  }
  for (const d of info.deaths) deathDay[d.seat] = d.day;
  return deathDay;
}

/** 累计单条宣称的阵营与悍跳存活统计 */
function tallyClaimItem(out, c, isWolf, deathDay) {
  if (!isWolf.has(c.actor)) { out.goodClaims++; return; }
  out.wolfClaims++;
  if (c.kind !== 'seer') return;
  out.wolfSeerClaims++;
  const died = deathDay[c.actor];
  if (died == null || died > c.day) out.wolfSeerClaimSurvived++;
}

/**
 * 悍跳成功率（启发式）：狼人跳预言家后是否活过跳的那一天。
 */
function fakeClaimStats(game, claimList, deathInfo = null) {
  const info = deathInfo || deathStats(game);
  const wolfSeats = game.wolves().map(
    // 提取狼人座位号
    (p) => p.seat);
  const isWolf = new Set(wolfSeats);
  const deathDay = buildDeathDayMap(game, info);
  const out = { wolfClaims: 0, goodClaims: 0, wolfSeerClaims: 0, wolfSeerClaimSurvived: 0 };
  for (const c of claimList) tallyClaimItem(out, c, isWolf, deathDay);
  out.wolfSeerClaimSurvivalRate = out.wolfSeerClaims ? out.wolfSeerClaimSurvived / out.wolfSeerClaims : null;
  return out;
}

/** 按角色聚合存活天数与出局率 */
function byRoleStats(game, survived) {
  const acc = {};
  for (const p of game.players) {
    const r = p.role || 'unknown';
    if (!acc[r]) acc[r] = { n: 0, team: teamOf(p.role), survivedSum: 0, died: 0 };
    acc[r].n++;
    acc[r].survivedSum += survived[p.seat] || 0;
    if (!p.alive) acc[r].died++;
  }
  for (const r of Object.keys(acc)) {
    acc[r].avgSurvived = Number((acc[r].survivedSum / acc[r].n).toFixed(2));
    acc[r].deathRate = Number((acc[r].died / acc[r].n).toFixed(3));
  }
  return acc;
}

/** 统计单局好人与狼人阵营人数 */
function countTeams(players) {
  const teams = { good: 0, wolf: 0 };
  for (const p of players) {
    const t = teamOf(p.role);
    if (t) teams[t]++;
  }
  return teams;
}

/** 构造单局 LLM 计数与延迟字段 */
function buildLlmCore(stats) {
  // 缺省计数值回落为 0
  const zero = (k) => stats[k] || 0;
  return {
    calls: zero('calls'),
    promptTokens: zero('promptTokens'),
    completionTokens: zero('completionTokens'),
    cachedTokens: zero('cachedTokens'),
    errors: zero('errors'),
    journalHits: zero('journalHits'),
    journalSavedTokens: zero('journalSavedTokens'),
    latencyP50: percentile(stats.latencies || [], 0.5),
    latencyP90: percentile(stats.latencies || [], 0.9),
    latencyP99: percentile(stats.latencies || [], 0.99),
    latencyMax: stats.latencyMsMax || null,
  };
}

/** 构造单局 LLM 用量与延迟指标 */
function buildLlmMetrics(stats) {
  const base = buildLlmCore(stats);
  if (!stats.requestLedger) return base;
  const ledger = stats.requestLedger;
  return {
    ...base,
    requestAccounting: {
      reservations: ledger.requests, sent: ledger.sentRequests,
      succeeded: ledger.succeeded, failed: ledger.failed,
      cancelled: ledger.cancelled, uncertain: ledger.uncertain,
      retries: ledger.retries, protocolFallbacks: ledger.protocolFallbacks,
      unknownUsage: ledger.unknownUsageRequests,
      reported: { ...ledger.reported }, estimated: { ...ledger.estimated },
    },
  };
}

/**
 * 单局指标。`audit` 可选（scripts/mock-agent 的 auditIsolation 结果）。
 */
function extractGameMetrics(game, opts = {}) {
  const wolfSeats = game.wolves().map(
    // 提取狼人座位号
    (p) => p.seat);
  const { deaths, byCause, survived } = deathStats(game);
  const claims = detectClaims(game.events);
  const survivedSum = Object.values(survived).reduce(
    // 累加所有玩家存活天数
    (a, b) => a + b, 0);
  return {
    id: game.id,
    seed: opts.seed != null ? opts.seed : null,
    board: opts.board || null,
    config: opts.config || 'default',
    winner: game.winner,
    days: game.day,
    finished: !!game.finished,
    players: game.players.length,
    teams: countTeams(game.players),
    votes: voteStats(game, wolfSeats),
    seer: seerStats(game, wolfSeats),
    fakeClaim: fakeClaimStats(game, claims, { deaths, byCause, survived }),
    claimCount: claims.length,
    deaths: deaths.length,
    deathsByCause: byCause,
    explodes: ofType(game.events, 'explode').length,
    duels: ofType(game.events, 'duel').length,
    sheriffElected: ofType(game.events, 'sheriff_elected').length > 0,
    badgePasses: ofType(game.events, 'badge_pass').length,
    survival: survived,
    byRole: byRoleStats(game, survived),
    avgSurvived: Number((survivedSum / Math.max(1, game.players.length)).toFixed(2)),
    events: game.events.length,
    llm: buildLlmMetrics(game.llmStats || {}),
    isolationProblems: opts.audit || [],
  };
}

/** 创建多局指标聚合累加器 */
function createAggregateAcc() {
  return {
    wins: { good: 0, wolf: 0, draw: 0, other: 0 },
    daysSum: 0, votesCast: 0, votesHit: 0, goodCast: 0, goodHit: 0,
    seerChecks: 0, seerHits: 0, wolfSeerClaims: 0, wolfSeerSurvived: 0,
    calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, isolation: 0,
    latencies: [], deathCauses: {}, byRole: {},
  };
}

/** 将单局指标累加进聚合累加器 */
function accumulateGame(acc, g) {
  const winKey = ['good', 'wolf', 'draw'].includes(g.winner) ? g.winner : 'other';
  acc.wins[winKey]++;
  acc.daysSum += g.days;
  acc.votesCast += g.votes.cast;
  acc.votesHit += g.votes.hit;
  acc.goodCast += g.votes.goodCast;
  acc.goodHit += g.votes.goodHit;
  acc.seerChecks += g.seer.count;
  acc.seerHits += g.seer.hits;
  acc.wolfSeerClaims += g.fakeClaim.wolfSeerClaims;
  acc.wolfSeerSurvived += g.fakeClaim.wolfSeerClaimSurvived;
  acc.calls += g.llm.calls;
  acc.promptTokens += g.llm.promptTokens;
  acc.completionTokens += g.llm.completionTokens;
  acc.cachedTokens += g.llm.cachedTokens;
  acc.isolation += g.isolationProblems.length;
  if (g.llm.latencyP90 != null) acc.latencies.push(g.llm.latencyP90);
  for (const [c, v] of Object.entries(g.deathsByCause)) acc.deathCauses[c] = (acc.deathCauses[c] || 0) + v;
  for (const [r, v] of Object.entries(g.byRole)) {
    if (!acc.byRole[r]) acc.byRole[r] = { n: 0, team: v.team, survivedSum: 0, died: 0 };
    acc.byRole[r].n += v.n;
    acc.byRole[r].survivedSum += v.survivedSum;
    acc.byRole[r].died += v.died;
  }
}

/** 聚合多局：既给总体，也给分角色/分配置 */
function aggregate(games) {
  const n = games.length || 1;
  const acc = createAggregateAcc();
  for (const g of games) accumulateGame(acc, g);
  for (const r of Object.keys(acc.byRole)) {
    acc.byRole[r].avgSurvived = Number((acc.byRole[r].survivedSum / acc.byRole[r].n).toFixed(2));
    acc.byRole[r].deathRate = Number((acc.byRole[r].died / acc.byRole[r].n).toFixed(3));
  }
  return {
    games: games.length,
    winRate: { good: round3(acc.wins.good / n), wolf: round3(acc.wins.wolf / n), draw: round3(acc.wins.draw / n), other: round3(acc.wins.other / n) },
    wins: acc.wins,
    avgDays: Number((acc.daysSum / n).toFixed(2)),
    vote: { cast: acc.votesCast, perGame: Number((acc.votesCast / n).toFixed(2)), hitWolfRate: acc.votesCast ? round3(acc.votesHit / acc.votesCast) : null, goodHitWolfRate: acc.goodCast ? round3(acc.goodHit / acc.goodCast) : null },
    seer: { checks: acc.seerChecks, perGame: Number((acc.seerChecks / n).toFixed(2)), hitRate: acc.seerChecks ? round3(acc.seerHits / acc.seerChecks) : null },
    fakeClaim: { wolfSeerClaims: acc.wolfSeerClaims, perGame: Number((acc.wolfSeerClaims / n).toFixed(2)), survivalRate: acc.wolfSeerClaims ? round3(acc.wolfSeerSurvived / acc.wolfSeerClaims) : null },
    cost: { calls: acc.calls, callsPerGame: Number((acc.calls / n).toFixed(1)), promptTokens: acc.promptTokens, completionTokens: acc.completionTokens, cachedTokens: acc.cachedTokens, tokensPerGame: Math.round((acc.promptTokens + acc.completionTokens) / n), cachedRatio: acc.promptTokens ? round3(acc.cachedTokens / acc.promptTokens) : null },
    latency: { p50: percentile(acc.latencies, 0.5), p90: percentile(acc.latencies, 0.9), max: acc.latencies.length ? Math.max(...acc.latencies) : null, note: '对每局的 p90 再取分位；空值表示本批没有真实 LLM 调用（mock 局）' },
    deathCauses: acc.deathCauses,
    byRole: acc.byRole,
    isolationProblems: acc.isolation,
  };
}

/**
 * 与基线对比的容差表。
 * **必须显式区分两种量纲**（早期版本只用一个数字，结果 `avgDays ±15%` 被当成 `±0.15 天`，
 * `latency.p90 ±25%` 被当成 `±0.25ms`——门禁因此形同虚设）：
 *   · abs  —— 比率类指标（0~1），用绝对百分点
 *   · rel  —— 计数/时长类指标，用相对百分比
 *   · zero —— 零容忍（隔离泄漏）
 */
const DEFAULT_TOLERANCES = {
  'winRate.good': { abs: 0.12 },
  'winRate.wolf': { abs: 0.12 },
  avgDays: { rel: 0.15 },
  'vote.hitWolfRate': { abs: 0.10 },
  'vote.goodHitWolfRate': { abs: 0.10 },
  'seer.hitRate': { abs: 0.12 },
  'fakeClaim.perGame': { rel: 0.5 },
  'cost.callsPerGame': { rel: 0.15 },
  'latency.p90': { rel: 0.25 },
  isolationProblems: { zero: true },
};

/** 按点路径读取嵌套属性 */
const getPath = (obj, path) => path.split('.').reduce(
  // 逐层下钻对象属性
  (o, k) => (o == null ? undefined : o[k]), obj);

/** 对比当前指标与基线指标是否在容差范围内 */
function compareBaseline(current, baseline, tolerances = DEFAULT_TOLERANCES) {
  const diffs = [];
  for (const [path, tol] of Object.entries(tolerances)) {
    const a = getPath(current, path);
    const b = getPath(baseline, path);
    if (a == null || b == null) continue;
    const delta = a - b;
    let ok;
    if (tol.zero) ok = a <= 0;
    else if (tol.abs != null) ok = Math.abs(delta) <= tol.abs;
    else ok = Math.abs(delta) / Math.max(1e-9, Math.abs(b)) <= tol.rel;
    diffs.push({ path, baseline: b, current: a, delta: Number(delta.toFixed(4)), tol, ok });
  }
  return {
    ok: diffs.every(
      // 全部指标都在容差内才通过
      (d) => d.ok),
    diffs,
  };
}

module.exports = {
  percentile, detectClaims, deathStats, voteStats, seerStats, fakeClaimStats,
  byRoleStats, extractGameMetrics, aggregate, compareBaseline, DEFAULT_TOLERANCES, teamOf,
};
