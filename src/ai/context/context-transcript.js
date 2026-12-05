/**
 * context-transcript.js — L2 可见事件实录渲染与预算裁剪
 *
 * 负责渲染玩家视角的逐日逐字实录，以及在预算紧张时
 * 按完整授权事件（保留聚光灯标记，绝不截断单句文本）自后向前修剪实录流。
 */
'use strict';

const { renderEvent } = require('../../engine/render/render');
const { spotlightEvent } = require('../agent/persona/spotlight');
const { estimateTokens } = require('../accounting/tokens');
const { NOISE_TYPES } = require('./context-facts');

/** 生成某天实录标题 */
function transcriptDayHeader(day, isEn) {
  return isEn ? `──── Day ${day} Transcript ────` : `──── 第${day}天实录 ────`;
}

/** 渲染一条事件；噪声类型或空文本返回空串 */
function transcriptLine(game, e) {
  if (NOISE_TYPES.has(e.type)) return '';
  const line = spotlightEvent(game, e, renderEvent(game, e, game?.contentLocale));
  return line && line.trim() ? line : '';
}

/**
 * 渲染 L2 实录：指定天数数组内每天的可见事件逐字实录
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {Array<number>} days - 需渲染的天数列表
 * @returns {string} 逐字实录纯文本
 */
function renderTranscript(game, ledger, days) {
  const isEn = String(game.contentLocale || '').startsWith('en');
  const out = [];
  for (const d of days) {
    const evs = ledger.byDay.get(d) || [];
    if (!evs.length) continue;
    out.push(transcriptDayHeader(d, isEn));
    for (const e of evs) {
      const line = transcriptLine(game, e);
      if (line) out.push(line);
    }
  }
  return out.join('\n');
}

/** 收集预算内可裁剪的事件行（保留聚光灯文本，已去空文本） */
function collectRows(game, ledger, days) {
  const rows = [];
  for (const event of ledger.events) {
    if (!days.includes(event.day)) continue;
    const text = spotlightEvent(game, event, renderEvent(game, event, game?.contentLocale));
    if (text && text.trim()) rows.push({ event, text });
  }
  return rows;
}

/** 生成省略事件条数提示 */
function omissionNote(omitted, isEn) {
  return isEn
    ? `(${omitted} complete events omitted due to budget; no truncated speeches below)\n`
    : `（预算已省略 ${omitted} 条完整事件；以下没有截断发言）\n`;
}

/**
 * 按选中的事件行渲染实录，并在有省略时加提示
 * @param {object} game 对局
 * @param {Array<object>} selected 选中的事件行
 * @param {object} context { rows, isEn, days }
 * @returns {string}
 */
function renderSelected(game, selected, { rows, isEn, days }) {
  const events = [];
  const byDay = new Map();
  for (const row of selected) {
    events.push(row.event);
    if (!byDay.has(row.event.day)) byDay.set(row.event.day, []);
    byDay.get(row.event.day).push(row.event);
  }
  const note = selected.length < rows.length ? omissionNote(rows.length - selected.length, isEn) : '';
  return note + renderTranscript(game, { events, byDay }, days);
}

/**
 * 按完整授权事件（保留聚光灯边界）从后向前裁剪实录文本
 * @param {object} game - 对局实例
 * @param {object} ledger - 聚合账本
 * @param {Array<number>} days - 天数列表
 * @param {number} budgetTokens - 预算 Token 数
 * @returns {{text: string, kept: number, omitted: number}} 裁剪后文本与保留计数
 */
function trimTranscript(game, ledger, days, budgetTokens) {
  const isEn = String(game?.contentLocale || '').startsWith('en');
  const rows = collectRows(game, ledger, days);
  const kept = [];
  const includedDays = new Set();
  const sampleNote = omissionNote(rows.length, isEn);
  let used = estimateTokens(sampleNote) + 4;

  for (let i = rows.length - 1; i >= 0; i--) {
    const dayHeader = transcriptDayHeader(rows[i].event.day, isEn) + '\n';
    const row = rows[i];
    const cost = estimateTokens(row.text) + 2 + (includedDays.has(row.event.day) ? 0 : estimateTokens(dayHeader) + 2);
    if (used + cost <= budgetTokens) {
      kept.unshift(row);
      includedDays.add(row.event.day);
      used += cost;
    }
  }
  let text = renderSelected(game, kept, { rows, isEn, days });
  while (kept.length && estimateTokens(text) > budgetTokens) {
    kept.shift();
    text = renderSelected(game, kept, { rows, isEn, days });
  }
  return {
    text: estimateTokens(text) <= budgetTokens ? text : '',
    kept: kept.length,
    omitted: rows.length - kept.length,
  };
}

module.exports = {
  renderTranscript,
  trimTranscript,
};
