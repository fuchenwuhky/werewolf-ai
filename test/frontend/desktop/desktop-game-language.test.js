'use strict';
// Actual desktop functions + actual shared dictionaries. The tiny DOM tests behavior, not layout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const GameLocale = require('../../../web/shared/game-locale');
const Content = require('../../../web/shared/content-locale');
const Sync = require('../../../web/shared/view-sync');
const desktop = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'app.js'), 'utf8');
const mobile = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'm', 'm.js'), 'utf8');
const impl = (name, source = desktop) => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[^\\n]*}\\r?\\n`).exec(source)?.[0]
  || new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error('Missing actual desktop ' + name); })();
const noHan = text => assert.doesNotMatch(text, /\p{Script=Han}/u);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function fixture(names = []) {
  const f = mobileNotes({ locale: 'en-US' }), s = f.scope, ids = new Map();
  const base = s.el;
  const match = (n, selector) => {
    const tag = /^[\w-]+/.exec(selector)?.[0];
    if (tag && tag !== n.tag) return false;
    for (const cls of selector.matchAll(/\.([\w-]+)/g)) if (!n.classList.contains(cls[1])) return false;
    for (const attr of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const value = attr[1].startsWith('data-') ? n.dataset[attr[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] : n.getAttribute(attr[1]);
      if (value == null || attr[2] !== undefined && String(value) !== attr[2]) return false;
    }
    return true;
  };
  s.el = s.elText = (tag, cls, html = '') => {
    const n = base(tag, cls, html); n.value = ''; n.scrollTop = 0; n.scrollHeight = 100; n.clientHeight = 100;
    n.style.setProperty = (key, value) => { n.style[key] = value; };
    n.querySelectorAll = selector => {
      if (selector.includes(' ')) selector = selector.split(' ').at(-1);
      const selectors = selector.split(',');
      const all = n.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
      return all.filter(child => selectors.some(sel => sel === '*' || match(child, sel)));
    };
    n.querySelector = selector => n.querySelectorAll(selector)[0] || null;
    n.appendChild = child => { n.children.push(child); child.parentElement = n; return child; };
    n.append = (...children) => { for (const child of children) n.appendChild(child); };
    n.insertBefore = (child, before) => { n.children.splice(Math.max(0, n.children.indexOf(before)), 0, child); child.parentElement = n; };
    n.remove = () => { if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(child => child !== n); };
    n.dispatchEvent = event => n.handlers[event.type]?.({ ...event, target: n });
    n.replaceChildren = (...children) => { n.children = []; n.append(...children); };
    n.getBoundingClientRect = () => ({ top: 0, bottom: 50, width: 50, height: 50 });
    n.insertAdjacentHTML = (_position, html) => { n.html += html; };
    Object.defineProperty(n, 'innerHTML', { get: () => n.html, set(html) {
      n.html = String(html || ''); n.children = [];
      for (const input of n.html.matchAll(/<input[^>]+data-action="([^"]+)"[^>]*>/g)) {
        const child = s.el('input'); child.dataset.action = input[1]; n.appendChild(child);
      }
      for (const svg of n.html.matchAll(/<svg[^>]+class="([^"]+)"[^>]+aria-label="([^"]+)"[^>]*>/g)) {
        const child = s.el('svg', svg[1]); child.setAttribute('aria-label', svg[2]); n.appendChild(child);
      }
    } });
    Object.defineProperty(n, 'firstChild', { get: () => n.children[0] });
    Object.defineProperty(n, 'childElementCount', { get: () => n.children.length });
    n.innerHTML = html;
    return n;
  };
  s.ln = (tag, cls, key, vars) => s.I18N.bind(s.el(tag, cls), key, vars);
  s.lb = (cls, key, _icon, vars) => s.ln('button', cls, key, vars);
  s.$ = selector => {
    const [id, ...tail] = selector.replace(/^#/, '').split(' ');
    if (!ids.has(id)) ids.set(id, s.el('div'));
    return tail.length ? ids.get(id).querySelector(tail.join(' ')) : ids.get(id);
  };
  s.document.querySelector = s.$;
  s.document.querySelectorAll = selector => selector.startsWith('#action-controls ') ? s.$('#action-controls').querySelectorAll(selector.slice(17))
    : f.nodes.filter(n => n.getAttribute(selector.slice(1, -1)) != null);
  s.document.createDocumentFragment = () => s.el('fragment');
  s.document.body = s.el('body');
  s.Event = class { constructor(type) { this.type = type; } };
  s.WWContentLocale = Content; s.WWViewSync = Sync;
  s.crypto = require('node:crypto'); s.WWReviewReader = require('../../../web/shared/review-reader');
  s.state.seatNames = { 1: '月下', 2: 'Raven' }; s.state.roleRevealed = true;
  s.state.view = { gameId: 'notes-A', day: 1, phase: 'speech', me: { seat: 1, role: 'seer', alive: true },
    rules: {}, players: [{ seat: 1, name: '月下', englishName: 'Moon', alive: true }, { seat: 2, name: 'Raven', alive: true }],
    pending: { task: 'speech', pendingId: 'pending-A' }, events: [] };
  const calls = []; s.api = async (method, url, body) => { calls.push({ method, url, body }); return {}; };
  s.getGameViewSync = () => sync;
  const sync = Sync.create({ getContext: () => ({ gameId: s.state.game?.gameId, token: s.state.game?.playerToken }), getReadContext: () => ({ god: s.state.godMode }) });
  Object.assign(s, { paintActionSync() {}, updateSeats() {}, mountExplodeBtn() {}, mountDuelBtn() {}, backHome() {},
    queuedInterruptText: () => null, waitingText: () => '', canExplodeNow: () => false, canDuelNow: () => false,
    WWPhaseLabel: { isNightEvent: () => false }, roleInfo: id => Content.role(id, s.state.meta.roles[id], s.I18N.getLocale()),
    gamePlayerName: p => GameLocale.playerName(p, s.I18N.getLocale()), setHint: text => { s.$('#pending-hint').textContent = text; },
    afterActionFailure: e => { s.$('#pending-hint').textContent = s.I18N.errorMessage(e, e.status); },
    streamNearBottom: () => true, scrollBottomInstant() {}, renderLive() {}, hideNewMsgPill() {}, toggleNotesDrawer() {},
    escapeHtml: text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;'), poll: async () => {}, appendSys() {}, renderGodStats() {},
  });
  vm.runInContext('let actionState = { target: null, candidates: [] };\n' + [
    'freezePending', 'actionPanelCurrent', 'submitHumanAction', 'submitSimple', 'confirmBtn', 'speechArea', 'chipSeat', 'targetPicker', 'pickedTarget', 'selectTarget', 'buildActionUI', 'updateActionbar', 'relocalizeActionbar', ...names,
  ].map(name => impl(name)).join('\n'), s);
  return { ...f, ids, calls, sync, controls: s.$('#action-controls'), hint: s.$('#pending-hint'),
    selection: () => vm.runInContext('actionState', s),
    build(task, extra = {}) { s.state.view.pending = { task, pendingId: 'pending-' + task, candidates: [2], allowNone: true, ...extra }; s.$('#action-controls').dataset.task = ''; s.updateActionbar(s.state.view); },
    text(node) { return [node.html, ...node.children.map(child => this.text(child))].join(' '); },
  };
}

test('desktop action inventory: all 21 task types render English labels and accessibility names without altering pending data', () => {
  for (const task of Object.keys(GameLocale.TASK_EN)) {
    const f = fixture(); f.build(task, { extra: { canAntidote: true, canPoison: true, killTarget: 2 } });
    const before = JSON.stringify(f.state.view.pending); noHan(f.text(f.controls)); noHan(f.hint.textContent);
    assert.ok(f.controls.children.length, task);
    for (const node of f.controls.querySelectorAll('*')) for (const key of ['placeholder', 'aria-label', 'title']) noHan(node.attrs[key] || '');
    assert.equal(JSON.stringify(f.state.view.pending), before);
  }
});

test('desktop action bar is neutral before reveal and becomes actionable only after reveal', () => {
  const f = fixture(); f.state.roleRevealed = false; f.build('seer_check');
  assert.equal(f.controls.children.length, 0); assert.equal(f.controls.dataset.task, 'unrevealed');
  assert.equal(f.hint.textContent, f.scope.I18N.t('game.revealAria'));
  f.state.roleRevealed = true; f.scope.updateActionbar(f.state.view); assert.ok(f.controls.querySelector('button'));
});

test('desktop finished state overrides stale pause, pending and wolf discussion; no controls or selections survive', () => {
  const f = fixture(); f.build('vote'); f.selection().target = 2;
  Object.assign(f.state.view, { finished: true, paused: { kind: 'quota' }, wolfTalk: { active: true, round: 1, rounds: 2 } });
  f.scope.updateActionbar(f.state.view);
  assert.equal(f.controls.hidden, false); assert.equal(f.controls.querySelector('textarea'), null);
  assert.equal(f.controls.querySelectorAll('button').length, 1); assert.equal(f.hint.textContent, f.scope.I18N.t('game.finished'));
  assert.equal(f.selection().target, null); assert.equal(f.selection().needTarget, false); assert.equal(f.selection().candidates.length, 0);
  const button = f.controls.querySelector('button'); f.scope.updateActionbar(f.state.view); assert.equal(f.controls.querySelector('button'), button);
  f.setLocale('zh-CN'); f.scope.updateActionbar(f.state.view); assert.equal(f.hint.textContent, f.scope.I18N.t('game.finished'));
});

function mobileTerminalFixture() {
  const f = fixture(), s = f.scope, timers = []; let summaries = 0;
  s.keyEl = (text, _cls, fn) => { const b = s.el('button', '', text); b.addEventListener('click', fn); return b; };
  s.icoLabel = (_id, text) => text; s.openSummarySheet = () => { summaries++; };
  s.setTimeout = fn => { timers.push(fn); };
  vm.runInContext(impl('returnToLobbyM', mobile) + '\n' + impl('updateActionbar', mobile), s);
  return { ...f, timers, summaries: () => summaries, keys: s.$('#m-keys'), dialog: s.$('#m-dialog'), hint: s.$('#m-pending-hint') };
}

test('mobile terminal state clears stale human and wolf actions even with an old pause; summary is shown once', () => {
  const f = mobileTerminalFixture(); f.keys.appendChild(f.scope.el('button')); f.dialog.appendChild(f.scope.el('textarea'));
  f.selection().target = 2;
  Object.assign(f.state.view, { finished: true, paused: { kind: 'quota' }, wolfTalk: { active: true, round: 1, rounds: 2 } });
  f.scope.updateActionbar(f.state.view);
  assert.equal(f.keys.hidden, false); assert.equal(f.dialog.hidden, false);
  assert.equal(f.keys.querySelectorAll('button').length, 2); assert.equal(f.dialog.querySelector('textarea'), null);
  assert.equal(f.keys.querySelectorAll('button')[1].handlers.click, f.scope.returnToLobbyM, 'terminal action shares the same protected lobby exit');
  assert.equal(f.keys.dataset.terminal, 'true'); assert.equal(f.dialog.children.length, 0, 'no redundant input-looking idle panel');
  assert.equal(f.hint.textContent, f.scope.I18N.t('game.finished')); assert.equal(f.selection().target, null);
  f.scope.updateActionbar(f.state.view); assert.equal(f.timers.length, 1);
  f.timers[0](); assert.equal(f.summaries(), 1); noHan(f.text(f.keys)); noHan(f.text(f.dialog));
});

test('mobile scheduled summary cannot open for a different game or an ABA re-entry of the same game', () => {
  for (const change of ['different-game', 'ABA']) {
    const f = mobileTerminalFixture(); Object.assign(f.state.view, { finished: true, pending: null });
    f.scope.updateActionbar(f.state.view); assert.equal(f.timers.length, 1);
    if (change === 'different-game') f.state.game = { gameId: 'next-match', playerToken: 'next-token' };
    else f.sync.invalidate();
    f.timers[0](); assert.equal(f.summaries(), 0, change);
  }
});

test('mobile unfinished pause hides action controls but retains the exact draft nodes and does not schedule summary', () => {
  const f = mobileTerminalFixture(), ta = f.scope.el('textarea'); ta.value = 'Keep my speech'; f.dialog.appendChild(ta);
  f.state.view.paused = { kind: 'quota' }; f.scope.updateActionbar(f.state.view);
  assert.equal(f.keys.hidden, true); assert.equal(f.dialog.hidden, true); assert.equal(f.dialog.querySelector('textarea'), ta);
  assert.equal(f.keys.dataset.terminal, '');
  assert.equal(ta.value, 'Keep my speech'); assert.equal(f.timers.length, 0);
});

test('both frontends reject detached terminal action handlers without making an HTTP request', async () => {
  for (const source of [desktop, mobile]) {
    const f = fixture();
    vm.runInContext(['submitHumanAction', 'submitAuxiliaryAction'].map(name => impl(name, source)).join('\n'), f.scope);
    const pend = f.scope.freezePending(f.state.view, f.state.view.pending); f.state.view.finished = true;
    await assert.rejects(f.scope.submitHumanAction(pend, { text: 'Late' }), { errorCode: 'SESSION_FINISHED' });
    await assert.rejects(f.scope.submitAuxiliaryAction(pend, 'wolftalk', { kind: 'extra' }), { errorCode: 'SESSION_FINISHED' });
    assert.equal(f.calls.length, 0); assert.equal(f.scope.actionPanelCurrent(pend), false);
  }
});

test('both frontends ignore a late discussion acknowledgement or failure after the terminal view arrives', async () => {
  for (const source of [desktop, mobile]) for (const outcome of ['resolve', 'reject']) {
    const f = fixture(), s = f.scope; let settle;
    vm.runInContext(['wolfTalkAction', 'submitAuxiliaryAction', 'afterActionFailure'].map(name => impl(name, source)).join('\n'), s);
    s.hint = text => { f.hint.textContent = text; };
    s.api = () => new Promise((resolve, reject) => { settle = outcome === 'resolve' ? resolve : () => reject(Object.assign(Error('lost reply'), { status: 503 })); });
    const pend = s.freezePending(f.state.view, null), ta = s.el('textarea'); ta.value = 'Keep this';
    const submitted = s.wolfTalkAction('say', ta.value, ta, pend);
    f.state.view.finished = true; f.hint.textContent = s.I18N.t('game.finished'); settle({ ok: true }); await submitted;
    assert.equal(f.hint.textContent, s.I18N.t('game.finished')); assert.equal(ta.value, 'Keep this');
  }
});

test('desktop small identity card cannot disclose role ID or mount front art before reveal', () => {
  const f = fixture(['renderMyRoleCard']), mounts = [], s = f.scope; let reveals = 0;
  f.state.roleRevealed = false; s.roleArtHtml = () => '<neutral-host>'; s.ico = () => '';
  s.CardFrame = { SIZES: { desktop: 132 }, mount: (_host, options) => mounts.push(options) };
  s.mountRoleArt = (_box, roleId) => mounts.push({ roleId, revealed: true }); s.maybeShowRole = () => { reveals++; };
  s.renderMyRoleCard(f.state.view); const box = s.$('#my-role-card');
  assert.equal(mounts[0].revealed, false); assert.equal(mounts[0].roleId, undefined); assert.doesNotMatch(box.html + box.dataset.sig, /Seer|seer|预言家/);
  s.$('#mrc-inspect').click(); assert.equal(reveals, 1);
  f.state.roleRevealed = true; s.renderMyRoleCard(f.state.view); assert.equal(mounts[1].roleId, 'seer'); assert.match(box.html, /Seer/);
});

test('dynamic icon buttons have one translated accessible name, not icon-name plus label', () => {
  for (const source of [desktop, mobile]) {
    const f = fixture(); vm.runInContext(impl('lb', source), f.scope);
    const button = f.scope.lb('gear-item', 'common.languageSwitch', 'lang');
    assert.equal(button.attrs['aria-label'], f.scope.I18N.t('common.languageSwitch'));
    f.setLocale('zh-CN'); assert.equal(button.attrs['aria-label'], f.scope.I18N.t('common.languageSwitch'));
  }
});

test('incrementally reused ring/list note icons relocalize their own accessible names without replacing seat nodes', () => {
  const f = fixture(['buildSeatStructure']), s = f.scope;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'icons.js'), 'utf8'), s);
  const defs = s.el('svg'); defs.id = 'ww-icon-defs'; s.document.body.appendChild(defs);
  s.ico = id => s.WWIcons.iconMarkup(id); s.ringSvg = () => s.el('svg'); s.openTagModal = () => {};
  s.state.seatNodes = new Map(); s.state.seatListNodes = new Map();
  f.setLocale('zh-CN'); s.buildSeatStructure(s.state.view, '2|1|0');
  const seats = [...s.state.seatNodes.values(), ...s.state.seatListNodes.values()];
  const icons = seats.map(seat => seat.querySelector('svg.ww-icon'));
  assert.equal(icons.length, 4); icons.forEach(icon => assert.match(icon.getAttribute('aria-label'), /笔记/));
  f.setLocale('en-US'); icons.forEach(icon => assert.equal(icon.getAttribute('aria-label'), s.I18N.t('icons.tag')));
  assert.deepEqual([...s.state.seatNodes.values(), ...s.state.seatListNodes.values()], seats);
  f.setLocale('zh-CN'); icons.forEach(icon => assert.match(icon.getAttribute('aria-label'), /笔记/));
});

test('locale change preserves speech draft, focus, selection range, pending identity and source language', () => {
  const f = fixture(); f.state.view.contentLocale = 'en-US'; f.build('speech');
  const old = f.controls.querySelector('textarea'); old.value = 'Check event 12'; old.setSelectionRange(2, 6); old.focus();
  const before = JSON.stringify(f.state.view.pending); f.setLocale('zh-CN'); f.scope.relocalizeActionbar();
  const next = f.controls.querySelector('textarea'); assert.notEqual(next, old); assert.equal(next.value, old.value);
  assert.equal(f.scope.document.activeElement, next); assert.equal(next.selectionStart, 2); assert.equal(next.selectionEnd, 6);
  assert.equal(JSON.stringify(f.state.view.pending), before); assert.equal(f.state.view.contentLocale, 'en-US');
});

test('explicit abstention survives locale repaint; unselected target remains null and cannot submit', async () => {
  const f = fixture(); f.build('vote');
  await f.controls.querySelector('.btn.primary').click(); assert.equal(f.calls.length, 0); assert.equal(f.selection().target, null);
  await f.controls.querySelector('.chip[data-seat="0"]').click(); f.setLocale('zh-CN'); f.scope.relocalizeActionbar();
  assert.equal(f.selection().target, 0); assert.equal(f.controls.querySelector('.chip[data-seat="0"]').classList.contains('sel'), true);
  await f.controls.querySelector('.btn.primary').click(); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].body.payload.target, 0);
});

test('locale repaint keeps the speech selection even when focus is on the language menu', () => {
  const f = fixture(); f.build('speech'); const old = f.controls.querySelector('textarea');
  old.value = 'Check this claim'; old.setSelectionRange(2, 5); f.scope.document.activeElement = f.scope.el('button');
  f.setLocale('zh-CN'); f.scope.relocalizeActionbar(); const next = f.controls.querySelector('textarea');
  assert.equal(next.selectionStart, 2); assert.equal(next.selectionEnd, 5);
  assert.notEqual(f.scope.document.activeElement, next, 'Do not steal focus back from the menu');
});

test('selected seat survives locale repaint and submits the unchanged target and pending ID', async () => {
  const f = fixture(); f.build('seer_check'); await f.controls.querySelector('.chip').click();
  f.setLocale('zh-CN'); f.scope.relocalizeActionbar(); assert.equal(f.selection().target, 2);
  await f.controls.querySelector('.btn.primary').click(); assert.equal(f.calls[0].body.pendingId, 'pending-seer_check'); assert.equal(f.calls[0].body.payload.target, 2);
});

test('White Wolf King self-reveal and election withdrawal checkboxes keep their state across locale repaint', async () => {
  const f = fixture(); f.state.view.me.role = 'whitewolfking'; f.build('sheriff_speech', { canExplode: true, canWithdraw: true });
  const explode = f.controls.querySelector('[data-action="explode"]'); explode.checked = true; explode.dispatchEvent(new f.scope.Event('change'));
  const withdraw = f.controls.querySelector('[data-action="withdraw"]'); withdraw.checked = true; withdraw.dispatchEvent(new f.scope.Event('change'));
  await f.controls.querySelector('.chip').click(); f.setLocale('zh-CN'); f.scope.relocalizeActionbar();
  assert.equal(f.controls.querySelector('[data-action="explode"]').checked, true); assert.equal(f.controls.querySelector('[data-action="withdraw"]').checked, true);
  assert.equal(f.selection().target, 2); assert.equal(f.selection().withdraw, true); assert.equal(f.selection().explode, true);
});

test('language change during an in-flight POST retains the disabled original button and never resubmits', async () => {
  const f = fixture(), d = deferred(); f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body }); return d.promise; };
  f.build('witch', { extra: { canAntidote: true, killTarget: 2 } }); const button = f.controls.querySelector('button');
  const pending = button.click(); assert.equal(button.disabled, true); f.setLocale('zh-CN'); f.scope.relocalizeActionbar();
  assert.equal(f.controls.querySelector('button'), button); assert.equal(f.state.gameLanguageRefreshPending, true);
  await button.click(); assert.equal(f.calls.length, 1); d.resolve({}); await pending;
  assert.equal(f.state.actionSubmitting, 0); assert.equal(f.state.gameLanguageRefreshPending, false);
});

test('ISS-C05-03：桌面女巫禁自救时不渲染可用自救按钮并标注原因，救他人/允许自救仍可点（F3 接线断言）', () => {
  const buttonKeys = f => f.controls.querySelectorAll('button').map(b => b.getAttribute('data-i18n'));
  const forbidden = fixture(); forbidden.state.view.me.seat = 1;
  forbidden.build('witch', { extra: { canAntidote: true, canPoison: false, killTarget: 1, selfSaveAllowed: false } });
  assert.equal(buttonKeys(forbidden).includes('game.antidoteAction'), false, '禁自救时不得渲染可用解药按钮');
  assert.match(forbidden.text(forbidden.controls), /Self-save is not allowed in this match/, '必须标注禁自救原因');
  const other = fixture(); other.state.view.me.seat = 1;
  other.build('witch', { extra: { canAntidote: true, canPoison: false, killTarget: 2, selfSaveAllowed: false } });
  assert.equal(buttonKeys(other).includes('game.antidoteAction'), true, '救别人不受禁自救影响');
  const allowed = fixture(); allowed.state.view.me.seat = 1;
  allowed.build('witch', { extra: { canAntidote: true, canPoison: false, killTarget: 1, selfSaveAllowed: true } });
  assert.equal(buttonKeys(allowed).includes('game.antidoteAction'), true, '规则允许自救时按钮可用');
});

test('ISS-C05-03：桌面/手机 afterActionFailure 在 400 时把服务端具体原因写进提示（F3 接线断言）', async () => {
  for (const source of [desktop, mobile]) {
    const f = fixture(), s = f.scope;
    vm.runInContext(impl('afterActionFailure', source), s);
    s.hint = text => { f.hint.textContent = text; };
    f.setLocale('zh-CN');
    const err = Object.assign(new Error('请求不合法，请检查输入'), { status: 400, response: { ok: false, error: '本局规则不允许女巫自救' } });
    const pend = s.freezePending(f.state.view, f.state.view.pending);
    await s.afterActionFailure(err, pend);
    assert.equal(f.hint.textContent, '✗ 本局规则不允许女巫自救');
  }
});

test('witch poison never silently substitutes an unselected target with no potion', async () => {
  const f = fixture(); f.build('witch', { extra: { canPoison: true } }); await f.controls.querySelector('.btn.primary').click();
  assert.equal(f.calls.length, 0); assert.match(f.hint.textContent, /Select.*poison/);
  await f.controls.querySelector('.chip[data-seat="2"]').click(); await f.controls.querySelector('.btn.primary').click();
  assert.equal(f.calls[0].body.payload.poison, 2); assert.equal(f.calls[0].body.payload.antidote, false);
});

test('finished action bar keeps its return button after repeated renders and language changes', () => {
  const f = fixture(); f.state.view.pending = null; f.state.view.finished = true;
  f.scope.updateActionbar(f.state.view); f.scope.updateActionbar(f.state.view); assert.equal(f.controls.querySelectorAll('button').length, 1);
  f.setLocale('zh-CN'); f.scope.relocalizeActionbar(); assert.equal(f.controls.querySelectorAll('button').length, 1);
});

test('private event suppression applies to both languages; event replays do not rerun phase side effects', () => {
  const f = fixture(['renderEventNode']); f.state.roleRevealed = false;
  const privateEvent = { type: 'deal', data: { role: 'wolf' }, visibleTo: [1] };
  for (const locale of ['en-US', 'zh-CN']) { f.setLocale(locale); assert.equal(f.scope.renderEventNode(privateEvent), null); }
  f.setLocale('en-US'); f.state.roleRevealed = true; assert.match(f.text(f.scope.renderEventNode(privateEvent)), /Werewolf/);
  f.state.voteTally = { 2: 3 }; f.state.lastNightStep = { step: 'seer' };
  f.scope.renderEventNode({ type: 'phase', data: { code: 'speech' } }, true);
  assert.deepEqual(f.state.voteTally, { 2: 3 }); assert.deepEqual(f.state.lastNightStep, { step: 'seer' });
});

test('late developer reads cannot repaint hidden information after God view is closed or another match is selected', async () => {
  for (const kind of ['pollAgent', 'pollLogs']) for (const change of ['close', 'switch']) {
    const f = fixture([kind]), d = deferred(); let painted = 0; f.state.godMode = true; f.state.godLogAfter = 0;
    f.scope.paintAgentDebug = f.scope.paintGodLogs = () => { painted++; };
    f.scope.api = async () => d.promise; const pending = f.scope[kind]();
    if (change === 'close') f.state.godMode = false; else f.state.game = { gameId: 'B', playerToken: 'B' };
    d.resolve({ tail: [], rows: [{ seq: 1, msg: 'private' }] }); await pending;
    assert.equal(painted, 0); assert.equal(f.state.godDebug, undefined); assert.equal(f.state.godLogAfter, 0);
  }
});

test('developer display distinguishes untranslated original sources and never rewrites them', () => {
  const f = fixture(['paintAgentDebug', 'paintGodLogs']); f.state.godMode = true;
  f.state.godDebug = { gameId: 'notes-A', seat: 2, turns: 3, contextLen: 4, tail: [{ role: 'system', content: '私有提示词' }] };
  f.state.godLogRows = [{ level: 'info', module: 'ai', msg: '思考中', data: { stack: '原始诊断' } }]; const before = JSON.stringify(f.state.godDebug);
  f.scope.paintAgentDebug(); f.scope.paintGodLogs(); noHan(f.scope.$('#god-agent').textContent); noHan(f.text(f.scope.$('#log-rows')));
  assert.match(f.scope.$('#god-agent').textContent, /original.*preserved/i); assert.equal(JSON.stringify(f.state.godDebug), before);
});

test('review outcome uses the actual dynamic team; source text and nicknames are safe in English', () => {
  const f = fixture(['renderCoach']); f.state.view.finished = true; f.state.view.winner = 'wolf'; f.state.view.me.role = 'admirer';
  f.state.view.score = { rows: [{ seat: 1, team: 'wolf', score: 3, detailEntries: [{ code: 'win', points: 3 }] }] };
  f.scope.renderCoach(f.state.view); const text = f.text(f.scope.$('#coach-panel')); noHan(text); assert.match(text, /Won/); assert.doesNotMatch(text, /Lost/);
  f.state.view.review = { status: 'done', mode: 'rules', text: '<script>旧复盘</script>' }; f.state.coachSig = null;
  f.scope.renderCoach(f.state.view); noHan(f.text(f.scope.$('#coach-panel'))); assert.equal(f.state.view.review.text, '<script>旧复盘</script>');
});

test('review generation is single-flight and delayed replies never affect another match', async () => {
  const f = fixture(['requestCoach']), d = deferred(); let renders = 0; f.state.view.finished = true;
  f.scope.renderCoach = () => { renders++; }; f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body }); return d.promise; };
  const pending = f.scope.requestCoach(false); await f.scope.requestCoach(true); assert.equal(f.calls.length, 1);
  const before = renders; f.state.game = { gameId: 'B', playerToken: 'B' }; d.resolve({}); await pending; assert.equal(renders, before);
  assert.equal(f.state.coachSubmitting, null); assert.equal(f.calls[0].body.token, 'token-A');
  assert.match(f.calls[0].body.requestId, /^[0-9a-f-]{36}$/);
});

test('desktop terminal coaching polls without SSE, ends on the durable result and confirms paid regeneration', async () => {
  const f = fixture(['renderCoach', 'requestCoach']); f.state.view.finished = true; let reads = 0, consent = false;
  f.scope.confirm = () => consent;
  f.scope.WWReviewReader = { ...require('../../../web/shared/review-reader'), create: options => require('../../../web/shared/review-reader').create({ ...options, pollMs: 1 }) };
  f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body });
    return method === 'POST' ? { status: 'running' } : { review: reads++ ? { status: 'done', mode: 'ai', text: 'Exact asynchronous result.', persistence: 'saved' } : { status: 'running' } };
  };
  await f.scope.requestCoach(false); assert.deepEqual(f.calls.map(c => c.method), ['POST', 'GET', 'GET']);
  assert.equal(f.state.view.review.text, 'Exact asynchronous result.'); assert.equal(f.state.coachSubmitting, null);
  assert.match(f.text(f.scope.$('#coach-panel')), /Exact asynchronous result/);
  await f.scope.requestCoach(true); assert.equal(f.calls.length, 3);
  consent = true; await f.scope.requestCoach(true); assert.equal(f.calls.filter(c => c.method === 'POST').length, 2);
  assert.notEqual(f.calls[0].body.requestId, f.calls[3].body.requestId);
});

test('desktop uncertain POST never re-generates; check-status is GET only and preserves the earlier visible result', async () => {
  const f = fixture(['renderCoach', 'requestCoach']); f.state.view.finished = true;
  f.state.view.review = { status: 'done', mode: 'ai', text: 'Earlier exact result.', persistence: 'saved' }; f.scope.confirm = () => true;
  f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body });
    if (method === 'POST') throw Error('reply lost');
    return { review: { status: 'done', mode: 'ai', text: 'New durable result.', persistence: 'saved' } };
  };
  await f.scope.requestCoach(true); assert.equal(f.state.coachCheckRequired, 'notes-A');
  const box = f.scope.$('#coach-panel'); assert.match(f.text(box), /Earlier exact result/);
  assert.equal(box.querySelectorAll('button').some(n => n.getAttribute('data-i18n') === 'review.regenerate'), false);
  const check = box.querySelectorAll('button').find(n => n.getAttribute('data-i18n') === 'review.checkStatus'); assert.ok(check);
  await f.scope.requestCoach(true); assert.equal(f.calls.length, 1);
  await check.click(); assert.deepEqual(f.calls.map(c => c.method), ['POST', 'GET']);
  assert.equal(f.state.coachCheckRequired, null); assert.equal(f.state.view.review.text, 'New durable result.');
});

test('desktop review timeout offers bounded read-only checking and an ABA generation change cannot apply late replies', async () => {
  const f = fixture(['renderCoach', 'requestCoach']); f.state.view.finished = true;
  f.scope.WWReviewReader = { ...require('../../../web/shared/review-reader'), create: options => require('../../../web/shared/review-reader').create({ ...options, pollMs: 1, maxMs: 2 }) };
  f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body }); return { review: { status: 'running' } }; };
  await f.scope.requestCoach(false); assert.equal(f.state.coachReadPhase, 'timeout'); assert.equal(f.state.coachCheckRequired, 'notes-A');
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1); assert.ok(f.calls.length < 12);
  const d = deferred(); f.scope.api = async () => d.promise;
  const task = f.scope.requestCoach(false, true); f.sync.invalidate();
  f.state.view.review = { status: 'done', text: 'New generation A.' }; d.resolve({ review: { status: 'done', text: 'Obsolete generation A.' } }); await task;
  assert.equal(f.state.view.review.text, 'New generation A.');
});

test('desktop free practice explains rule coaching without a misleading paid-model warning', () => {
  const f = fixture(['renderCoach']); f.state.view.finished = true; f.state.view.mock = true;
  f.scope.renderCoach(f.state.view); const text = f.text(f.scope.$('#coach-panel'));
  assert.match(text, /No model was called/); assert.doesNotMatch(text, /Uses the configured model and may incur a charge/);
});

test('desktop classified review failures separate verified earlier text and keep all recovery actions read only', async () => {
  const f = fixture(['renderCoach', 'requestCoach', 'retryCoachSave']); f.state.view.finished = true;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'review-reader.js'), 'utf8'), f.scope);
  f.state.view.review = { status: 'done', mode: 'ai', text: 'Unchecked earlier result.', persistence: 'saved' };
  const archived = { status: 'done', mode: 'ai', text: 'Verified earlier result.', persistence: 'saved', seat: 1, contentLocale: 'en-US' };
  f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body });
    throw Object.assign(Error('SECRET_RAW_PATH'), { errorCode: 'REVIEW_JOB_CORRUPT', response: {
      reviewIssue: { code: 'REVIEW_JOB_CORRUPT', archivedReview: archived, token: 'SECRET' } } });
  };
  await f.scope.requestCoach(false, true);
  const box = f.scope.$('#coach-panel'), text = f.text(box); noHan(text);
  assert.match(text, /Verified earlier result/); assert.doesNotMatch(text, /Unchecked earlier result|SECRET/);
  assert.ok(text.includes(f.scope.I18N.t('review.archiveDisclaimer')));
  assert.ok(box.querySelectorAll('button').some(n => n.getAttribute('data-i18n') === 'review.checkStatus'));
  assert.equal(box.querySelectorAll('button').some(n => ['review.regenerate', 'game.coach', 'review.retrySave'].includes(n.getAttribute('data-i18n'))), false);
  await f.scope.requestCoach(true); await f.scope.retryCoachSave(); assert.equal(f.calls.length, 1);
  await f.scope.requestCoach(false, true); assert.ok(f.calls.every(c => c.method === 'GET'));
  assert.equal(f.state.view.review.text, 'Unchecked earlier result.');
});

test('a late desktop classified failure cannot mark a different or ABA re-entered match as corrupt', async () => {
  for (const cause of ['match', 'generation']) {
    const f = fixture(['renderCoach', 'requestCoach']), d = deferred(); f.state.view.finished = true;
    f.scope.api = async () => d.promise;
    const task = f.scope.requestCoach(false, true);
    if (cause === 'match') f.state.game = { gameId: 'B', playerToken: 'token-B' };
    else f.sync.invalidate();
    f.state.coachIssue = null; f.state.coachCheckRequired = null;
    d.resolve(Promise.reject(Object.assign(Error('corrupt'), { errorCode: 'REVIEW_JOB_CORRUPT' })));
    await task;
    assert.equal(f.state.coachIssue, null); assert.equal(f.state.coachCheckRequired, null);
  }
});

test('desktop distinguishes an unsaved review and retries only the authenticated disk route without regenerating', async () => {
  const f = fixture(['renderCoach', 'retryCoachSave']); f.scope.WWReviewReader = require('../../../web/shared/review-reader');
  f.state.view.finished = true; f.state.view.review = { status: 'done', mode: 'ai', text: 'Exact saved result.', persistence: 'failed' };
  f.scope.renderCoach(f.state.view);
  const box = f.scope.$('#coach-panel'); assert.match(f.text(box), /in memory only/);
  assert.equal(box.querySelectorAll('button').some(n => n.getAttribute('data-i18n') === 'review.regenerate'), false);
  f.scope.api = async (method, url, body) => { f.calls.push({ method, url, body });
    return { review: { ...f.state.view.review, persistence: 'saved' } }; };
  await f.scope.retryCoachSave();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.filter(c => c.method === 'POST'))), [{ method: 'POST', url: '/api/games/notes-A/review/save', body: { token: 'token-A' } }]);
  assert.equal(f.state.view.review.persistence, 'saved'); assert.doesNotMatch(f.text(box), /in memory only/);
  assert.ok(box.querySelectorAll('button').some(n => n.getAttribute('data-i18n') === 'review.regenerate'));
});

test('desktop save-only completion from an old match cannot replace the next match review', async () => {
  const f = fixture(['retryCoachSave']), d = deferred(); f.scope.WWReviewReader = require('../../../web/shared/review-reader');
  f.scope.renderCoach = () => {}; f.scope.api = async (method, url) => { f.calls.push({ method, url }); return d.promise; };
  const pending = f.scope.retryCoachSave(); f.state.game = { gameId: 'B', playerToken: 'B' };
  f.state.view.review = { status: 'done', text: 'Review B.' }; d.resolve({ ok: true }); await pending;
  assert.equal(f.state.view.review.text, 'Review B.'); assert.equal(f.calls.length, 1);
});

test('desktop static game controls expose translated accessibility labels; dangerous menu action remains text-labelled', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'index.html'), 'utf8');
  for (const id of ['btn-player-center', 'btn-gear', 'btn-god-tools', 'btn-god-hide', 'btn-god-close', 'role-overlay', 'flip-card', 'notes-drawer', 'seats-list']) {
    assert.match(html, new RegExp(`<[^>]*id="${id}"[^>]*data-i18n-aria=`));
  }
  assert.match(impl('openGearMenu'), /items\.push\(\['game\.terminate', 'end'/);
  assert.match(impl('openGearMenu'), /lb\('gear-item', label, icon/);
  assert.match(impl('openGearMenu'), /maybeShowRole\(state\.playerView \|\| v, true\)/);
});
