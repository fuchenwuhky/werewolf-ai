/** Public, fixed judge cues only. Never accepts arbitrary speech, reasoning or private events. */
'use strict';
(function (root) {
  const VERSION = 'judge-core-1';
  const ids = ['match-start', 'night-open', 'day-open', 'sheriff-open', 'speech-open', 'vote-open', 'pk-open',
    'night-admirer', 'night-guard', 'night-dreamer', 'night-wolfbeauty', 'night-crow', 'night-wolf', 'night-seer', 'night-witch',
    'peaceful-night', 'deaths-announced', 'sheriff-join', 'sheriff-decline', 'sheriff-withdraw', 'sheriff-none', 'sheriff-elected',
    'badge-transfer', 'badge-destroy', 'order-cw', 'order-ccw', 'explode', 'shoot-hit', 'shoot-skip', 'duel', 'idiot-save',
    'vote-results', 'exile-tie', 'exile-none', 'exile-result', 'sheriff-tie', 'sheriff-retie', 'sheriff-candidates',
    'badge-swallowed', 'election-interrupted', 'duel-win', 'duel-fail', 'game-paused', 'game-ended', 'good-win', 'wolf-win', 'draw', 'sound-check'];
  const CUES = Object.freeze(Object.fromEntries(ids.map(id => [id, Object.freeze({ id, key: `audio.cue.${id}`, track: 'narration', visibility: 'public' })])));
  const phases = { setup: 'match-start', night: 'night-open', dawn: 'day-open', sheriff: 'sheriff-open', speech: 'speech-open', vote: 'vote-open', pk: 'pk-open' };
  const systems = { exile_tie: 'exile-tie', all_abstain: 'exile-none', runoff_tie: 'exile-none', sheriff_tie: 'sheriff-tie',
    sheriff_candidates: 'sheriff-candidates', badge_swallowed: 'badge-swallowed',
    election_interrupted: 'election-interrupted', duel_win: 'duel-win', duel_fail: 'duel-fail', speech_order: 'order-cw' };
  function cueFor(event) {
    if (!event || event.visibleTo !== 'all' || !Number.isSafeInteger(event.seq) || event.seq <= 0) return null;
    const d = event.data || {}; let id;
    switch (event.type) {
      case 'phase': id = phases[d.code]; break;
      case 'night_step': id = 'night-' + d.step; break;
      case 'deaths': id = Array.isArray(d.deaths) && !d.deaths.length ? 'peaceful-night' : 'deaths-announced'; break;
      case 'sheriff_run': id = d.run ? 'sheriff-join' : 'sheriff-decline'; break;
      case 'withdraw': id = 'sheriff-withdraw'; break;
      case 'sheriff_none': id = 'sheriff-none'; break;
      case 'sheriff_elected': id = 'sheriff-elected'; break;
      case 'badge_pass': id = d.to ? 'badge-transfer' : 'badge-destroy'; break;
      case 'direction': id = d.direction === 'ccw' ? 'order-ccw' : 'order-cw'; break;
      case 'explode': id = 'explode'; break;
      case 'shoot': id = d.target ? 'shoot-hit' : 'shoot-skip'; break;
      case 'duel': id = 'duel'; break;
      case 'idiot_save': id = 'idiot-save'; break;
      case 'vote_reveal': id = 'vote-results'; break;
      case 'game_paused': id = 'game-paused'; break;
      case 'game_over': id = d.terminated ? 'game-ended' : d.winner === 'good' ? 'good-win' : d.winner === 'wolf' ? 'wolf-win' : 'draw'; break;
      case 'system': id = systems[d.code]; break;
    }
    return CUES[id] || null;
  }
  const api = { VERSION, CUES, cueFor };
  root.WWAudioCatalog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
