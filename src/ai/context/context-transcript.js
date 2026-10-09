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
    out.push(isEn ? `──── Day ${d} Transcript ────` : `──── 第${d}天实录 ────`);
    for (const e of evs) {
      if (NOISE_TYPES.has(e.type)) continue;
      const line = spotlightEvent(game, e, renderEvent(game, e, game?.contentLocale));
      if (line && line.trim()) out.push(line);
    }
  }
  return out.join('\n');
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
  const rows = ledger.events.filter(event => days.includes(event.day)).map(event => ({
    event,
    text: spotlightEvent(game, event, renderEvent(game, event, game?.contentLocale)),
  })).filter(row => row.text?.trim());
  const kept = [];
  const includedDays = new Set();
  const sampleNote = isEn
    ? `(${rows.length} complete events omitted due to budget; no truncated speeches below)\n`
    : `（预算已省略 ${rows.length} 条完整事件；以下没有截断发言）\n`;
  let used = estimateTokens(sampleNote) + 4;

  const build = selected => {
    const events = selected.map(row => row.event);
    const byDay = new Map();
    for (const event of events) {
      if (!byDay.has(event.day)) byDay.set(event.day, []);
      byDay.get(event.day).push(event);
    }
    const note = selected.length < rows.length
      ? (isEn
          ? `(${rows.length - selected.length} complete events omitted due to budget; no truncated speeches below)\n`
          : `（预算已省略 ${rows.length - selected.length} 条完整事件；以下没有截断发言）\n`)
      : '';
    return note + renderTranscript(game, { events, byDay }, days);
  };

  for (let i = rows.length - 1; i >= 0; i--) {
    const dayHeader = isEn ? `──── Day ${rows[i].event.day} Transcript ────\n` : `──── 第${rows[i].event.day}天实录 ────\n`;
    const row = rows[i];
    const cost = estimateTokens(row.text) + 2 + (includedDays.has(row.event.day) ? 0 : estimateTokens(dayHeader) + 2);
    if (used + cost <= budgetTokens) {
      kept.unshift(row);
      includedDays.add(row.event.day);
      used += cost;
    }
  }
  let text = build(kept);
  while (kept.length && estimateTokens(text) > budgetTokens) {
    kept.shift();
    text = build(kept);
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
