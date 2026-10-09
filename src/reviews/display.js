'use strict';
// Read-only projection. An old rule review can be reformatted from its saved facts, never replayed or overwritten.
const { Game } = require('../engine/game/game');
const { ROLES } = require('../engine/rules/roles');
const { reviewFacts } = require('../engine/resolution/review');
const { ruleDisplayTexts } = require('../ai/agent/persona/coach');
const validText = value => typeof value === 'string' && value.length <= 32000;
function snapshot(source, events) {
  if (source?.finished !== true || !Array.isArray(source.players) || !source.players.length || !Array.isArray(events)) return null;
  const seats = new Set();
  for (const p of source.players) {
    if (!p || !Number.isInteger(p.seat) || p.seat < 1 || p.seat > 128 || seats.has(p.seat) || !ROLES[p.role]) return null;
    seats.add(p.seat);
  }
  if (events.some(e => !e || typeof e.type !== 'string' || !Number.isInteger(e.day) || e.day < 0 || e.data != null && (typeof e.data !== 'object' || Array.isArray(e.data)))) return null;
  const game = { ...source, events, player: seat => source.players.find(p => p.seat === seat) || null,
    categoryOf: Game.prototype.categoryOf, factionOf: Game.prototype.factionOf, crush: source.crush || {} };
  return game;
}
function projectReview(review, { game, events = game?.events, mock = false, persistence = 'saved' } = {}) {
  if (!review || typeof review !== 'object' || !['running', 'done', 'error'].includes(review.status)) return null;
  const out = { status: review.status, mode: ['rule', 'ai'].includes(review.mode) ? review.mode : null,
    text: validText(review.text) ? review.text : '', seat: Number.isInteger(review.seat) ? review.seat : null,
    at: Number.isFinite(review.at) ? review.at : null, contentLocale: (review.contentLocale || game?.contentLocale) === 'en-US' ? 'en-US' : 'zh-CN',
    fallbackReason: validText(review.fallbackReason) ? review.fallbackReason : null,
    fallbackReasonCode: ['mock', 'provider'].includes(review.fallbackReasonCode) ? review.fallbackReasonCode : null,
    displayTexts: null };
  if (review.displayCopy != null) out.displayCopy = require('./display-copy').normalize(review.displayCopy);
  if (out.status === 'done') out.persistence = ['pending', 'failed', 'recovery'].includes(persistence) ? persistence : 'saved';
  if (out.mode !== 'rule' || out.status !== 'done') return out;
  const copy = {};
  for (const locale of ['zh-CN', 'en-US']) if (validText(review.displayTexts?.[locale]) && review.displayTexts[locale].trim()) copy[locale] = review.displayTexts[locale];
  if (!copy['en-US'] || !copy['zh-CN']) {
    try {
      const saved = snapshot(game, events), facts = saved && saved.player(out.seat) && reviewFacts(saved, out.seat);
      if (facts) {
        const rebuilt = ruleDisplayTexts(facts, saved);
        for (const locale of ['zh-CN', 'en-US']) if (!copy[locale]) copy[locale] = rebuilt[locale];
        out.displayOrigin = 'saved-facts';
      } else out.displayUnavailable = true;
    } catch (_) { out.displayUnavailable = true; }
  }
  out.displayTexts = Object.keys(copy).length ? copy : null;
  if (!out.fallbackReasonCode && mock) out.fallbackReasonCode = 'mock';
  return out;
}
module.exports = { projectReview, snapshot };
