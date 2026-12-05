/**
 * flow-validate.js — 对局任务输入校验器与发言截断留痕
 *
 * 负责各阶段玩家行动载荷（人类与 AI 共享）的格式合法性校验，
 * 包含发言超长截断与留痕、候选座位白名单校验、技能特定条件限制。
 */
'use strict';

const { outputError } = require('../render/output-language');

/** 发言正文上限（字）。超长截断并留痕 */
const SPEECH_MAX_CHARS = 600;

/** 单次决策的总时间闸（毫秒） */
const DECISION_TOTAL_MS = 60000;

/** 公开发言类 AI 任务集合 */
const PUBLIC_AI_TASKS = new Set(['speech', 'sheriff_speech', 'pk_speech', 'lastwords']);

/**
 * 截断发言并向上帝视角留痕
 * @param {object} game - 对局实例
 * @param {number} seat - 座位号
 * @param {string} raw - 原始发言正文
 * @returns {string} 截断后的正文
 */
function clipSpeech(game, seat, raw) {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (game.contentLocale === 'en-US' && !game.player(seat)?.isHuman) return t;
  if (t.length <= SPEECH_MAX_CHARS) return t;
  game.emit('llm_error', {
    actor: seat,
    visibleTo: 'god',
    data: { task: 'speech', error: `发言超长已截断（${t.length} → ${SPEECH_MAX_CHARS} 字）`, truncated: true },
  });
  return t.slice(0, SPEECH_MAX_CHARS);
}

/** 女巫解药部分校验 */
function validateWitchAntidote(payload, ex, fail) {
  if (!payload.antidote) return { ok: true, value: false };
  if (!ex.canAntidote) return fail('解药不可用（已用完或今晚无人被袭击）');
  return { ok: true, value: true };
}

/** 女巫毒药部分校验 */
function validateWitchPoison({ payload, ex, alive, asInt, fail }) {
  const poison = asInt(payload.poison || 0);
  if (!Number.isInteger(poison) || poison <= 0) return { ok: true, value: 0 };
  if (!ex.canPoison) return fail('毒药已用完');
  if (!alive.includes(poison)) return fail('毒药目标不合法');
  return { ok: true, value: poison };
}

/** 女巫用药：每晚最多一瓶，且受板规限制（能否自救等） */
function validateWitch({ payload, req, seat, alive, asInt, fail }) {
  const ex = req.extra || {};
  const antidote = validateWitchAntidote(payload, ex, fail);
  if (!antidote.ok) return antidote;
  const poison = validateWitchPoison({ payload, ex, alive, asInt, fail });
  if (!poison.ok) return poison;
  const value = { antidote: antidote.value, poison: poison.value };
  if (value.antidote && value.poison) return fail('每晚最多使用一瓶药');
  if (value.antidote && ex.killTarget === seat && !ex.selfSaveAllowed) return fail('本局规则不允许女巫自救');
  return { ok: true, value };
}

const V = {
  /** 白天发言（含竞选发言与 PK 发言）：可附带自爆意图 */
  speech: ({ payload, req, p, game, asInt, inCand, fail, task, seat }) => {
    const text = clipSpeech(game, seat, payload.text);
    if (!text) return fail('发言内容不能为空');
    const value = {
      text,
      explode: false,
      target: 0,
      withdraw: false,
      claims: Array.isArray(payload.claims) ? payload.claims.slice(0, 6) : [],
    };
    if (payload.explode) {
      if (!req.canExplode) return fail('当前不能自爆');
      if (!game.rules.allowSelfExplode) return fail('本局规则不允许自爆');
      value.explode = true;
      if (p.role === 'whitewolfking') {
        const t = asInt(payload.target);
        if (!inCand(t)) return fail('白狼王自爆必须选择一名带走的目标');
        value.target = t;
      }
    }
    if (task === 'sheriff_speech' && req.canWithdraw) value.withdraw = !!payload.withdraw;
    return { ok: true, value };
  },
  /** 只要求一段文本（遗言 / 狼队提议） */
  textOnly: ({ payload, fail, game, seat }) => {
    const text = clipSpeech(game, seat, payload.text);
    if (!text) return fail('内容不能为空');
    return { ok: true, value: { text } };
  },
  /** 狼队讨论：发言必填，可带刀口建议（0 = 建议空刀） */
  wolfChat: ({ payload, req, asInt, inCand, fail, game, seat }) => {
    const text = clipSpeech(game, seat, payload.text);
    if (!text) return fail('讨论发言不能为空');
    let target = 0;
    const raw = payload.target;
    if (raw !== undefined && raw !== null && raw !== 0 && raw !== '0') {
      const t = asInt(raw);
      if (!inCand(t)) return fail('建议的刀口目标不合法');
      target = t;
    } else if (!req.allowNone) {
      return fail('本局不允许空刀，请给出一名建议目标');
    }
    return { ok: true, value: { text, target } };
  },
  /** 骑士决斗：可选，选了就必须给存活的其他玩家 */
  duelCheck: ({ payload, seat, alive, asInt, fail }) => {
    const value = { duel: !!payload.duel, target: 0 };
    if (value.duel) {
      const t = asInt(payload.target);
      if (!Number.isInteger(t) || t === seat || !alive.includes(t)) return fail('决斗目标不合法（需一名存活的其他玩家）');
      value.target = t;
    }
    return { ok: true, value };
  },
  /** 自爆请求：白狼王必须带走一名存活的其他玩家 */
  explodeCheck: ({ payload, p, seat, alive, asInt, fail }) => {
    const value = { explode: !!payload.explode, target: 0 };
    if (value.explode && p.role === 'whitewolfking') {
      const t = asInt(payload.target);
      if (!Number.isInteger(t) || t === seat || !alive.includes(t)) return fail('白狼王自爆必须带走一名存活的其他玩家');
      value.target = t;
    }
    return { ok: true, value };
  },
  /** 人类狼轮到自己说话：可发一言，也可空手跳过 */
  wolfSay: ({ payload, game, seat }) => {
    const raw = typeof payload.text === 'string' ? payload.text.trim() : '';
    const text = game.contentLocale === 'en-US' && !game.player(seat)?.isHuman ? raw : raw.slice(0, 600);
    return { ok: true, value: { text, skipped: !text } };
  },
  /** 选一名候选（可空过）：守卫/刀人/各种投票共用 */
  pickTarget: ({ payload, noneOk, asInt, inCand, fail }) => {
    if (payload.abstain) payload.target = 0;
    const raw = payload.target;
    const t = asInt(raw);
    if (raw === undefined || raw === null || !Number.isInteger(t)) return fail('缺少目标（需要 target 字段）');
    if (t === 0) {
      if (!noneOk) return fail('不能弃票/空过，必须选择一名目标');
      return { ok: true, value: { target: 0 } };
    }
    if (!inCand(t)) return fail('目标不合法');
    return { ok: true, value: { target: t } };
  },
  /** 查验：不能查自己 */
  seerCheck: ({ payload, seat, asInt, inCand, fail }) => {
    const t = asInt(payload.target);
    if (!inCand(t)) return fail('查验目标不合法');
    if (t === seat) return fail('不能查验自己');
    return { ok: true, value: { target: t } };
  },
  /** 摄梦/诅咒/魅惑/暗恋：必须从候选中选一名（候选已排除自己），不允许空过 */
  mustPickOther: ({ payload, seat, asInt, inCand, fail }) => {
    const t = asInt(payload.target);
    if (!Number.isInteger(t)) return fail('缺少目标（需要 target 字段）');
    if (!inCand(t)) return fail('目标不合法');
    if (t === seat) return fail('不能选择自己');
    return { ok: true, value: { target: t } };
  },
  /** 女巫用药：每晚最多一瓶，且受板规限制（能否自救等） */
  witch: validateWitch,
  // 上警声明：把 payload.run 归一成布尔（缺省 false）
  sheriffRun: ({ payload }) => ({ ok: true, value: { run: !!payload.run } }),
  // 警徽移交：目标座位必须存活且是整数
  badgePass: ({ payload, alive, asInt, fail }) => {
    const t = asInt(payload.target || 0);
    if (!Number.isInteger(t) || t === 0) return { ok: true, value: { target: 0 } };
    if (!alive.includes(t)) return fail('警徽只能移交给存活玩家');
    return { ok: true, value: { target: t } };
  },
  // 发言方向：只接受规则允许的枚举值
  direction: ({ payload, fail }) => {
    if (payload.direction !== 'cw' && payload.direction !== 'ccw') return fail('方向必须是 cw（顺时针）或 ccw（逆时针）');
    return { ok: true, value: { direction: payload.direction } };
  },
  /** 开枪：可放弃（target 0） */
  shoot: ({ payload, alive, asInt, fail }) => {
    const t = asInt(payload.target || 0);
    if (!Number.isInteger(t) || t === 0) return { ok: true, value: { target: 0 } };
    if (!alive.includes(t)) return fail('开枪目标不合法');
    return { ok: true, value: { target: t } };
  },
  // 纯确认类任务：只回 confirmed 布尔（无 payload 视为 false）
  confirmOnly: ({ payload }) => ({ ok: true, value: { confirmed: !payload || payload.confirmed !== false } }),
};

const TASK_VALIDATORS = {
  speech: V.speech,
  sheriff_speech: V.speech,
  pk_speech: V.speech,
  lastwords: V.textOnly,
  wolf_propose: V.textOnly,
  wolf_chat: V.wolfChat,
  duel_check: V.duelCheck,
  explode_check: V.explodeCheck,
  wolf_say: V.wolfSay,
  night_guard: V.pickTarget,
  wolf_kill: V.pickTarget,
  vote: V.pickTarget,
  pk_vote: V.pickTarget,
  sheriff_vote: V.pickTarget,
  seer_check: V.seerCheck,
  night_dream: V.mustPickOther,
  crow_curse: V.mustPickOther,
  wolfbeauty_charm: V.mustPickOther,
  admirer_crush: V.mustPickOther,
  gargoyle_check: V.mustPickOther,
  gravedigger_confirm: V.confirmOnly,
  witch: V.witch,
  sheriff_run: V.sheriffRun,
  badge_pass: V.badgePass,
  direction: V.direction,
  shoot: V.shoot,
};

/** 归一化调用参数：支持对象入参或历史位置参数 */
function normalizeValidateArgs(args) {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && Object.hasOwn(args[0], 'task')) return args[0];
  return { task: args[0], payload: args[1], req: args[2], game: args[3], seat: args[4] };
}

/**
 * 校验某任务的行动载荷
 * 支持两种调用：validatePayload({ task, payload, req, game, seat }) 或历史位置参数。
 * @returns {{ok: boolean, value?: object, error?: string, code?: string}}
 */
function validatePayload(...args) {
  const { task, payload, req, game, seat } = normalizeValidateArgs(args);
  const p = game.player(seat);
  if (!p.isHuman) {
    if (payload?._evidenceError) return { ok: false, error: payload._evidenceError, code: 'AI_OUTPUT_EVIDENCE_INVALID' };
    const languageError = outputError(game.contentLocale, task, payload);
    if (languageError) return { ok: false, error: languageError, code: 'AI_OUTPUT_LANGUAGE_INVALID' };
  }
  const alive = game.aliveSeats();
  const cand = req.candidates || [];
  const ctx = {
    p, alive, cand, seat, req, task,
    game,
    noneOk: !!req.allowNone,
    payload: payload && typeof payload === 'object' ? payload : {},
  // 统一的失败出口：所有校验失败都走同一种返回形状
    fail: (error) => ({ ok: false, error }),
  // 目标是否在候选座位内（整数 + 属于候选列表）
    inCand: (t) => Number.isInteger(t) && cand.includes(t),
  // 转整数：非整数返回 NaN（由调用方决定如何拒绝）
    asInt: (v) => { const n = Number(v); return Number.isInteger(n) ? n : NaN; },
  };
  const validator = TASK_VALIDATORS[task];
  if (!validator) return { ok: false, error: '未知任务 ' + task };
  return validator(ctx);
}

module.exports = {
  SPEECH_MAX_CHARS,
  DECISION_TOTAL_MS,
  PUBLIC_AI_TASKS,
  clipSpeech,
  V,
  TASK_VALIDATORS,
  validatePayload,
};
