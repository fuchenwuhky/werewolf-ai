/**
 * schemas.js — 每任务一份 JSON Schema（response_format: json_schema）
 *
 * 目的：把"输出格式合法"从"提示词祈祷 + 事后校验重试"变成服务商侧的结构约束。
 *
 * 关键收益是 target 的 **enum**：候选座位由引擎算出（已排除出局/自己/非法目标），
 * 模型在结构上就不可能吐出一个不存在的座位号——这正是实测 87 次非法输出的主要来源。
 *
 * 严格模式要求：所有属性都必须出现在 required 里，且 additionalProperties: false。
 * 条件必填（例如"仅白狼王自爆时要 target"）在严格模式里表达不了，
 * 因此一律给默认值由 validatePayload 兜底（它本来就接受 explode:false / target:0）。
 */
'use strict';

const TEXT = { type: 'string' };
const BOOL = { type: 'boolean' };

/** 目标座位：枚举候选；无候选时不加 enum（空 enum 非法），交由校验层兜底 */
function seatProp(seats, { allowZero = false, exclude = null } = {}) {
  const ex = Number(exclude);
  // 归一化候选：只保留正整数座位号（非整数、0 与负数一律丢弃），顺序沿用入参
  let vals = (seats || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  // 需要排除的座位（通常是"不能选自己"）在这里剔除
  if (Number.isInteger(ex)) vals = vals.filter((n) => n !== ex);
  if (allowZero) vals.push(0);
  // 去重后升序：enum 的取值顺序稳定，schema 文本不随输入顺序漂移
  const uniq = [...new Set(vals)].sort((a, b) => a - b);
  const prop = { type: 'integer' };
  if (uniq.length) prop.enum = uniq;
  return prop;
}

/** 严格对象：所有属性必填 + 不允许额外属性 */
function strictObj(props) {
  return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}

/**
 * 宣称账本（B2）的 schema 片段：让模型自报"这句话里包含哪些身份/查验宣称"。
 *
 * 注意这只是**补充**：真正的记录由引擎的确定性扫描（`claims.js`）完成 ——
 * 模型漏报、少报、甚至故意不报，账本都不会失真（它本来就在撒谎，不能指望它自报）。
 * 模型自报的价值是覆盖规则扫不到的措辞（例如"我验的那个位置"）。
 */
const CLAIM_KINDS = ['seer', 'witch', 'guard', 'hunter', 'villager', 'other'];
const CLAIMS = {
  type: 'array',
  items: strictObj({
    kind: { type: 'string', enum: CLAIM_KINDS },
    subject: { type: 'integer' }, // 0 = 自认身份
    value: { type: 'string' },
  }),
};

/** task → { name, build(req, opts) } */
const BUILDERS = {
  // 发言类：可带自爆；白狼王自爆带人的目标必须落在候选座位上（与 validatePayload 的 inCand 严丝合缝）
  speech: (req) => strictObj({ text: TEXT, explode: BOOL, target: seatProp(req.candidates), withdraw: BOOL, claims: CLAIMS }),
  // 退水只在允许退水的轮次存在：不允许时把 withdraw **锁成 false**（enum 单值），
  // 否则模型会以为"我退水了"而引擎照样把它留在 PK 名单里 —— 模型侧与引擎侧的认知分歧，
  // 正是"看起来像 bug"的来源。校验器里另有一道同样的归一化（纵深防御）。
  sheriff_speech: (req) =>
    strictObj({
      text: TEXT,
      explode: BOOL,
      target: seatProp(req.candidates),
      withdraw: req.canWithdraw ? BOOL : { type: 'boolean', enum: [false] },
      claims: CLAIMS,
    }),
  // PK 发言：正文、自爆开关与候选目标（PK 轮不存在退水字段）
  pk_speech: (req) => strictObj({ text: TEXT, explode: BOOL, target: seatProp(req.candidates) }),
  // 遗言：只要一段正文
  lastwords: () => strictObj({ text: TEXT }),
  // 狼队内部提议：只要一段正文
  wolf_propose: () => strictObj({ text: TEXT }),
  // 狼队频道发言：只要一段正文
  wolf_say: () => strictObj({ text: TEXT }),

  // 狼队讨论：发言 + 可选刀口建议
  wolf_chat: (req) => strictObj({ text: TEXT, target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),

  // 单目标选择（夜晚行动 / 投票）
  // 守卫守人：目标必须落在候选座位上（请求允许"不行动"时才接受 0）
  night_guard: (req) => strictObj({ target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),
  // 狼刀：目标必须落在候选座位上（请求允许空刀时才接受 0）
  wolf_kill: (req) => strictObj({ target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),
  // 白天放逐投票：目标必须落在候选座位上
  vote: (req) => strictObj({ target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),
  // PK 轮投票：目标必须落在候选座位上
  pk_vote: (req) => strictObj({ target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),
  // 警长竞选投票：目标必须落在候选座位上
  sheriff_vote: (req) => strictObj({ target: seatProp(req.candidates, { allowZero: !!req.allowNone }) }),
  // 预言家查验：目标必须落在候选座位上
  seer_check: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 石像鬼查验：目标必须落在候选座位上
  gargoyle_check: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 摄梦人摄梦：目标必须落在候选座位上
  night_dream: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 乌鸦诅咒：目标必须落在候选座位上
  crow_curse: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 狼美人魅惑：目标必须落在候选座位上
  wolfbeauty_charm: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 暗恋者倾心：目标必须落在候选座位上
  admirer_crush: (req) => strictObj({ target: seatProp(req.candidates) }),
  // 掘墓人确认：只要一个布尔值
  gravedigger_confirm: () => strictObj({ confirmed: BOOL }),

  // 女巫：解药布尔 + 毒药目标（无候选，用存活座位）
  witch: (req, o) => strictObj({ antidote: BOOL, poison: seatProp(o.aliveSeats, { allowZero: true }) }),

  // 布尔与枚举类
  // 警长竞选表态：只要一个"是否上警"的布尔值
  sheriff_run: () => strictObj({ run: BOOL }),
  // 警长决定发言方向：顺时针或逆时针，二选一
  direction: () => strictObj({ direction: { type: 'string', enum: ['cw', 'ccw'] } }),
  // duel=true 时目标必须是"存活且非自己"（0 不合法）→ enum 不得含 0
  duel_check: (req, o) => strictObj({ duel: BOOL, target: seatProp(req.candidates, { exclude: o.seat }) }),
  // 白狼王自爆时目标必须"存活且非自己"；其他角色该字段被忽略 → enum 取存活且非自己即对所有角色安全
  explode_check: (req, o) => strictObj({ explode: BOOL, target: seatProp(o.aliveSeats, { exclude: o.seat }) }),

  // 允许 0（不行动/不移交）
  // 警徽移交：目标为存活座位，允许 0 表示不移交
  badge_pass: (req, o) => strictObj({ target: seatProp(o.aliveSeats, { allowZero: true }) }),
  // 猎人开枪：目标为存活座位，允许 0 表示不开枪
  shoot: (req, o) => strictObj({ target: seatProp(o.aliveSeats, { allowZero: true }) }),
};

/**
 * 构造 response_format。
 * @param {string} task 任务名
 * @param {object} request askValidated 的请求（carries candidates / allowNone / canExplode）
 * @param {{aliveSeats?: number[]}} opts
 * @returns {object|null} OpenAI 兼容的 response_format；未知任务返回 null（不加约束）
 */
function schemaFor(task, request = {}, opts = {}) {
  const b = BUILDERS[task];
  if (!b) return null;
  const schema = b(request, { aliveSeats: opts.aliveSeats || [], seat: opts.seat });
  if (opts.decisionEvidence) {
    const { PUBLIC_TASKS, INTENTS } = require('../decision/decision-evidence');
    if (PUBLIC_TASKS.has(task)) {
      const { MAX_ZH_CHARS, MAX_SCAN_CHARS } = require('../speech-guard');
      schema.properties.text = { type: 'string', maxLength: opts.decisionEvidence.contentLocale === 'en-US' ? MAX_SCAN_CHARS : MAX_ZH_CHARS };
      schema.properties.intent = { type: 'string', enum: INTENTS };
      // 逐条记录取 id 组成候选枚举：模型只能引用真实存在的账本条目
      const ids = opts.decisionEvidence.records.map(row => row.id);
      schema.properties.evidenceIds = { type: 'array', items: ids.length ? { type: 'integer', enum: ids } : { type: 'integer' } };
      schema.required.push('intent', 'evidenceIds');
    }
  }
  return {
    type: 'json_schema',
    json_schema: { name: `ww_${task}`, strict: true, schema },
  };
}

module.exports = { schemaFor, seatProp, strictObj, BUILDERS };
