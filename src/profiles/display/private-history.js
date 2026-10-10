'use strict';
const crypto = require('node:crypto');
const { ROLES } = require('../../engine/rules/roles');
const { renderEvent } = require('../../engine/render/render');
const Locale = require('../../../web/shared/game-locale');
const P = require('./private-displays'), D = require('./history-displays');
const TYPES = new Set(['deal', 'teammates', 'vote_cast', 'seer_check', 'witch_info', 'witch_action', 'night_guard', 'night_dream',
  'wolfbeauty_charm', 'crow_curse', 'admirer_crush', 'gargoyle_check', 'gravedigger_info', 'wolf_propose', 'speech', 'wolf_kill', 'wolf_kill_vote', 'role_reveal', 'system', 'ai_reasoning']);
// 座位号：0 是"无目标/弃票"的合法占位，128 是最大座位数；非整数或越界一律视为脏数据。
const seat = value => Number.isInteger(value) && value >= 0 && value <= 128;
// 文本兜底：只接受字符串；null、数字、对象等一律退化为空串，调用方不必再判类型。
const txt = value => typeof value === 'string' ? value : '';

/**
 * 事件与观察范围的形式校验：范围合法、seq 是正安全整数、类型在私密白名单内、事件确实带可见性标注。
 *
 * 这是私密历史的第一道门：任一条件不成立就整条丢弃，不做"字段缺失即补默认值"的兜底。
 * 注意判定顺序——seq 先于类型，因此 e 为 null/undefined 时不会读到 e.type。
 *
 * @param {object} e 待判定的事件（允许为 null/undefined）
 * @param {string} scope 观察范围（god 或 player:N）
 * @returns {boolean} 形式是否成立
 */
function isWellFormedPrivateEvent(e, scope) {
  return P.validScope(scope) && D.seqOk(e?.seq) && TYPES.has(e.type) && P.privateVisibility(e);
}

/**
 * 事件类型自身的可见性约束：AI 推理只允许上帝视角留存；狼人频道发言只认 context 为 wolf 的记录。
 *
 * 约定：公开语境的 speech、以及被标成"给玩家看"的 ai_reasoning，即使类型在白名单里也不进私密历史。
 *
 * @param {object} e 已通过形式校验的事件
 * @returns {boolean} 类型自身的可见性是否成立
 */
function typeVisibilityOk(e) {
  if (e.type === 'ai_reasoning' && e.visibleTo !== 'god') return false;
  if (e.type === 'speech' && e.data?.context !== 'wolf') return false;
  return true;
}

/**
 * 观察者是否有权看到该条记录：god 全可见；玩家视角要求 visibleTo 是座位号数组且包含本人座位。
 *
 * @param {object} e 已通过形式校验的事件
 * @param {string} scope 观察范围（god 或 player:N）
 * @returns {boolean} 该观察范围是否可见
 */
function scopeCanSee(e, scope) {
  if (scope === 'god') return true;
  return Array.isArray(e.visibleTo) && e.visibleTo.includes(+scope.slice(7));
}

/**
 * 判断一条事件是否属于"某个观察范围可见的私密历史"。
 *
 * 可见性边界（按顺序判定，任一不成立即不可见，且不抛错）：
 * 1. 观察范围与事件形式必须成立（见 isWellFormedPrivateEvent）；
 * 2. 类型自身的可见性约束必须成立（见 typeVisibilityOk）；
 * 3. god 全可见，玩家只可见 visibleTo 里含本人座位的记录。
 *
 * @param {object} e 事件（允许为 null/undefined）
 * @param {string} scope 观察范围（god 或 player:N）
 * @returns {boolean} 是否进入该范围的私密历史
 */
function isPrivateHistoryEvent(e, scope) {
  if (!isWellFormedPrivateEvent(e, scope) || !typeVisibilityOk(e)) return false;
  return scopeCanSee(e, scope);
}

/**
 * 计算历史源的指纹，用于把访问租约绑定到"这一份源数据"上。
 *
 * 约定：只摘要不变量（对局 id、规则、玩家的座位与是否人类、事件流），昵称、角色、记忆等
 * 可变或敏感字段不进摘要；同一份源每次计算结果相同（幂等），源被改动即指纹失效。
 *
 * @param {{game: object, events: object[]}} source 私密历史源
 * @returns {string} 十六进制 sha256 指纹
 */
function sourceIdentity({ game, events }) {
  return crypto.createHash('sha256').update(JSON.stringify([game.id, game.rules,
    // 玩家摘要只保留座位号与"是否人类"；昵称、角色、记忆等玩家字段不进指纹
    (game.players || []).map(p => [p.seat, p.isHuman === true]), events])).digest('hex');
}

/**
 * 写入一个必填字段：校验通过才复制进展示载荷，否则把整条载荷标记为无效。
 *
 * 约定：不抛异常、不改写入参、不把非法值改写成默认值；失败只体现在 ctx.valid 上，
 * 由调用方决定如何降级展示。
 *
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @param {string} key 字段名（与引擎事件同名，展示层不重命名）
 * @param {(value: *) => boolean} check 该字段的合法性谓词
 * @returns {void}
 */
function requireField(ctx, key, check) {
  if (check(ctx.raw[key])) ctx.data[key] = ctx.raw[key];
  else ctx.valid = false;
}

/**
 * 写入一个可选字段：只有原始载荷显式带有该字段时才走必填校验。
 *
 * 约定："缺省"与"显式给出但非法"是两回事——后者仍把整条载荷判为无效，不做静默忽略。
 *
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @param {string} key 字段名
 * @param {(value: *) => boolean} check 该字段的合法性谓词
 * @returns {void}
 */
function optionalField(ctx, key, check) {
  if (Object.hasOwn(ctx.raw, key)) requireField(ctx, key, check);
}

// 载荷净化器的分组表：每个类型只能出现在一个分组里，三张表加 system 必须与下方各 switch 的 case 完全对应。
const ROLE_CHECK_TYPES = new Set(['deal', 'teammates', 'role_reveal', 'seer_check', 'gargoyle_check']);
const SEAT_TYPES = new Set(['gravedigger_info', 'witch_info', 'witch_action', 'night_guard', 'wolf_kill', 'wolf_kill_vote', 'vote_cast']);
const TARGET_TYPES = new Set(['night_dream', 'wolfbeauty_charm', 'crow_curse', 'admirer_crush']);

/**
 * 身份、队友与查验类事件的字段净化（deal / teammates / role_reveal / seer_check / gargoyle_check）。
 *
 * 约定：身份必须是角色表登记过的 id；座位必须是 1..128 的正整数；结论必须是布尔值，
 * "未知"不允许伪装成 false。类型不在本组内即判无效（分组由 applyTypeRules 保证）。
 *
 * @param {string} type 事件类型
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @returns {void}
 */
function applyRoleCheckRules(type, ctx) {
  switch (type) {
    // 发牌：只保留角色 id，记忆等附带字段不进展示载荷
    case 'deal': requireField(ctx, 'role', id => Object.hasOwn(ROLES, id)); break;
    // 狼队友：座位数组允许为空，但长度上限 128 且每个元素都是正整数座位
    case 'teammates': requireField(ctx, 'seats', value => Array.isArray(value) && value.length <= 128 && value.every(s => seat(s) && s > 0)); break;
    // 翻牌：角色与座位缺一不可，座位 0 不算有效翻牌
    case 'role_reveal': requireField(ctx, 'role', id => Object.hasOwn(ROLES, id)); requireField(ctx, 'seat', s => seat(s) && s > 0); break;
    // 预言家查验：目标必须是真实座位，结论必须是布尔值
    case 'seer_check': requireField(ctx, 'target', s => seat(s) && s > 0); requireField(ctx, 'isWolf', value => typeof value === 'boolean'); break;
    // 石像鬼查验：目标座位 + 角色表登记过的 id
    case 'gargoyle_check': requireField(ctx, 'target', s => seat(s) && s > 0); requireField(ctx, 'role', id => Object.hasOwn(ROLES, id)); break;
    default: ctx.valid = false;
  }
}

/**
 * 座位与用药类事件的字段净化（gravedigger_info / witch_info / witch_action / night_guard /
 * wolf_kill / wolf_kill_vote / vote_cast）。
 *
 * 约定：这些字段里的座位 0 是合法占位（弃票、无人被刀），负数或越界才算脏数据；
 * day 允许缺省，显式给出则必须是非负整数。
 *
 * @param {string} type 事件类型
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @returns {void}
 */
function applySeatRules(type, ctx) {
  switch (type) {
    // 守墓人：day 可缺省，被放逐座位必填；isWolf 允许显式 null（表示当年未记录）
    case 'gravedigger_info': optionalField(ctx, 'day', n => Number.isInteger(n) && n >= 0); requireField(ctx, 'exiledSeat', seat); optionalField(ctx, 'isWolf', value => typeof value === 'boolean' || value === null); break;
    // 女巫用药信息：killTarget 允许 0，表示当晚无人被刀
    case 'witch_info': requireField(ctx, 'killTarget', seat); break;
    // 女巫行动：解药与毒药都必须显式表态，两个座位字段同样允许 0
    case 'witch_action': requireField(ctx, 'antidote', value => typeof value === 'boolean'); requireField(ctx, 'killTarget', seat); requireField(ctx, 'poison', seat); break;
    // 夜间动作与投票：target 允许 0（弃票/无目标），但必须是 0..128 的整数座位
    case 'night_guard': case 'wolf_kill': case 'wolf_kill_vote': case 'vote_cast': requireField(ctx, 'target', seat); break;
    default: ctx.valid = false;
  }
}

/**
 * 目标座位与魅惑类事件的字段净化（night_dream / wolfbeauty_charm / crow_curse / admirer_crush）。
 *
 * 约定：目标必须是 1..128 的真实座位；可选字段缺省时按引擎语义取默认（非连续、无额外票），
 * 但显式给出的非法值仍判无效。
 *
 * @param {string} type 事件类型
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @returns {void}
 */
function applyTargetRules(type, ctx) {
  switch (type) {
    // 摄梦：目标座位必填，consecutive 可缺省（缺省即非连续）
    case 'night_dream': requireField(ctx, 'target', s => seat(s) && s > 0); optionalField(ctx, 'consecutive', value => typeof value === 'boolean'); break;
    // 魅惑与暗恋：只保留目标座位
    case 'wolfbeauty_charm': case 'admirer_crush': requireField(ctx, 'target', s => seat(s) && s > 0); break;
    // 乌鸦诅咒：目标座位必填，额外票数可缺省，给出则必须是 0..10 的有限数
    case 'crow_curse': requireField(ctx, 'target', s => seat(s) && s > 0); optionalField(ctx, 'voteBonus', n => Number.isFinite(n) && n >= 0 && n <= 10); break;
    default: ctx.valid = false;
  }
}

/**
 * 拷贝系统提示的 params 白名单字段（round / total / seat / target / start）。
 *
 * 约定：只接受 0..1000000 的整数，字符串、负数、超大数与缺失一律丢弃；不做类型转换、
 * 不猜默认值，缺字段由渲染器的既有兜底逻辑处理。键顺序与白名单顺序一致。
 *
 * @param {object} raw 原始事件载荷
 * @returns {object} 白名单参数副本（新建对象）
 */
function copySystemParams(raw) {
  const params = {};
  for (const key of ['round', 'total', 'seat', 'target', 'start']) {
    if (Number.isInteger(raw.params?.[key]) && raw.params[key] >= 0 && raw.params[key] <= 1000000) params[key] = raw.params[key];
  }
  return params;
}

/**
 * 系统提示类事件的字段净化（system）。
 *
 * 约定：只认 Locale 登记过的 code；params 走白名单拷贝（见 copySystemParams），座位列表
 * 截断到 128 个。未登记的 code 只有在 legacy 文本可识别时才继续，否则整条判为无效。
 *
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @param {object} e 原始事件（只读，仅用于 legacy 文本判定）
 * @returns {void}
 */
function applySystemRules(ctx, e) {
  const raw = ctx.raw, data = ctx.data;
  if (Object.hasOwn(Locale.SYSTEM_EN, raw.code)) {
    data.code = raw.code; data.params = copySystemParams(raw);
    // 座位列表：只保留 1..128 的整数座位，超出 128 个的部分截断，而不是整条拒绝
    if (Array.isArray(raw.params?.seats)) data.params.seats = raw.params.seats.filter(s => seat(s) && s > 0).slice(0, 128);
    if (Object.hasOwn(ROLES, raw.params?.role)) data.params.role = raw.params.role;
  } else if (!Locale.legacySystem(txt(e.text))) ctx.valid = false;
}

/**
 * 把事件类型分派给对应的字段净化器；未登记的类型整条判为无效（不猜、不兜底放行）。
 *
 * @param {object} e 私密事件
 * @param {{raw: object, data: object, valid: boolean}} ctx 净化上下文
 * @returns {void}
 */
function applyTypeRules(e, ctx) {
  if (ROLE_CHECK_TYPES.has(e.type)) return applyRoleCheckRules(e.type, ctx);
  if (SEAT_TYPES.has(e.type)) return applySeatRules(e.type, ctx);
  if (TARGET_TYPES.has(e.type)) return applyTargetRules(e.type, ctx);
  if (e.type === 'system') return applySystemRules(ctx, e);
  ctx.valid = false;
}

/**
 * 校验并净化单条私密事件的载荷，只放行该类型白名单内的字段。
 *
 * 可见性边界：返回的 data 是新建对象，绝不引用调用方的 e.data，也不会回写事件本身；
 * 记忆、提示词、调试字段等一律不进入展示载荷。失败处理：任一必填字段非法即整条判无效
 * （由调用方以 invalidPayload 呈现），而不是丢掉单个字段后继续。
 *
 * @param {object} e 私密事件
 * @returns {{data: object, valid: boolean}} 净化后的字段副本与整体有效性
 */
function sanitizePrivateData(e) {
  const ctx = { raw: e.data || {}, data: {}, valid: true };
  applyTypeRules(e, ctx);
  return { data: ctx.data, valid: ctx.valid };
}

/**
 * 事件行动者的展示值：座位号合法且为正才保留，否则记 null（0 与缺失都表示"无行动者"）。
 *
 * @param {object} e 私密事件
 * @returns {number|null} 座位号或 null
 */
function actorOf(e) {
  return seat(e.actor) && e.actor ? e.actor : null;
}

/**
 * 构造只供渲染器使用的"最小对局视图"。
 *
 * 可见性边界：玩家只带座位号与两种语言的昵称，角色、记忆、token 等一律不带入，
 * 因此渲染器即使出错也拿不到私密字段；rules 只暴露乌鸦票加成，缺失或非法时取 0.5。
 *
 * @param {object} source 对局数据（players/rules）
 * @param {string} scope 观察范围（god 或 player:N）
 * @returns {object} 渲染视图
 */
function buildRenderGame(source, scope) {
  const players = (source.players || [])
    // 座位号缺失或越界的玩家记录不进渲染视图（渲染器按座位取昵称）
    .filter(p => p && seat(p.seat))
    // 玩家摘要只保留座位号与两种语言的昵称
    .map(p => ({ seat: p.seat, name: txt(p.name), englishName: txt(p.englishName) }));
  return { roles: ROLES, players,
    me: scope === 'god' ? null : { seat: +scope.slice(7) },
    rules: { crowVoteBonus: Number.isFinite(source.rules?.crowVoteBonus) ? source.rules.crowVoteBonus : 0.5 } };
}

/**
 * 组装"可编辑"私密历史行（狼队讨论、上帝视角推理等允许人工翻译的记录）。
 *
 * 约定：沿用私密展示层的行结构，只补三处——editable 置真、英文标签前置座位号、
 * 狼人提议带上目标座位；行对象由展示层新建，不回写事件本身。
 *
 * @param {object} e 私密事件
 * @param {object} source 对局数据
 * @param {string} scope 观察范围
 * @returns {object} 可编辑的历史行
 */
function projectEditableRow(e, source, scope) {
  const row = P.projectPrivateDisplayRow(e, source, true, scope);
  row.presentation.editable = true;
  row.presentation.englishLabel = (row.actor ? `Seat ${row.actor} · ` : '') + row.presentation.englishLabel;
  if (e.type === 'wolf_propose' && seat(e.data?.target) && e.data.target) row.presentation.targetSeat = e.data.target;
  return row;
}

/**
 * 组装只读历史行的最终对象。
 *
 * 约定：只输出本行自身的事实与展示标签（不含角色、记忆、提示词、密钥）；
 * englishText 为空即 needsTranslation 置真，载荷非法时 invalidPayload 置真，
 * 供前端决定是否提示"记录已损坏"；day 缺失或非法按第 0 天处理。
 *
 * @param {{e: object, scope: string, actor: number|null, text: string, english: string, valid: boolean}} parts 行字段
 * @returns {object} 只读历史行
 */
function buildReadOnlyRow({ e, scope, actor, text, english, valid }) {
  return { seq: e.seq, day: Number.isInteger(e.day) && e.day >= 0 ? e.day : 0, phase: txt(e.phase), type: e.type,
    actor, text,
    presentation: { viewerScope: scope, editable: false, kind: 'private', englishText: english, englishLabel: actor ? `Seat ${actor} · Private record` : 'Private record',
      needsTranslation: !!text && !english, invalidPayload: !valid } };
}

/**
 * 组装"只读"私密历史行（发牌、查验、用药、系统提示等结构化事实）。
 *
 * 可见性边界：只输出本行自身的事实与展示标签，不含角色、记忆、提示词、密钥。
 * 失败处理：载荷非法或英文渲染抛错时，invalidPayload 置真、englishText 置空并退回原文，
 * 缺失事实绝不猜测；渲染器抛错被就地吞掉，不让单条坏记录拖垮整页历史。
 *
 * @param {object} e 私密事件
 * @param {object} source 对局数据
 * @param {string} scope 观察范围
 * @returns {object} 只读的历史行
 */
function projectReadOnlyRow(e, source, scope) {
  const sanitized = sanitizePrivateData(e);
  const data = sanitized.data;
  let valid = sanitized.valid;
  const game = buildRenderGame(source, scope);
  const safeEvent = { type: e.type, actor: actorOf(e), data, text: txt(e.text) };
  let original = txt(e.text), english = '';
  if (valid) {
    try { original = renderEvent(game, safeEvent) || original; english = Locale.event(game, safeEvent, 'en-US') || ''; } catch (_) { valid = false; }
  }
  if (!valid || !Locale.validEnglishDisplay(english)) english = '';
  return buildReadOnlyRow({ e, scope, actor: safeEvent.actor, text: original, english, valid });
}

/**
 * 投影单条私密历史行；不可见时返回 null（调用方据此过滤，而不是抛错）。
 *
 * 约定：可编辑与只读两条路径互斥，先按展示层能力判定可编辑性，再决定走哪条；
 * 两条路径都不改动入参事件与对局数据（幂等：同一入参多次调用结果一致）。
 *
 * @param {object} e 私密事件
 * @param {object} source 对局数据（players/rules）
 * @param {string} scope 观察范围（god 或 player:N）
 * @returns {object|null} 历史行；不可见返回 null
 */
function projectPrivateHistoryRow(e, source, scope) {
  if (!isPrivateHistoryEvent(e, scope)) return null;
  if (P.isPrivateDisplayEvent(e, scope)) return projectEditableRow(e, source, scope);
  return projectReadOnlyRow(e, source, scope);
}
module.exports = { isPrivateHistoryEvent, projectPrivateHistoryRow, sourceIdentity };
