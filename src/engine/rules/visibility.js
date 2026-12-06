/**
 * visibility.js — 事件可见性的**单一权威表** + 运行时断言（P2-3）
 *
 * 为什么需要它：`emit()` 原来的默认值是 `visibleTo = 'all'`，也就是 **fail-open**——
 * 任何一个私密事件只要作者忘了写 `visibleTo`，就会被当成公开发出去，
 * 而"事件流是唯一的隔离出口"，泄漏就此发生且没人会立刻发现。
 *
 * 现在改成 fail-closed：每种事件类型必须在下表里显式登记，`emit()` 会按登记的模式校验，
 * **未登记的类型直接抛错**。新增事件类型时忘记登记 → 第一次跑就炸，而不是悄悄泄漏。
 *
 * 四种模式：
 *   · public  —— 公开事件。可省略 `visibleTo`（省略即公开），给了就必须是 'all'。
 *   · private —— 私密事件。**必须**显式给出座位数组；省略即抛错。
 *   · god     —— 仅上帝视图可见。
 *   · mixed   —— 同一类型既可能公开也可能定向（如 `role_reveal` 受翻牌规则影响）。
 *                **必须显式声明**，不允许走默认值——这是"混合类型"唯一的防呆方式。
 *
 * 分类依据不是猜的：用多配置 mock 探针（默认/暗牌/无警长/禁自爆…）跑出来的实际形态，
 * 见 docs/upgrade-plan.md §8 P2-3。少数规则相关或罕见类型按代码语义登记并注明。
 *
 * 判据本身（谁能看到什么）一律不动：本文件的结构拆分只为把单函数圈复杂度压回门槛内，
 * 所有校验的**顺序、条件与错误文案逐字保持不变**。
 */
'use strict';

/** 座位数组的合法化检查用得上 */
const isSeatArray = (v) => Array.isArray(v) && v.every((s) => Number.isInteger(s));

const EVENT_VISIBILITY = {
  // ---------- 公开：所有人可见 ----------
  phase: 'public',
  night_step: 'public',
  speech: 'public',
  withdraw: 'public',
  deaths: 'public',
  vote_reveal: 'public',
  // 私密投票的"进度可见"：只播报已收集的**条数**，绝不带目标/座位 ——
  // 投票方向是游戏信息，泄露它就是改游戏。所以它同时进 context 的 NOISE_TYPES 与
  // effort 的 CHATTER_TYPES：AI 上下文与思考预算都不受它影响（纯 UI 反馈）。
  vote_progress: 'public',
  // 宣称账本（B2）：记录"某人公开说过什么"。**说了什么是事实，说的内容不是** ——
  // 事件里永远带 verifiedBy:null，且绝不携带说话者的真实身份；快照把它单独成区，与硬事实隔开。
  claim: 'public',
  sheriff_run: 'public',
  sheriff_none: 'public',
  sheriff_elected: 'public',
  badge_pass: 'public',
  direction: 'public',
  explode: 'public',
  shoot: 'public',
  duel: 'public',            // 骑士决斗 = 公开翻牌，技能的一部分
  idiot_save: 'public',      // 白痴翻牌免死，全场可见
  game_over: 'public',
  game_paused: 'public',

  // ---------- 私密：必须显式给出座位数组 ----------
  deal: 'private',           // 只给本人看身份牌
  teammates: 'private',      // 只给该狼看队友
  ai_thinking: 'private',    // "正在思考"提示只给本人
  vote_cast: 'private',      // 投票保密：只给投票者自己
  seer_check: 'private',     // 查验结果只给预言家
  witch_info: 'private',
  witch_action: 'private',
  night_guard: 'private',
  night_dream: 'private',
  wolfbeauty_charm: 'private',
  crow_curse: 'private',
  admirer_crush: 'private',
  gargoyle_check: 'private',
  gravedigger_info: 'private',
  wolf_propose: 'private',   // 狼队讨论只给狼队（含人类狼）
  wolf_kill: 'private',
  wolf_kill_vote: 'private',

  // ---------- 仅上帝 ----------
  llm_error: 'god',
  ai_reasoning: 'god',

  // ---------- 混合：必须显式声明 ----------
  // 暗牌局私有、明牌局公开
  role_reveal: 'mixed',
  ai_status: 'mixed', // 公开发言的降级提示可公开；私密决策只给本人，绝不含目标/身份。
  // 既用于全场公告，也用于狼队私密提示（如"狼队讨论 1/3 轮"）
  system: 'mixed',
};

  // 把可见性取值渲染成人读文本（undefined 表示"未提供"，与显式的 all/god 区分开）
const describe = (v) => (v === undefined ? '未提供' : v === 'all' ? "'all'" : v === 'god' ? "'god'" : Array.isArray(v) ? `[${v.join(',')}]` : String(v));

/**
 * "只允许本人可见"的事件类型 → 语义审计出问题时的告警文案前缀。
 * 约定：三种类型的文案刻意不同（deal/投票保密/思考提示），测试直接按原文匹配，不要统一措辞。
 */
const SELF_ONLY_LABELS = Object.freeze({
  deal: 'deal 可见性异常',
  vote_cast: '投票保密性被破坏',
  ai_thinking: '思考提示可见性异常',
});

/** 狼队频道事件类型：可见范围必须非空且**全部**是狼（判定用角色表 team，不硬编码角色名） */
const WOLF_CHANNEL_TYPES = Object.freeze(['teammates', 'wolf_propose', 'wolf_kill', 'wolf_kill_vote']);

/** 角色专属结果事件 → 唯一有权看到的角色代号（结果只给本人，给错人就是信息泄漏） */
const PRIVATE_ROLE_RULES = Object.freeze({
  seer_check: 'seer',
  witch_info: 'witch',
  witch_action: 'witch',
  night_guard: 'guard',
  night_dream: 'dreamer',
  wolfbeauty_charm: 'wolfbeauty',
  crow_curse: 'crow',
  admirer_crush: 'admirer',
  gargoyle_check: 'gargoyle',
  gravedigger_info: 'gravedigger',
});

/**
 * 取事件类型登记的可见性模式。
 * 约定：未登记的类型**直接抛错**（fail-closed），错误文案必须指出登记位置——
 * 这是"新增事件忘了登记就在第一次 emit 时炸掉，而不是悄悄公开"的唯一防线。
 *
 * @param {string} type 事件类型
 * @returns {'public'|'private'|'god'|'mixed'} 登记的模式
 */
function visibilityModeOf(type) {
  const mode = EVENT_VISIBILITY[type];
  if (!mode) {
    throw new Error(
      `未声明可见性的事件类型 '${type}'：请在 src/engine/visibility.js 的 EVENT_VISIBILITY 里显式登记`
      + `（public / private / god / mixed）。这是 fail-closed 设计——宁可现在报错，也不要默认公开而泄漏。`,
    );
  }
  return mode;
}

/**
 * 校验 `visibleTo` 的**形态**（与事件类型无关的那一半判定）。
 * 约定：只有 undefined / 'all' / 'god' / 整数座位数组四种合法形态；数组必须是"全整数"
 * （字符串座位算类型错误）。非法形态在这里就抛错，返回值把三个判定结果带给后续步骤复用。
 *
 * @param {string} type 事件类型（只用于拼错误文案）
 * @param {'all'|'god'|number[]|undefined} visibleTo 待校验的可见范围
 * @returns {{isPublic: boolean, isGod: boolean, isSeats: boolean}} 形态判定结果
 */
function assertVisibleToShape(type, visibleTo) {
  const isPublic = visibleTo === 'all' || visibleTo === undefined;
  const isGod = visibleTo === 'god';
  const isSeats = isSeatArray(visibleTo);
  if (visibleTo !== undefined && !isPublic && !isGod && !Array.isArray(visibleTo)) {
    throw new Error(`事件 '${type}' 的 visibleTo 非法：${describe(visibleTo)}（只能是 'all' / 'god' / 座位数组）`);
  }
  if (Array.isArray(visibleTo) && !isSeats) {
    throw new Error(`事件 '${type}' 的 visibleTo 必须是整数座位数组，当前：${describe(visibleTo)}`);
  }
  return { isPublic, isGod, isSeats };
}

/**
 * 按事件类型登记的模式校验 `visibleTo`。
 * 约定：public 省略即可但**不许**定向；private 必须给座位数组（省略即视为泄漏入口，直接拒绝）；
 * god 只能给 'god'；mixed 必须显式声明、不允许走默认值；登记了表外的模式按内部错误抛出。
 *
 * @param {string} type 事件类型
 * @param {string} mode 登记的模式
 * @param {'all'|'god'|number[]|undefined} visibleTo 待校验的可见范围
 * @param {{isPublic: boolean, isGod: boolean, isSeats: boolean}} flags 形态判定结果
 */
function assertModeMatches(type, mode, visibleTo, flags) {
  switch (mode) {
    case 'public':
      if (!flags.isPublic) throw new Error(`公开事件 '${type}' 不允许定向可见（当前 ${describe(visibleTo)}）`);
      break;
    case 'private':
      if (!flags.isSeats) {
        throw new Error(
          `私密事件 '${type}' 必须显式给出座位数组，当前 ${describe(visibleTo)}。`
          + '这正是"忘记声明就被当成公开发出去"的泄漏入口，因此这里直接拒绝。',
        );
      }
      break;
    case 'god':
      if (!flags.isGod) throw new Error(`上帝事件 '${type}' 只能 visibleTo: 'god'，当前 ${describe(visibleTo)}`);
      break;
    case 'mixed':
      if (visibleTo === undefined) {
        throw new Error(`混合可见性事件 '${type}' 必须显式声明 visibleTo（'all' 或座位数组），不允许走默认值`);
      }
      break;
    default:
      throw new Error(`事件 '${type}' 登记了未知模式 '${mode}'`);
  }
}

/**
 * 校验座位数组的**内容**：非空，且每个座位都在 1..playerCount 之内。
 * 约定：playerCount 未给出（null/undefined）时只校验下界 1，错误文案里的上界显示为 '?'；
 * 空数组单独报错——"谁都看不到"几乎总是笔误，不该被当成合法定向。
 *
 * @param {string} type 事件类型（只用于拼错误文案）
 * @param {number[]} seats 已经过形态校验的座位数组
 * @param {number} [playerCount] 本局人数
 */
function assertSeatRange(type, seats, playerCount) {
  if (!seats.length) throw new Error(`事件 '${type}' 的 visibleTo 不能是空数组（空数组等于谁都看不到，几乎总是笔误）`);
  for (const s of seats) {
    if (s < 1 || (playerCount != null && s > playerCount)) {
      throw new Error(`事件 '${type}' 的 visibleTo 含非法座位 ${s}（合法范围 1..${playerCount == null ? '?' : playerCount}）`);
    }
  }
}

/**
 * 校验一次 emit 的可见性。抛错即 fail-closed。
 * 约定：判定顺序固定为"类型是否登记 → visibleTo 形态 → 是否匹配登记模式 → 座位范围"，
 * 前一步不通过就不看后一步；全部通过返回 true（调用方只按断言使用，不依赖返回值内容）。
 *
 * @param {string} type 事件类型
 * @param {'all'|'god'|number[]|undefined} visibleTo 可见范围
 * @param {number} [playerCount] 给出时会校验座位号范围（防"座位 0 / 越界"这类笔误）
 * @returns {boolean} 恒为 true；不合法时抛错
 */
function assertEventVisibility(type, visibleTo, playerCount) {
  const mode = visibilityModeOf(type);
  const flags = assertVisibleToShape(type, visibleTo);
  assertModeMatches(type, mode, visibleTo, flags);
  if (flags.isSeats) assertSeatRange(type, visibleTo, playerCount);
  return true;
}

/**
 * 取事件的可见范围数组；非数组（'all'/'god'/undefined）返回 null。
 * 约定：调用方用 null 区分"没有定向名单"与"名单为空数组"这两种形态。
 *
 * @param {object} e 事件
 * @returns {number[]|null} 座位数组或 null
 */
function seatsOf(e) {
  return Array.isArray(e.visibleTo) ? e.visibleTo : null;
}

/**
 * "只给本人"类事件的语义判定（deal / vote_cast / ai_thinking）。
 * 约定：可见范围必须恰好一个座位、且就是事件的 actor；否则按传入文案前缀报问题。
 * 前缀由类型决定，本函数只负责补上 seq，便于按事件流定位。
 *
 * @param {object} e 事件
 * @param {number[]|null} seats 可见范围
 * @param {string} label 该类型的问题文案前缀
 * @returns {string|null} 问题文案；通过为 null
 */
function auditSelfOnly(e, seats, label) {
  if (seats && seats.length === 1 && seats[0] === e.actor) return null;
  return `${label} seq=${e.seq}`;
}

/**
 * 狼队频道事件的语义判定（teammates / wolf_propose / wolf_kill / wolf_kill_vote）。
 * 约定：可见范围必须非空，且**每一个**座位都是狼队成员（按角色表 team 判定，不硬编码角色名）；
 * 只要出现一个非狼座位就报泄漏，文案带上可见范围便于直接定位。
 *
 * @param {object} e 事件
 * @param {number[]|null} seats 可见范围
 * @param {(seat: number) => boolean} isWolfSeat 座位→是否狼队成员
 * @returns {string|null} 问题文案；通过为 null
 */
function auditWolfChannel(e, seats, isWolfSeat) {
  // 逐个座位确认是狼：任一非狼即视为频道泄漏
  if (seats && seats.length && !seats.some((s) => !isWolfSeat(s))) return null;
  return `狼队私密事件泄漏 seq=${e.seq} type=${e.type} vis=${describe(e.visibleTo)}`;
}

/**
 * 角色专属结果事件的语义判定（seer_check / witch_info / night_guard…）。
 * 约定：可见范围必须恰好是该角色本人——座位存在、长度为 1、且该座位**当前**角色等于期望角色；
 * 问题文案写明"应只给 X"，方便测试与排查直接比对角色代号。
 *
 * @param {object} e 事件
 * @param {number[]|null} seats 可见范围
 * @param {string} want 唯一有权看到的角色代号
 * @param {(seat: number) => string|null} role 座位→角色代号
 * @returns {string|null} 问题文案；通过为 null
 */
function auditRoleOnly(e, seats, want, role) {
  if (seats && seats.length === 1 && role(seats[0]) === want) return null;
  return `${e.type} 结果泄漏 seq=${e.seq} vis=${describe(e.visibleTo)}（应只给 ${want}）`;
}

/**
 * 单个事件的语义审计：按类型分派到上面三条判定，返回问题文案或 null。
 * 约定：三条判定的类型集合互不重叠，因此分派顺序不影响结果；
 * ai_reasoning 是上帝事件、本就不该出现在玩家可见流里，故不参与判定（与原 switch 的空分支等价）。
 *
 * @param {object} e 事件
 * @param {{role: Function, isWolfSeat: Function}} ctx 座位→角色/狼队身份的取值器
 * @returns {string|null} 问题文案；通过为 null
 */
function auditOneEvent(e, ctx) {
  const seats = seatsOf(e);
  if (Object.hasOwn(SELF_ONLY_LABELS, e.type)) return auditSelfOnly(e, seats, SELF_ONLY_LABELS[e.type]);
  if (WOLF_CHANNEL_TYPES.includes(e.type)) return auditWolfChannel(e, seats, ctx.isWolfSeat);
  const want = PRIVATE_ROLE_RULES[e.type];
  if (want) return auditRoleOnly(e, seats, want, ctx.role);
  return null;
}

/**
 * 语义审计（把原来只在测试/模拟里跑的 auditIsolation 提升为可随时调用的运行时断言）。
 * 结构校验（assertEventVisibility）看的是"有没有声明"，这里看的是"声明得对不对"：
 * 比如 seer_check 只能给预言家本人，vote_cast 只能给投票者本人。
 * 返回问题列表（空 = 通过）；调用方决定是抛错还是记录。
 *
 * @param {object} game 对局（需提供 player(seat) 与 events）
 * @returns {string[]} 问题文案列表；空数组表示通过
 */
function auditEventSemantics(game) {
  const { ROLES } = require('./roles');
  // 取该座位的角色（座位不存在时 null）
  const role = (s) => (game.player(s) ? game.player(s).role : null);
  // 该座位是否为狼队成员（按角色表的 team 判定，不硬编码角色名）
  const isWolfSeat = (s) => !!ROLES[role(s)] && ROLES[role(s)].team === 'wolf';
  const ctx = { role, isWolfSeat };
  const problems = [];
  for (const e of game.events) {
    const p = auditOneEvent(e, ctx);
    if (p) problems.push(p);
  }
  return problems;
}

module.exports = { EVENT_VISIBILITY, assertEventVisibility, auditEventSemantics, isSeatArray };
