/**
 * prompts.js — 提示词构建
 * system 消息整局不变（规则 + 身份 + 座位表 + 人格），是前缀缓存命中的基础；
 * 动态信息（新事件、当前任务）只出现在追加的最后一条 user 消息里。
 */
'use strict';
const { ROLES } = require('../../../engine/rules/roles');
const { badgeHoldFor } = require('../persona/strategies');
const English = require('./prompts-en');
const evidence = require('../decision/decision-evidence');
const { buildCommonPrompt, buildPersonalPrompt, buildSystemPrompt } = require('./system-prompts');
const { buildZhTaskInstruction } = require('./task-prompts-zh');

/**
 * 警长专属提示段（只在 player.isSheriff 时非空）：
 * kind='speech' → 发言归票注入持徽打法全文；kind='vote' → 仅票权提醒。
 */
function sheriffNote(player, kind, voteWeight) {
  if (!player.isSheriff) return '';
  if (kind === 'vote') return `（注意：你是警长，这一票算 ${voteWeight} 票，你的归票方向会带动全场票型）`;
  const hold = badgeHoldFor(player.role);
  return hold ? `\n【警徽打法】${hold}` : '';
}

/** Code-generated turn boundary: never infer a future speech from a role, name or personality. */
function speechTimeline(game, player, req, contract) {
  return evidence.render(contract || evidence.build(game, player, req), player);
}

/** 候选目标提示；无候选时返回空串 */
function candidateNote(list) {
  return list && list.length ? `可选目标座位：${list.join('、')}。` : '';
}

/** 生成一句发言的 JSON 示例 */
function speechExample(text, extra = {}) {
  return JSON.stringify({ text, intent: 'question', evidenceIds: [], ...extra });
}

/** 某角色一句经验教训里的终局真值行 */
function truthLine(p) {
  return `${p.seat}号 ${p.name}=${ROLES[p.role].name}（${p.alive ? '存活' : '出局'}）`;
}

/** 每种任务的指令与 JSON 格式要求 */
function taskInstruction(game, player, req, contract) {
  if (game.contentLocale === 'en-US') return English.task(game, player, req, contract);
  const retryNote = req._retryNote ? `\n\n⚠️ ${req._retryNote}` : '';
  const base = speechTimeline(game, player, req, contract) + '\n请只输出一个 JSON 对象，不要输出任何其他文字或代码围栏。';
  return buildZhTaskInstruction({
    game,
    player,
    req,
    cand: candidateNote,
    speechExample,
    sheriffNote,
    tail: `${base}${retryNote}`,
  });
}



/** 局终复盘指令：对照"当时的判断"与"终局真相"提炼跨局经验（借鉴清华 Werewolf 框架 critical mind） */
function lessonInstruction(game, player, digestsText) {
  if (game.contentLocale === 'en-US') return English.lessons(game, player, digestsText);
  const truthParts = [];
  for (const p of game.players) truthParts.push(truthLine(p));
  const truth = truthParts.join('；');
  return [
    `你是狼人杀游戏中的 ${player.seat}号，本局身份【${ROLES[player.role].name}】，本局已结束：${game.winner === 'good' ? '好人阵营获胜' : game.winner === 'wolf' ? '狼人阵营获胜' : '平局（未分胜负）'}，你所在的阵营${game.winner === 'good' || game.winner === 'wolf' ? ((game.categoryOf(player) === 'wolf') === (game.winner === 'wolf') ? '获胜' : '失败') /* 整改 LOGIC-01：暗恋者按绑定对象的最终阵营结算 */ : '未分胜负'}。`,
    '',
    '—— 你本局的每日反思纪要（你当时的判断与状态）——',
    digestsText || '（本局没有留下反思纪要）',
    '',
    '—— 终局真相 ——',
    truth,
    '',
    '请对照"你当时的判断"与"终局真相"，提炼 2~3 条可复用的经验教训：哪些判断被证实、哪些被证伪、哪类局面下你该改变策略。',
    '要求：每条不超过 80 字；具体、可执行、贴合你的身份视角（如"双预言家对跳时，先看谁的上警路线与票型更自洽再站边"），不要"多思考""要谨慎"这类空话。',
    '只输出一个 JSON 对象：{"lessons":["...","..."]}',
  ].join('\n');
}

/** 每日反思指令：把刚结束的一天压缩成结构化纪要 + 更新怀疑度表（借鉴 AgentVerse/清华框架的 reflection） */
function reflectionInstruction(game, player, { day, eventsText, days }) {
  if (game.contentLocale === 'en-US') return English.reflection(game, player, day, eventsText, days);
  const span = days && days.length > 1
    ? `第 ${days[0]} 天到第 ${day} 天（其中若干天信息量很低，已合并为一条纪要）`
    : `第 ${day} 天`;
  return [
    `你是狼人杀游戏中的 ${player.seat}号。${span}已经结束，下面是你以自己的视角看到的这些天全部事件。`,
    '请完成两件事，只输出一个 JSON 对象（不要任何其他文字或代码围栏）：',
    '先在心里完成推理，只输出最终 JSON；不要输出推理过程、标题或 Markdown。',
    '{"summary":"...","suspicion":{"<座位号>":<-100~100的整数>}}',
    'summary 要求（不超过 400 字）：',
    '1.【身份判断】对每个仍在场玩家的一句话判断（怀疑谁/信任谁 + 核心理由 + 置信度高/中/低）；',
    '2.【关键发言】这一天最重要的 3~5 条发言（谁、什么立场、声称了什么）；',
    '3.【事实与我的推断】只写你在上面的公开事件里**确实看到过**的死亡、翻牌、票型，以及你从它们推出的结论。',
    '   注意：这段纪要是你自己的复述，会被原样当作"你的记忆"注入后续提示词；引擎每轮还会另给你一份',
    '   权威的公开硬事实时间线。所以这里**不要写你没看到的事**——写错一次，之后的每一轮都会带着这个错误推理。',
    '4.【我的状态】我说过的话、做过的承诺、暴露程度，以及我下一步的打算。',
    'suspicion 要求：对每个仍存活的其他玩家给一个怀疑度分值——+100 表示基本确定是狼，0 表示未知，-100 表示基本确定是好人；',
    '基于今天及之前的发言、票型、死讯与你掌握的私密信息修正；宁近勿远：拿不准就在 ±30 以内小幅调整。',
    '',
    '──── 第' + day + '天事件 ────',
    eventsText,
  ].join('\n');
}

module.exports = { buildSystemPrompt, buildCommonPrompt, buildPersonalPrompt, taskInstruction, reflectionInstruction, lessonInstruction };
