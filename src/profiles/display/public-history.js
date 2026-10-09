'use strict';
const crypto = require('node:crypto');
const { EVENT_VISIBILITY } = require('../../engine/rules/visibility');
const { ROLES } = require('../../engine/rules/roles');
const { renderEvent } = require('../../engine/render/render');
const Locale = require('../../../web/shared/game-locale');
const Content = require('../../../web/shared/content-locale');

const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000000;
const seat = value => Number.isInteger(value) && value >= 0 && value <= 128;
const text = value => typeof value === 'string' ? value : '';
const field = (to, from, key, check) => { if (check(from[key])) to[key] = from[key]; };
const list = (value, map) => Array.isArray(value) && value.length <= 128 ? value.map(map).filter(Boolean) : [];
const tally = value => Object.fromEntries(Object.entries(value || {}).filter(([key, n]) => /^\d{1,3}$/.test(key) && seat(+key) && number(n)).slice(0, 128));

function isPublicHistoryEvent(e) {
  if (!e || e.visibleTo !== 'all' || typeof e.type !== 'string' || ['private', 'god'].includes(EVENT_VISIBILITY[e.type])) return false;
  if (e.type === 'speech' && e.data?.context === 'wolf') return false;
  const system = e.type === 'system' ? e.data?.code || Locale.legacySystem(text(e.text))?.code : null;
  return !['wolf_discussion', 'wolf_skip', 'wolf_extra_round'].includes(system);
}

/** Only public facts required for display. Never copy a full data object, player role, memory or token. */
function displayEvent(e, source) {
  const raw = e.data && typeof e.data === 'object' ? e.data : {}, d = {};
  let structured = true;
  switch (e.type) {
    case 'phase':
      field(d, raw, 'title', v => typeof v === 'string');
      field(d, raw, 'code', v => ['setup', 'night', 'dawn', 'sheriff', 'speech', 'vote', 'pk', 'over'].includes(v));
      if (number(raw.params?.count)) d.params = { count: raw.params.count };
      structured = !!d.title || !!d.code; break;
    case 'night_step':
      field(d, raw, 'step', v => Object.hasOwn(Locale.NIGHT_EN, v)); field(d, raw, 'label', v => typeof v === 'string');
      field(d, raw, 'index', number); field(d, raw, 'total', number);
      structured = !!d.step && number(d.index) && number(d.total); break;
    case 'speech':
      d.text = text(raw.text); field(d, raw, 'context', v => ['day', 'sheriff', 'pk', 'lastwords'].includes(v));
      structured = typeof raw.text === 'string' && raw.context !== 'wolf'; break;
    case 'system': {
      if (Object.hasOwn(Locale.SYSTEM_EN, raw.code)) {
        d.code = raw.code; const p = raw.params || {}, safe = {};
        for (const key of ['round', 'total', 'seat', 'target', 'start']) field(safe, p, key, number);
        if (Array.isArray(p.seats)) safe.seats = p.seats.filter(seat).slice(0, 128);
        if (typeof p.role === 'string' && (Object.hasOwn(ROLES, p.role) || Object.values(ROLES).some(r => r.name === p.role))) safe.role = p.role;
        d.params = safe;
      }
      structured = !!d.code || !!Locale.legacySystem(e.text || ''); break;
    }
    case 'deaths':
      d.deaths = list(raw.deaths, value => seat(value?.seat) && value.seat ? {
        seat: value.seat, ...(source.rules?.revealOnDeath === true && Object.hasOwn(Locale.CAUSE_EN, value.cause) ? { cause: value.cause } : {}),
      } : null);
      structured = Array.isArray(raw.deaths); break;
    case 'role_reveal':
      field(d, raw, 'seat', seat); field(d, raw, 'role', v => Object.hasOwn(ROLES, v)); structured = !!d.seat && !!d.role; break;
    case 'sheriff_run': field(d, raw, 'run', v => typeof v === 'boolean'); structured = typeof d.run === 'boolean'; break;
    case 'withdraw': case 'sheriff_none': case 'ai_status': break;
    case 'sheriff_elected': field(d, raw, 'seat', seat); structured = !!(d.seat || e.actor); break;
    case 'badge_pass': field(d, raw, 'to', seat); structured = seat(d.to); break;
    case 'direction':
      field(d, raw, 'by', seat); field(d, raw, 'startSeat', seat); field(d, raw, 'direction', v => ['cw', 'ccw'].includes(v));
      structured = !!d.by && !!d.startSeat && !!d.direction; break;
    case 'vote_reveal': {
      d.votes = list(raw.votes, v => seat(v?.seat) && v.seat && seat(v.target)
        ? { seat: v.seat, target: v.target, ...(number(v.weight) ? { weight: v.weight } : {}) } : null);
      d.tally = tally(raw.tally); d.curseBonus = tally(raw.curseBonus);
      d.ballotsMissing = !Array.isArray(raw.votes) || raw.votes.length > 128 || d.votes.length !== raw.votes.length;
      d.totalsMissing = !raw.tally || typeof raw.tally !== 'object' || Array.isArray(raw.tally)
        || Object.entries(raw.tally).some(([key, n]) => /^\d{1,3}$/.test(key) && (!seat(+key) || !number(n)))
        || d.votes.length > 0 && Object.keys(d.tally).length === 0;
      d.incomplete = d.ballotsMissing || d.totalsMissing || d.votes.some(v => !number(v.weight));
      // A partial archive is readable, but missing weights/totals are never guessed or recomputed.
      structured = true; break;
    }
    case 'vote_progress':
      field(d, raw, 'done', number); field(d, raw, 'total', number);
      structured = number(d.done) && number(d.total) && d.done <= d.total; break;
    case 'claim':
      field(d, raw, 'kind', v => ['seer', 'witch', 'guard', 'hunter', 'villager', 'other'].includes(v));
      field(d, raw, 'subject', seat); field(d, raw, 'value', v => typeof v === 'string' && v.length > 0 && v.length <= 16);
      structured = !!d.kind && seat(d.subject) && !!d.value; break;
    case 'idiot_save': field(d, raw, 'seat', seat); structured = !!d.seat; break;
    case 'duel': case 'explode': case 'shoot': field(d, raw, 'target', seat); structured = seat(d.target); break;
    case 'game_over':
      field(d, raw, 'winner', v => ['good', 'wolf', 'draw', 'none', null].includes(v)); d.reason = text(raw.reason);
      field(d, raw, 'terminated', v => typeof v === 'boolean');
      field(d, raw, 'terminationReason', v => ['manual', 'call_budget'].includes(v)); structured = Object.hasOwn(d, 'winner'); break;
    case 'game_paused': field(d, raw, 'kind', v => ['quota', 'permission'].includes(v)); structured = !!d.kind; break;
    default: structured = false;
  }
  return { event: { type: e.type, day: number(e.day) ? e.day : 0, phase: text(e.phase),
    actor: seat(e.actor) && e.actor > 0 ? e.actor : null, text: text(e.text), data: d }, structured };
}

function auxiliaryText(event, locale) {
  const d = event.data, english = locale === 'en-US';
  if (event.type === 'vote_progress') return english ? `Votes received: ${d.done}/${d.total}.` : `投票收集：${d.done}/${d.total}。`;
  if (event.type === 'vote_reveal' && d.incomplete) {
    const ballots = d.votes.map(v => {
      const target = v.target === 0 ? english ? 'abstain' : '弃票' : english ? String(v.target) : `${v.target}号`;
      const weight = number(v.weight) ? english ? `weight ${v.weight}` : `权重 ${v.weight}` : english ? 'weight not recorded' : '权重未记录';
      return `${english ? v.seat : `${v.seat}号`} → ${target} (${weight})`;
    }).join('; ');
    const totals = Object.entries(d.tally).map(([target, n]) => `${target}: ${n}`).join(', ');
    const parts = [english ? 'Incomplete archived vote record.' : '旧投票记录不完整。',
      ballots ? english ? `Recorded ballots: ${ballots}.` : `已记录投票：${ballots}。`
        : english ? 'No readable individual ballots recorded.' : '没有可读取的逐座位投票记录。'];
    if (d.ballotsMissing && ballots) parts.push(english ? 'Some ballots could not be read.' : '部分投票无法读取。');
    if (totals) parts.push(english ? `Recorded totals: ${totals}.` : `已记录总票数：${totals}。`);
    if (d.totalsMissing) parts.push(english ? 'Totals are missing or incomplete; they have not been reconstructed.' : '总票数缺失或不完整，未推算补全。');
    return parts.join(' ');
  }
  if (event.type !== 'claim') return null;
  const actor = seat(event.actor) && event.actor > 0 ? english ? `Seat ${event.actor}` : `${event.actor}号` : english ? 'A player' : '一名玩家';
  const role = d.kind === 'other' ? english ? 'other role' : '其他身份' : Content.roleName(d.kind, ROLES[d.kind], locale);
  if (d.subject === 0 && d.value === 'self') return english ? `${actor} claims the ${role} role (unverified).` : `${actor}自称${role}（未经证实）。`;
  const subject = d.subject ? english ? `Seat ${d.subject}` : `${d.subject}号` : english ? 'themself' : '自己';
  const values = english ? { wolf: 'wolf', good: 'good', save: 'saved', poison: 'poisoned' } : { wolf: '狼人', good: '好人', save: '救过', poison: '毒过' };
  const value = values[d.value] || d.value;
  return english ? `${actor} claims ${role} information about ${subject}: ${value} (unverified).` : `${actor}声称${role}信息：${subject} · ${value}（未经证实）。`;
}

function projectPublicHistoryRow(e, source = {}, withPresentation = false) {
  if (!isPublicHistoryEvent(e)) return null;
  const game = { roles: ROLES, players: (Array.isArray(source.players) ? source.players : []).filter(p => p && typeof p === 'object').map(p => ({ seat: p.seat, name: text(p.name), englishName: text(p.englishName) })),
    rules: { revealOnDeath: source.rules?.revealOnDeath === true,
      sheriffVoteWeight: number(source.rules?.sheriffVoteWeight) ? source.rules.sheriffVoteWeight : 1.5 } };
  const { event, structured } = displayEvent(e, source);
  let original = text(e.text);
  if (!original && structured) {
    // Speech content is not in e.text in real engine events. Keep it separate from the speaker label.
    try { original = auxiliaryText(event, 'zh-CN') ?? (e.type === 'speech' ? event.data.text : renderEvent(game, event)); } catch (_) { /* Preserve a damaged old event rather than inventing a fact. */ }
  }
  const row = { seq: Number(e.seq), day: number(e.day) ? e.day : 0, phase: text(e.phase), type: e.type,
    actor: seat(e.actor) && e.actor > 0 ? e.actor : null, text: original,
    ts: (typeof e.ts === 'number' && Number.isFinite(e.ts)) || typeof e.ts === 'string' ? e.ts : null };
  if (withPresentation) {
    let english = null;
    try { english = structured ? auxiliaryText(event, 'en-US') ?? Locale.event(game, event, 'en-US') : null; } catch (_) { /* Invalid archived payload: only the original may be used. */ }
    if (!Locale.validEnglishDisplay(english)) english = Locale.validEnglishDisplay(original) ? original : '';
    const context = event.data.context;
    const action = { sheriff: 'Sheriff speech', pk: 'Runoff speech', lastwords: 'Last words' }[context] || 'Speech';
    row.presentation = { englishText: english || '', englishLabel: e.type === 'speech' ? `${seat(e.actor) && e.actor > 0 ? 'Seat ' + e.actor : 'Player'} · ${action}` : 'Public event',
      kind: e.type === 'speech' ? 'speech' : e.type === 'phase' ? 'phase' : 'system', needsTranslation: !!original && !english,
      sourceHash: crypto.createHash('sha256').update(original).digest('hex'),
      sourceEventHash: crypto.createHash('sha256').update(JSON.stringify([row.seq, row.day, row.phase, row.type, row.actor, event.data.context || null, original])).digest('hex') };
  }
  return row;
}
module.exports = { isPublicHistoryEvent, projectPublicHistoryRow };
