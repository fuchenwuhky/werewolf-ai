'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { mobileNotes } = require('../../../helpers/helpers-mobile-notes');
const { createRequestGuard } = require('../../../../web/shared/request-guard');
const Wizard = require('../../../../web/shared/setup-wizard');
const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'app.js'), 'utf8');
const impl = (name, text = source) => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\r?\\n`).exec(text)[0];

test('mode cost feedback stays in the persistent card/status instead of a toast covering settings actions', () => {
  assert.equal(source.includes("flash((state.mock ? '🧪 ' : '💳 ')"), false);
  const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'web', 'm', 'index.html'), 'utf8');
  assert.ok(html.includes('data-i18n="wizard.realHint"'));
  assert.ok(html.includes('id="m-mode-status"'));
});

function fixture(from = 'm-rules') {
  const f = mobileNotes({ locale: 'en-US' }); const nodes = {}, guard = createRequestGuard({ profileId: 'A' });
  const screens = ['m-boards', 'm-setup', 'm-player', 'm-game', 'm-rules', 'm-games', 'm-codex', 'm-settings'];
  for (const id of [...screens, 'm-settings-title', 'm-settings-menu', 'm-settings-detail', 'm-err', 'm-repair-settings']) {
    nodes[id] = f.scope.el('div', screens.includes(id) && id !== from ? 'hidden' : '');
  }
  const wizard = { step: 3, privateDraft: 'Retained', profileId: 'A' }, stack = [];
  f.state.profileId = 'A'; f.state.game = { gameId: 'game-A' }; f.scope.$ = selector => nodes[selector.slice(1)];
  f.scope.getRequestGuard = () => guard;
  f.scope.document.querySelector = () => null;
  f.scope.showScreen = id => { for (const name of screens) nodes[name].classList[name === id ? 'remove' : 'add']('hidden'); f.result.screen = id; };
  f.scope.trackOverlay = (kind, closeDom, opts) => stack.push({ kind, closeDom, veto: opts.veto });
  f.scope.syncLayerScrollLock = () => {};
  f.scope.overlayAlive = () => true;
  f.scope.dropTopOverlay = () => stack.pop();
  f.scope.openModelSettings = () => { f.result.opened = true; };
  f.scope.refreshMobileModelStatus = async () => { f.result.refreshes = (f.result.refreshes || 0) + 1; };
  vm.runInContext('let settingsRequestId = 0, mobileModelSession = null, mobileSettingsVeto = null, mobileSettingsCategory = null, mobileSettingsReturn = null;', f.scope);
  f.scope.mobileSetupWizard = wizard; f.scope.backStack = stack;
  for (const name of ['focusSettingsHeading', 'resetMobileSettings', 'mobileSettingsReturnCurrent', 'dismissTop', 'closeMobileSettings', 'openMobileSettings']) vm.runInContext(impl(name), f.scope);
  return { ...f, nodes, wizard, guard, stack };
}

test('mobile direct repair returns to the same third step and draft; the single veto cannot prompt twice or jump home', () => {
  const f = fixture(); f.scope.openMobileSettings({ category: 'model' });
  assert.equal(f.result.screen, 'm-settings'); assert.equal(f.stack.length, 1);
  let checks = 0, reject = true;
  f.scope.veto = () => { checks++; return reject; };
  vm.runInContext('mobileSettingsVeto = veto', f.scope);
  f.scope.closeMobileSettings(); assert.equal(checks, 1); assert.equal(f.result.screen, 'm-settings'); assert.equal(f.stack.length, 1);
  reject = false; f.scope.closeMobileSettings();
  assert.equal(checks, 2); assert.equal(f.result.screen, 'm-rules'); assert.equal(f.wizard.step, 3); assert.equal(f.wizard.privateDraft, 'Retained');
  assert.equal(f.stack.length, 0); assert.equal(f.result.flashes.length, 0);
});

test('mobile return rejects a changed profile epoch, replaced wizard or different game instead of reopening stale state', () => {
  for (const change of ['epoch', 'wizard', 'game']) {
    const f = fixture(change === 'game' ? 'm-game' : 'm-rules'); f.scope.openMobileSettings({ category: 'model' });
    if (change === 'epoch') { f.guard.setCurrent('B'); f.guard.setCurrent('A'); }
    if (change === 'wizard') f.scope.mobileSetupWizard = {};
    if (change === 'game') f.state.game.gameId = 'game-B';
    f.scope.closeMobileSettings(); assert.equal(f.result.screen, 'm-boards', change);
    assert.equal(f.result.flashes.length, 1); assert.equal(/\p{Script=Han}/u.test(f.result.flashes[0]), false);
  }
});

test('desktop repair records exact step and owner, save failure cannot return, and success never creates a game', async () => {
  const f = mobileNotes({ locale: 'en-US' }), guard = createRequestGuard({ profileId: 'A' });
  const wizard = { step: 4, profileId: 'A' }, section = { dataset: { step: '3' } }, buttons = { '#settings-return': {}, '#btn-save-return': {} };
  f.state.profileId = 'A'; f.scope.$ = s => s === '#setup-section' ? section : buttons[s];
  f.scope.wizardOf = () => wizard; f.scope.getRequestGuard = () => guard;
  f.scope.syncWizardFromSetup = () => { f.result.synced = true; };
  f.scope.alert = message => f.result.flashes.push(message);
  f.scope.desktopConfigBeforeLeave = () => true;
  f.scope.openSettingsPage = (_target, context) => { f.scope.returnContext = context; vm.runInContext('desktopSettingsReturn = returnContext', f.scope); return true; };
  f.scope.openSetupWizard = step => { f.result.step = step; };
  f.scope.setLobbyView = view => { f.result.view = view; };
  f.scope.saveConfig = async () => false;
  vm.runInContext('let desktopSettingsReturn = null;', f.scope);
  for (const name of ['openDesktopModelRepair', 'returnDesktopSettings', 'saveDesktopAndReturn']) vm.runInContext(impl(name, desktop), f.scope);
  assert.equal(f.scope.openDesktopModelRepair(), true); assert.equal(f.result.synced, true);
  assert.equal(await f.scope.saveDesktopAndReturn(), false); assert.equal(f.result.step, undefined);
  f.scope.saveConfig = async () => true;
  assert.equal(await f.scope.saveDesktopAndReturn(), true); assert.equal(f.result.step, 3); assert.equal(wizard.step, 4);
  f.scope.openDesktopModelRepair(); guard.setCurrent('B'); guard.setCurrent('A');
  assert.equal(f.scope.returnDesktopSettings(), false); assert.equal(f.result.view, 'lobby');
});

test('bilingual confirmation distinguishes saved, verified, failed and invalid; practice never requires a model', () => {
  for (const locale of ['en-US', 'zh-CN']) for (const status of ['unverified', 'verified', 'failed']) {
    const snapshot = { mode: 'real' }, deps = { locale, hasApiKey: true, bindingValid: true, model: 'model', connectionStatus: { status } };
    const model = Wizard.summarize(snapshot, deps).find(r => r.key === 'model');
    assert.equal(model.status, status === 'unverified' ? 'saved' : status);
    if (locale === 'en-US') assert.equal(/\p{Script=Han}/u.test(model.text), false);
    assert.equal(Wizard.summarize(snapshot, { ...deps, bindingValid: false }).find(r => r.key === 'model').status, 'invalid');
    assert.equal(Wizard.summarize({ mode: 'mock' }, deps).find(r => r.key === 'model').status, 'not_required');
  }
});
