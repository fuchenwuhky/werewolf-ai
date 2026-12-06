'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROLES } = require('../../../src/engine/rules/roles');
const Cast = require('../../../web/ai-cast');
const Names = require('../../../src/ai/agent/persona/names').ALL;
const Public = require('../../../src/profiles/display/public-history');
const Private = require('../../../src/profiles/display/private-history');
const Stats = require('../../../web/shared/stats-bucket');
const Locale = require('../../../web/shared/game-locale');
const { mobileNotes, impl: mobileImpl } = require('../../helpers/helpers-mobile-notes');
const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const desktopImpl = name => desktop.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\r?\\n`))[0];
const event = (type, data, visibleTo = 'all') => ({ seq: 1, day: 1, phase: 'over', actor: 6, type, data, visibleTo, text: '' });

test('every built-in English name remains readable in public and authorized private role reveals', () => {
  assert.equal(Cast.displayName('旧约焚毁', 'en-US'), 'Burnt Covenant');
  for (const name of Names) for (const role of Object.keys(ROLES)) {
    const source = { players: [{ seat: 6, name, englishName: Cast.displayName(name, 'en-US'), role: 'HIDDEN-ROLE' }] };
    const data = { seat: 6, role };
    const before = JSON.stringify(source);
    for (const row of [Public.projectPublicHistoryRow(event('role_reveal', data), source, true),
      Private.projectPrivateHistoryRow(event('role_reveal', data, [6]), source, 'player:6')]) {
      assert.ok(row.presentation.englishText.includes(source.players[0].englishName), `${name}/${role}`);
      assert.equal(row.presentation.needsTranslation, false, `${name}/${role}`);
      assert.equal(/\p{Script=Han}/u.test(row.presentation.englishText), false);
      assert.equal(JSON.stringify(row).includes('HIDDEN-ROLE'), false);
    }
    assert.equal(JSON.stringify(source), before);
    assert.equal(Private.projectPrivateHistoryRow(event('role_reveal', data, [6]), source, 'player:5'), null);
  }
});

test('English prose and names containing error-like words are not deleted; typed malformed facts stay untranslated', () => {
  const source = { players: [{ seat: 6, name: 'NaN Undefined Covenant' }] };
  const speech = 'The translation unavailable message is not evidence. Undefined and NaN are words here.';
  assert.equal(Public.projectPublicHistoryRow(event('speech', { text: speech, context: 'day' }), source, true).presentation.englishText, speech);
  assert.ok(Public.projectPublicHistoryRow(event('role_reveal', { seat: 6, role: 'guard' }), source, true).presentation.englishText.includes(source.players[0].name));
  for (const data of [{ seat: 6, role: 'not-a-role' }, { seat: NaN, role: 'guard' }, { seat: 6 }, { seat: 6, role: 42 }]) {
    assert.equal(Public.projectPublicHistoryRow(event('role_reveal', data), source, true).presentation.englishText, '');
    const row = Private.projectPrivateHistoryRow(event('role_reveal', data, [6]), source, 'player:6');
    assert.equal(row.presentation.englishText, ''); assert.equal(row.presentation.invalidPayload, true);
  }
});

test('known exact display placeholders are invalid, not arbitrary substrings or error-like player names', () => {
  for (const text of ['', null, 42, '狼人', 'Translation needed for this original text.', 'System event translation unavailable.']) {
    assert.equal(Locale.validEnglishDisplay(text), false, String(text));
  }
  for (const text of ['Burnt Covenant', 'NaN', 'Undefined', 'A translation unavailable notice is not a role reveal.']) {
    assert.equal(Locale.validEnglishDisplay(text), true, text);
  }
});

test('manual and budget termination are not draws; explicit false and natural draws keep existing statistics', () => {
  const rows = [
    [{ winner: 'none', terminated: true, mock: true }, 'profile.endedEarly'],
    [{ winner: 'good', terminated: true }, 'profile.endedEarly'],
    [{ winner: 'none', terminationReason: 'call_budget' }, 'profile.endedEarly'],
    [{ winner: 'none', winReason: '玩家手动终止对局' }, 'profile.endedEarly'],
    [{ winner: 'draw', terminated: false, terminationReason: 'manual', winReason: '终止' }, 'profile.draw'],
    [{ winner: 'none' }, 'profile.draw'], ['draw', 'profile.draw'], ['wolf', 'profile.wolfWon'],
    [{ winner: 'good' }, 'profile.goodWon'], [{ winner: null }, 'profile.ended'],
  ];
  for (const [row, key] of rows) assert.equal(Stats.resultKey(row), key);
  assert.equal(Stats.bucketOf(rows[0][0]), 'mock');
  const summary = Stats.summarize([{ finished: true, winner: 'none', terminated: true, faction: 'good' },
    { finished: true, winner: 'draw', terminated: false, faction: 'good' },
    { finished: true, winner: 'good', terminated: false, faction: 'good' }]);
  assert.equal(summary.formal.wins, 1); assert.equal(summary.formal.draws, 1); assert.equal(summary.formal.decided, 1);
  assert.equal(summary.buckets.terminated, 1); assert.equal(summary.rate, 1);
});

for (const kind of ['mobile matches', 'mobile player centre', 'desktop player centre']) test(`${kind} actual rows use termination semantics and re-localize in place`, () => {
  const f = mobileNotes({ locale: 'en-US' }); f.scope.WWStatsBucket = Stats;
  f.scope.WWContentLocale = require('../../../web/shared/content-locale');
  f.scope.SessionModel = { canResume: () => false, canStart: () => false };
  const isDesktop = kind.startsWith('desktop'), matchList = kind === 'mobile matches';
  for (const name of [isDesktop ? 'pcWinnerText' : 'winnerText', matchList ? 'buildMyGamesRows' : 'pcGameRow']) {
    vm.runInContext(isDesktop ? desktopImpl(name) : mobileImpl(name), f.scope);
  }
  const row = { id: 'ended-A', finished: true, winner: 'none', terminated: true, terminationReason: 'manual', mock: true, day: 1 };
  const before = JSON.stringify(row);
  if (matchList) f.scope.buildMyGamesRows([row], f.scope.el('div')); else f.scope.pcGameRow(row, false);
  const label = f.nodes.find(n => n.cls === (matchList ? 'pm-name' : 'pc-name'));
  assert.match(label.textContent, /Ended early/); assert.doesNotMatch(label.textContent, /Draw/);
  f.setLocale('zh-CN'); assert.match(label.textContent, /提前结束/);
  f.setLocale('en-US'); assert.match(label.textContent, /Ended early/);
  assert.equal(JSON.stringify(row), before);
});

test('an engine early-stop winner none is still a complete English public event', () => {
  const e = event('game_over', { winner: 'none', reason: '玩家手动终止对局', terminationReason: 'manual', terminated: true });
  const row = Public.projectPublicHistoryRow(e, {}, true);
  assert.equal(row.presentation.needsTranslation, false);
  assert.match(row.presentation.englishText, /Match ended early\. The player ended the match\./);
  assert.equal(/\p{Script=Han}/u.test(row.presentation.englishText), false);
});

test('phase header prioritizes completion, pause and a revealed human pending action, never a broadcast cue', () => {
  const view = { phase: 'night', pending: { task: 'night_guard', pendingId: 'unchanged' } };
  const before = JSON.stringify(view);
  assert.equal(Locale.phaseHeader(view, 'en-US', { roleRevealed: false }), 'Night');
  assert.equal(Locale.phaseHeader(view, 'en-US', { roleRevealed: true }), 'Night · Your turn');
  assert.equal(Locale.phaseHeader({ ...view, paused: { kind: 'quota' } }, 'en-US', { roleRevealed: true }), 'Paused');
  assert.equal(Locale.phaseHeader({ ...view, paused: {}, finished: true }, 'en-US', { roleRevealed: true }), 'Finished');
  assert.equal(Locale.phaseHeader({ phase: 'speech' }, 'en-US', { roleRevealed: true }), 'Daytime speeches');
  assert.equal(Locale.phaseHeader(view, 'zh-CN', { roleRevealed: true, oldLabels: require('../../../web/shared/phase-label').PHASE_LABEL }), '夜晚 · 轮到你行动');
  assert.equal(JSON.stringify(view), before);
});

for (const kind of ['mobile', 'desktop']) test(`${kind} actual waiting text ignores stale night broadcast progress`, () => {
  const f = mobileNotes({ locale: 'en-US' }); f.state.lastNightStep = { step: 'witch', index: 4, total: 4 };
  f.scope.queuedInterruptText = () => '';
  vm.runInContext(kind === 'mobile' ? mobileImpl('waitingText') : desktopImpl('waitingText'), f.scope);
  const text = f.scope.waitingText({ phase: 'night' });
  assert.equal(text, f.scope.I18N.t('game.waitNight'));
  assert.doesNotMatch(text, /Witch|4\/4|AI acting/);
});

for (const kind of ['mobile', 'desktop']) test(`${kind} the actual final night cue does not imply the human action is already done`, () => {
  const f = mobileNotes({ locale: 'en-US' }), flow = f.scope.el('div');
  f.state.roleRevealed = true; f.state.view.pending = { task: 'night_guard', pendingId: 'still-awaiting-human' };
  f.scope.document.getElementById = id => id === 'm-flow' ? flow : null;
  f.scope.$ = id => id === '#stream' ? flow : null;
  f.scope.autoScroll = f.scope.scrollFlow = () => {};
  const name = kind === 'mobile' ? 'showNightWaitM' : 'showNightWait';
  vm.runInContext(kind === 'mobile' ? mobileImpl(name) : desktopImpl(name), f.scope);
  f.scope[name]();
  assert.equal(flow.children.length, 1); assert.equal(flow.children[0].textContent, f.scope.I18N.t('game.waitNight'));
  assert.doesNotMatch(flow.children[0].textContent, /other players/);
  assert.equal(f.state.view.pending.pendingId, 'still-awaiting-human');
});
