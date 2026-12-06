'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm');
const { mobileNotes, impl } = require('../../helpers/helpers-mobile-notes');
const Cast = require('../../../web/ai-cast'), UI = require('../../../web/m/setup-roster-ui'), W = require('../../../web/shared/setup-wizard');
const { ALL } = require('../../../src/ai/agent/persona/names'), { PERSONALITIES } = require('../../../src/ai/agent/persona/personalities');
function fixture({ locale = 'zh-CN', saved = [] } = {}) {
  const f = mobileNotes({ locale }), s = f.scope, nodes = new Map(), meta = { names: ALL, personas: PERSONALITIES, boards: {} };
  Object.assign(s.state, { meta, profileId: 'A', boardCounts: { wolf: 1, villager: 3 }, boardId: 'custom', rules: {}, profiles: [{ id: 'A', nickname: 'Alice' }, { id: 'B', nickname: 'Bob' }] });
  s.$ = selector => { if (!nodes.has(selector)) { const n = s.el('div'); n.value = selector === '#m-my-seat' ? 'random' : ''; n.dataset = {}; nodes.set(selector, n); } return nodes.get(selector); };
  s.AICast = Cast; s.WWSetupWizard = W; s.mobileSetupSourceName = () => 'Alice';
  const w = W.createWizard({ profileId: 'A', locale, storage: s.localStorage }); w.set({ aiRoster: saved }).goTo(3);
  s.mobileWizardOf = () => w;
  vm.runInContext('let mobileSetupWizard = mobileWizardOf();\n' + ['mobileAiSeats', 'mobileAiRoster', 'mobileAiLocked', 'mobileAiSummary', 'renderMobileAiSummary', 'saveMobileSetupDraft'].map(impl).join('\n'), s);
  let sheet, dirty, confirms = 0, consent = false; const messages = [];
  const guard = require('../../../web/shared/request-guard').createRequestGuard({ profileId: 'A' });
  const env = { I18N: s.I18N, document: s.document, el: s.el, ln: s.ln, lb: s.lb, Cast,
    wizard: () => w, roster: s.mobileAiRoster, seats: s.mobileAiSeats, locked: s.mobileAiLocked, meta: () => meta,
    guard: () => guard, profileId: () => s.state.profileId, persist: s.saveMobileSetupDraft, replace: roster => { s.state.setupAiRoster = roster; },
    confirm() { confirms++; return consent; }, flash: message => messages.push(message), dismiss() { sheet?.options.onTeardown?.(); sheet = null; },
    openSheet(title, body, foot, options) { sheet?.options.onTeardown?.(); sheet = { title, body, foot, options }; },
    registerDirty(fn, previous) { if (fn || dirty === previous) dirty = fn; } };
  const ui = UI.create(env); s.saveMobileSetupDraft();
  const all = () => sheet ? [sheet.body, sheet.foot, ...sheet.body.querySelectorAll('button,input,textarea,select,label'), ...sheet.foot.querySelectorAll('button')] : [];
  const node = id => all().find(n => n.id === id);
  return { ...f, s, w, env, ui, guard, node, all, messages, sheet: () => sheet, dirty: () => dirty?.(), confirms: () => confirms,
    consent(value) { consent = value; }, open(seat = 1) { ui.open(); all().find(n => Number(n.dataset.editSeat) === seat).click(); },
    input(id, value) { const n = node(id); assert.ok(n, id); n.value = value; n.handlers.input?.(); return n; },
    select(id, value) { const n = node(id); n.value = value; n.handlers.change(); },
    close() { if (!sheet.options.vetoClose?.()) env.dismiss(); } };
}

test('actual mobile roster saves a single guest transaction and restores the per-profile JSON draft with source/copies', () => {
  const f = fixture(); f.open(); f.input('m-roster-name', '私人来客'); f.select('m-roster-persona', '__custom__'); f.input('m-roster-style', '先核对证据。');
  assert.equal(f.s.mobileAiRoster().player(1, 'zh-CN').name === '私人来客', false, 'unsaved editor is isolated');
  f.select('m-roster-language', 'en-US'); assert.equal(f.node('m-roster-name').value, ''); assert.equal(f.node('m-roster-style').value, '');
  f.input('m-roster-name', 'Moon Guest'); f.input('m-roster-style', 'Verify evidence first.'); f.node('m-roster-save').click();
  const restored = W.createWizard({ profileId: 'A', storage: f.s.localStorage });
  const row = restored.data.aiRoster.find(r => r.seat === 1);
  assert.deepEqual(JSON.parse(JSON.stringify(row)), { seat: 1, name: '私人来客', nameEn: 'Moon Guest', personality: '先核对证据。', personalityEn: 'Verify evidence first.' });
  assert.equal(f.dirty(), undefined); assert.equal(f.sheet().options.titleKey, 'roster.title');
});

test('mobile list excludes a fixed human seat without losing its configured AI; changing back and randomized names preserve personalities', () => {
  const f = fixture({ saved: [{ seat: 1, name: 'Custom Guest', personality: 'listener' }] });
  f.s.$('#m-my-seat').value = '1'; f.s.saveMobileSetupDraft(); f.ui.open();
  assert.equal(f.all().some(n => n.dataset.editSeat === 1), false); assert.equal(f.w.data.aiRoster[0].name, 'Custom Guest');
  f.s.$('#m-my-seat').value = 'random'; f.s.saveMobileSetupDraft(); f.ui.open();
  const before = JSON.stringify(f.w.data.aiRoster); f.node('m-roster-random').click(); assert.equal(JSON.stringify(f.w.data.aiRoster), before); assert.equal(f.confirms(), 1);
  f.consent(true); f.node('m-roster-random').click(); assert.notEqual(f.w.data.aiRoster[0].name, 'Custom Guest'); assert.equal(f.w.data.aiRoster[0].personality, 'listener');
  assert.equal(new Set(f.w.data.aiRoster.map(p => p.name)).size, 4);
});

test('unsaved guest stays on canceled back; accepted back returns only to the roster without writing or registering stale dirty state', () => {
  const f = fixture(); f.open(); const original = JSON.stringify(f.w.data.aiRoster);
  f.input('m-roster-name', 'Discard me'); assert.equal(f.dirty(), true); f.close(); assert.ok(f.node('m-roster-save'));
  f.consent(true); f.close(); assert.equal(f.sheet().options.titleKey, 'roster.title'); assert.equal(JSON.stringify(f.w.data.aiRoster), original); assert.equal(f.dirty(), undefined);
  f.close(); assert.equal(f.sheet(), null);
});

test('mobile persona choices submit stable IDs, source edits invalidate English copies, and clear explicitly removes both versions', () => {
  const f = fixture({ locale: 'en-US', saved: [{ seat: 1, name: '旧名字', nameEn: 'Old Name', personality: '中文性格', personalityEn: 'Old persona' }] }); f.open();
  f.all().find(n => n.dataset.clearField === 'name').click(); f.select('m-roster-persona', PERSONALITIES[0].id); f.node('m-roster-save').click();
  assert.equal(f.w.data.aiRoster[0].nameEn, ''); assert.notEqual(f.w.data.aiRoster[0].name, '旧名字'); assert.equal(f.w.data.aiRoster[0].personality, PERSONALITIES[0].id); assert.equal(f.w.data.aiRoster[0].personalityEn, '');
  f.env.dismiss(); f.open(); f.select('m-roster-language', 'zh-CN'); f.input('m-roster-name', '新原文'); f.select('m-roster-language', 'en-US');
  assert.equal(f.node('m-roster-name').value, '');
});

test('mobile editor cannot commit or randomize after lock, profile A→B→A invalidation, or replacing the active roster', () => {
  for (const invalidate of [f => { f.s.$('#m-start').disabled = true; }, f => { f.guard.setCurrent('B'); f.guard.setCurrent('A'); },
    f => { f.s.state.setupAiRoster = Cast.createSetupRoster(f.s.state.meta); }]) {
    const f = fixture(); f.open(); f.input('m-roster-name', 'Stale edit'); const before = JSON.stringify(f.w.data.aiRoster);
    invalidate(f); f.node('m-roster-save').click(); assert.equal(JSON.stringify(f.w.data.aiRoster), before); assert.equal(f.messages.length, 0);
  }
});

test('every English mobile roster and editor label/value is localized; a missing custom copy never exposes or erases its source', () => {
  const f = fixture({ locale: 'en-US', saved: [{ seat: 1, name: '私人名字', personality: '私人风格' }] }); f.open();
  for (const n of f.all()) assert.doesNotMatch(JSON.stringify([n.textContent, n.value, n.attrs]), /\p{Script=Han}/u);
  assert.equal(f.s.mobileAiRoster().player(1, 'zh-CN').name, '私人名字');
  assert.equal(f.s.mobileAiRoster().player(1, 'zh-CN').personality, '私人风格');
});
