'use strict';
const crypto = require('node:crypto');
const { ROLES } = require('../../engine/rules/roles');
const { renderEvent } = require('../../engine/render/render');
const Locale = require('../../../web/shared/game-locale');
const P = require('./private-displays'), D = require('./history-displays');
const TYPES = new Set(['deal', 'teammates', 'vote_cast', 'seer_check', 'witch_info', 'witch_action', 'night_guard', 'night_dream',
  'wolfbeauty_charm', 'crow_curse', 'admirer_crush', 'gargoyle_check', 'gravedigger_info', 'wolf_propose', 'speech', 'wolf_kill', 'wolf_kill_vote', 'role_reveal', 'system', 'ai_reasoning']);
const seat = value => Number.isInteger(value) && value >= 0 && value <= 128;
const txt = value => typeof value === 'string' ? value : '';
function isPrivateHistoryEvent(e, scope) {
  if (!P.validScope(scope) || !D.seqOk(e?.seq) || !TYPES.has(e.type) || !P.privateVisibility(e)) return false;
  if (e.type === 'ai_reasoning' && e.visibleTo !== 'god' || e.type === 'speech' && e.data?.context !== 'wolf') return false;
  return scope === 'god' || Array.isArray(e.visibleTo) && e.visibleTo.includes(+scope.slice(7));
}
function sourceIdentity({ game, events }) {
  return crypto.createHash('sha256').update(JSON.stringify([game.id, game.rules,
    (game.players || []).map(p => [p.seat, p.isHuman === true]), events])).digest('hex');
}
function projectPrivateHistoryRow(e, source, scope) {
  if (!isPrivateHistoryEvent(e, scope)) return null;
  const editable = P.isPrivateDisplayEvent(e, scope);
  if (editable) {
    const row = P.projectPrivateDisplayRow(e, source, true, scope);
    row.presentation.editable = true;
    row.presentation.englishLabel = (row.actor ? `Seat ${row.actor} · ` : '') + row.presentation.englishLabel;
    if (e.type === 'wolf_propose' && seat(e.data?.target) && e.data.target) row.presentation.targetSeat = e.data.target;
    return row;
  }
  const raw = e.data || {}, data = {}; let valid = true;
  const required = (key, check) => { if (check(raw[key])) data[key] = raw[key]; else valid = false; };
  const optional = (key, check) => { if (Object.hasOwn(raw, key)) required(key, check); };
  switch (e.type) {
    case 'deal': required('role', id => Object.hasOwn(ROLES, id)); break;
    case 'teammates': required('seats', value => Array.isArray(value) && value.length <= 128 && value.every(s => seat(s) && s > 0)); break;
    case 'role_reveal': required('role', id => Object.hasOwn(ROLES, id)); required('seat', s => seat(s) && s > 0); break;
    case 'seer_check': required('target', s => seat(s) && s > 0); required('isWolf', value => typeof value === 'boolean'); break;
    case 'gargoyle_check': required('target', s => seat(s) && s > 0); required('role', id => Object.hasOwn(ROLES, id)); break;
    case 'gravedigger_info': optional('day', n => Number.isInteger(n) && n >= 0); required('exiledSeat', seat); optional('isWolf', value => typeof value === 'boolean' || value === null); break;
    case 'witch_info': required('killTarget', seat); break;
    case 'witch_action': required('antidote', value => typeof value === 'boolean'); required('killTarget', seat); required('poison', seat); break;
    case 'night_guard': case 'wolf_kill': case 'wolf_kill_vote': case 'vote_cast': required('target', seat); break;
    case 'night_dream': required('target', s => seat(s) && s > 0); optional('consecutive', value => typeof value === 'boolean'); break;
    case 'wolfbeauty_charm': case 'crow_curse': case 'admirer_crush':
      required('target', s => seat(s) && s > 0);
      if (e.type === 'crow_curse') optional('voteBonus', n => Number.isFinite(n) && n >= 0 && n <= 10);
      break;
    case 'system': {
      if (Object.hasOwn(Locale.SYSTEM_EN, raw.code)) {
        data.code = raw.code; data.params = {};
        for (const key of ['round', 'total', 'seat', 'target', 'start']) {
          if (Number.isInteger(raw.params?.[key]) && raw.params[key] >= 0 && raw.params[key] <= 1000000) data.params[key] = raw.params[key];
        }
        if (Array.isArray(raw.params?.seats)) data.params.seats = raw.params.seats.filter(s => seat(s) && s > 0).slice(0, 128);
        if (Object.hasOwn(ROLES, raw.params?.role)) data.params.role = raw.params.role;
      } else if (!Locale.legacySystem(txt(e.text))) valid = false;
      break;
    }
    default: valid = false;
  }
  const game = { roles: ROLES, players: (source.players || []).filter(p => p && seat(p.seat)).map(p => ({ seat: p.seat, name: txt(p.name), englishName: txt(p.englishName) })),
    me: scope === 'god' ? null : { seat: +scope.slice(7) }, rules: { crowVoteBonus: Number.isFinite(source.rules?.crowVoteBonus) ? source.rules.crowVoteBonus : 0.5 } };
  const safeEvent = { type: e.type, actor: seat(e.actor) && e.actor ? e.actor : null, data, text: txt(e.text) };
  let original = txt(e.text), english = '';
  if (valid) {
    try { original = renderEvent(game, safeEvent) || original; english = Locale.event(game, safeEvent, 'en-US') || ''; } catch (_) { valid = false; }
  }
  if (!valid || !Locale.validEnglishDisplay(english)) english = '';
  return { seq: e.seq, day: Number.isInteger(e.day) && e.day >= 0 ? e.day : 0, phase: txt(e.phase), type: e.type,
    actor: safeEvent.actor, text: original,
    presentation: { viewerScope: scope, editable: false, kind: 'private', englishText: english, englishLabel: safeEvent.actor ? `Seat ${safeEvent.actor} · Private record` : 'Private record',
      needsTranslation: !!original && !english, invalidPayload: !valid } };
}
module.exports = { isPrivateHistoryEvent, projectPrivateHistoryRow, sourceIdentity };
