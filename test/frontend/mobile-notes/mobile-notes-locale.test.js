'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const Model = require('../../../web/shared/annotations-model');
const GameDraft = require('../../../web/shared/game-draft');
const annotation = value => Model.normalizeSeatAnnotation({ leaning: 'neutral', confidence: 'low', ...value });
const response = (revision, seats) => ({ revision, annotations: { seats } });
const conflict = () => Object.assign(Error('conflict'), { status: 409 });

test('mobile note English copy, all leaning/confidence values and role options have no Chinese', () => {
  const f = mobileNotes({ locale: 'en-US' }); f.open(2);
  for (const node of f.nodes) assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
  for (const value of Model.LEANINGS) assert.ok(f.label(`notes.lean.${value}`));
  for (const value of ['low', 'medium', 'high']) assert.ok(f.label(`notes.conf.${value}`));
  assert.equal(f.nodes.filter(n => n.tag === 'option').map(n => n.value).join(','), ',wolf,seer');
  assert.equal(f.scope.I18N.getMissingKeys().length, 0);
  assert.equal(f.label('notes.clear'), undefined, 'an empty seat has nothing to clear');
  assert.equal(f.nodes.find(n => n.tag === 'select').getAttribute('aria-label'), 'Their claimed role · not confirmed');
});

test('language changes preserve English draft, input node, selection, focus, assessment and evidence', () => {
  const f = mobileNotes({ locale: 'en-US' }); f.open(2);
  const node = f.input('textarea', 'Seat 2 needs another explanation 🐦.'); node.focus(); node.setSelectionRange(3, 9);
  f.label('notes.lean.lean_wolf').click(); f.result.body.handlers.click();
  f.input('input', '12');
  f.setLocale('zh-CN'); f.setLocale('en-US');
  assert.equal(node.value, 'Seat 2 needs another explanation 🐦.'); assert.equal(f.scope.document.activeElement, node);
  assert.equal(node.selectionStart, 3); assert.equal(node.selectionEnd, 9);
  assert.equal(f.label('notes.lean.lean_wolf').getAttribute('aria-pressed'), 'true');
  assert.equal(f.nodes.find(n => n.tag === 'input').value, '12');
  assert.match(f.scope.sessionStorage.getItem('ww_draft_note:owner-A:notes-A:2'), /explanation/);
});

test('Chinese note is not rendered in the English textarea and a structured edit cannot clear the source', async () => {
  let submitted;
  const original = '根据公开发言判断，暂不确定🐦';
  const f = mobileNotes({ locale: 'en-US', seats: { 2: annotation({ note: original }) }, api: async (_method, _url, body) => {
    submitted = body.seats[2]; return response(1, { 2: submitted });
  } });
  f.open(2); const input = f.nodes.find(n => n.tag === 'textarea');
  assert.equal(input.value, ''); assert.equal(input.readOnly, true); assert.equal(f.label('notes.originalOnly').hidden, false);
  f.label('notes.lean.lean_wolf').click(); await f.label('notes.save').click();
  assert.equal(submitted.note, original); assert.equal(f.state.anno.seats[2].note, original); assert.equal(f.result.closed, 1);
});

test('Chinese original edit requires explicit language change; switching back keeps the original draft', () => {
  const f = mobileNotes({ locale: 'en-US', seats: { 2: annotation({ note: '原始笔记' }) } }); f.open(2);
  const input = f.nodes.find(n => n.tag === 'textarea');
  f.label('notes.editChinese').click(); assert.equal(input.value, '原始笔记'); assert.equal(input.readOnly, false);
  f.input('textarea', '中文修改，不应丢失'); f.setLocale('en-US');
  assert.equal(input.value, ''); assert.equal(input.readOnly, true);
  f.setLocale('zh-CN'); assert.equal(input.value, '中文修改，不应丢失');
});

test('close veto keeps the persisted draft and a reopened editor restores it without extra discard noise', () => {
  const f = mobileNotes({ locale: 'en-US' }); f.open(2); f.input('textarea', 'Draft to retain');
  assert.equal(f.result.options.vetoClose(), true); assert.equal(f.result.closed, 0);
  const saved = f.scope.sessionStorage.getItem('ww_draft_note:owner-A:notes-A:2'); assert.match(saved, /Draft to retain/);
  f.result.options.onTeardown(); f.open(2);
  assert.equal(f.nodes.filter(n => n.tag === 'textarea').at(-1).value, 'Draft to retain'); assert.equal(f.result.options.vetoClose(), false);
});

test('busy saves lock fields and dismissal; a late success after closing or switching cannot touch the new editor/game', async () => {
  for (const change of ['close', 'game']) {
    let release;
    const f = mobileNotes({ locale: 'en-US', api: () => new Promise(resolve => { release = resolve; }) }); f.open(2);
    f.input('textarea', 'A-only draft'); const save = f.label('notes.save'); const pending = save.click();
    assert.equal(save.disabled, true); assert.equal(f.result.options.vetoClose(), true);
    if (change === 'game') { f.state.game = { gameId: 'notes-B', ownerProfileId: 'owner-B' }; f.state.anno = { seats: {}, rev: 4 }; }
    else f.result.options.onTeardown();
    release(response(1, { 2: annotation({ note: 'A-only draft' }) })); await pending;
    assert.equal(f.result.closed, 0);
    assert.match(f.scope.sessionStorage.getItem('ww_draft_note:owner-A:notes-A:2'), /A-only draft/);
    if (change === 'game') { assert.equal(f.state.anno.rev, 4); assert.deepEqual(f.state.anno.seats, {}); assert.equal(f.state.annoUndo, undefined); }
  }
});

test('captured note draft hook uses the original owner/game after current game changes', () => {
  const f = mobileNotes(); const hook = f.state.noteDraftHook.bindTo(2);
  f.state.game = { gameId: 'notes-B', ownerProfileId: 'owner-B' };
  hook.save(2, { note: 'Original owner' });
  assert.match(f.scope.sessionStorage.getItem('ww_draft_note:owner-A:notes-A:2'), /Original owner/);
  assert.equal(f.scope.sessionStorage.getItem('ww_draft_note:owner-B:notes-B:2'), null);
});

test('clear conflict does not retry DELETE when another window changed that seat', async () => {
  const calls = [], changed = annotation({ note: 'Other window wrote this' });
  const f = mobileNotes({ locale: 'en-US', seats: { 2: annotation({ note: 'Mine' }) }, api: async method => {
    calls.push(method); if (method === 'DELETE') throw conflict(); return response(3, { 2: changed, 5: annotation({ note: 'Neighbour' }) });
  } });
  assert.equal(await f.scope.clearSeatAnnotation(2), false); assert.deepEqual(calls, ['DELETE', 'GET']);
  assert.equal(f.state.anno.seats[2].note, changed.note); assert.equal(f.state.anno.seats[5].note, 'Neighbour');
  assert.match(f.result.flashes.at(-1), /not deleted/);
});

test('clear retries once after an unrelated-seat conflict, then keeps a proper undo snapshot', async () => {
  const before = annotation({ note: 'Mine' }), other = annotation({ note: 'Neighbour' }); const calls = [];
  const f = mobileNotes({ seats: { 2: before }, api: async method => {
    calls.push(method); if (calls.length === 1) throw conflict();
    return method === 'GET' ? response(2, { 2: before, 5: other }) : response(3, { 5: other });
  } });
  assert.equal(await f.scope.clearSeatAnnotation(2), true); assert.deepEqual(calls, ['DELETE', 'GET', 'DELETE']);
  assert.equal(f.state.annoUndo.gameId, 'notes-A'); assert.equal(f.state.annoUndo.prev.note, 'Mine'); assert.equal(f.state.annoUndo.after, null);
  assert.equal(f.state.anno.seats[5].note, 'Neighbour');
});

test('undo IO failure retains the undo snapshot and does not overwrite other seats', async () => {
  const after = annotation({ note: 'My latest' });
  const f = mobileNotes({ locale: 'en-US', seats: { 2: after, 5: annotation({ note: 'Neighbour' }) } });
  const undo = f.state.annoUndo = { gameId: 'notes-A', seat: 2, prev: null, after };
  await f.scope.undoAnnotationM(undo, {});
  assert.equal(f.state.annoUndo, undo); assert.equal(f.state.anno.seats[2], after); assert.equal(f.state.anno.seats[5].note, 'Neighbour');
  assert.match(f.result.flashes.at(-1), /retry/);
});

test('undo conflict checks the after-value and never deletes another window’s replacement', async () => {
  const after = annotation({ note: 'My latest' }); const calls = [];
  const f = mobileNotes({ locale: 'en-US', seats: { 2: after }, api: async method => { calls.push(method); if (method === 'DELETE') throw conflict(); return response(2, { 2: annotation({ note: 'Replacement' }) }); } });
  const undo = f.state.annoUndo = { gameId: 'notes-A', seat: 2, prev: null, after };
  await f.scope.undoAnnotationM(undo, {});
  assert.deepEqual(calls, ['DELETE', 'GET']); assert.equal(f.state.annoUndo, undo); assert.equal(f.state.anno.seats[2].note, 'Replacement');
  assert.match(f.result.flashes.at(-1), /not overwritten/);
});

test('save conflict requires explicit replacement, uses latest revision and preserves the neighbouring seat', async () => {
  const calls = [], other = annotation({ note: 'Neighbour' }); let count = 0;
  const f = mobileNotes({ locale: 'en-US', api: async (method, _url, body) => {
    calls.push({ method, body }); if (method === 'PUT' && ++count === 1) throw conflict();
    return method === 'GET' ? response(4, { 2: annotation({ note: 'Server version' }), 5: other }) : response(5, { 2: body.seats[2], 5: other });
  } });
  let saved = 0;
  assert.equal(await f.scope.saveAnnotations(2, annotation({ note: 'My draft' }), { onSaved: () => { saved++; } }), false);
  assert.deepEqual(calls.map(c => c.method), ['PUT']); assert.equal(saved, 0);
  await f.label('notes.reviewLatest').click();
  assert.deepEqual(calls.map(c => c.method), ['PUT', 'GET']); assert.equal(saved, 0, 'loading a preview is not consent to overwrite');
  await f.label('notes.useMine').click();
  assert.deepEqual(calls.map(c => c.method), ['PUT', 'GET', 'GET', 'PUT']); assert.equal(calls[3].body.expectedRevision, 4);
  assert.equal(f.state.anno.seats[2].note, 'My draft'); assert.equal(f.state.anno.seats[5].note, 'Neighbour'); assert.equal(saved, 1);
  assert.equal(f.state.annoUndo.prev.note, 'Server version');
});

test('failed reload in discard conflict path keeps the editor and draft', async () => {
  const f = mobileNotes({ locale: 'en-US', api: async method => { if (method === 'PUT') throw conflict(); throw Error('offline'); } });
  let discarded = false;
  await f.scope.saveAnnotations(2, annotation({ note: 'Keep draft' }), { onDiscard: () => { discarded = true; } });
  await f.label('notes.keepSaved').click(); assert.equal(discarded, false); assert.equal(f.result.closed, 0);
});

test('a second change during conflict review refreshes the preview instead of overwriting unseen data', async () => {
  const calls = []; let read = 0;
  const f = mobileNotes({ locale: 'en-US', api: async method => {
    calls.push(method); if (method === 'PUT') throw conflict();
    return response(++read, { 2: annotation({ note: read === 1 ? 'Version 1' : 'Version 2' }) });
  } });
  await f.scope.saveAnnotations(2, annotation({ note: 'My draft' }));
  await f.label('notes.reviewLatest').click(); await f.label('notes.useMine').click();
  assert.deepEqual(calls, ['PUT', 'GET', 'GET']);
  assert.match(f.label('notes.previewUpdated').textContent, /changed again/);
});

test('cancelling a conflict during reload prevents a late response from starting a write', async () => {
  let release; const calls = [];
  const f = mobileNotes({ locale: 'en-US', api: method => {
    calls.push(method); return method === 'PUT' ? Promise.reject(conflict()) : new Promise(resolve => { release = resolve; });
  } });
  await f.scope.saveAnnotations(2, annotation({ note: 'My draft' }));
  const pending = f.label('notes.reviewLatest').click();
  f.label('notes.conflictTitle').isConnected = false;
  release(response(2, { 2: annotation({ note: 'Saved note' }) })); await pending;
  assert.deepEqual(calls, ['PUT', 'GET']); assert.equal(f.state.anno.rev, 0);
});

test('undo late success cannot consume another game’s undo snapshot or repaint its notes', async () => {
  let release;
  const after = annotation({ note: 'My change' });
  const f = mobileNotes({ seats: { 2: after }, api: () => new Promise(resolve => { release = resolve; }) });
  const undo = f.state.annoUndo = { gameId: 'notes-A', seat: 2, prev: null, after };
  const pending = f.scope.undoAnnotationM(undo, {});
  f.state.game = { gameId: 'notes-B' }; f.state.anno = { rev: 5, seats: {} };
  const newUndo = f.state.annoUndo = { gameId: 'notes-B', seat: 3 };
  release(response(3, {})); await pending;
  assert.equal(f.state.anno.rev, 5); assert.equal(f.state.annoUndo, newUndo); assert.equal(f.result.updates, 0);
});

test('event references label only rendered speech, reasoning and authorized private records with a valid sequence', () => {
  const vm = require('node:vm'), { impl } = require('../../helpers/helpers-mobile-notes');
  const calls = [], meta = { appendChild: node => calls.push(node) };
  const scope = { state: { view: { privateDisplays: { 14: {} } } }, ln: (_tag, _cls, key, vars) => ({ key, vars }) };
  vm.createContext(scope); vm.runInContext(impl('decorateEventReferenceM'), scope);
  const node = { dataset: {}, querySelector: () => meta };
  scope.decorateEventReferenceM(node, { type: 'speech', seq: 12 });
  assert.equal(node.dataset.eventSeq, '12'); assert.equal(calls[0].key, 'notes.eventRef'); assert.equal(calls[0].vars.n, 12);
  scope.decorateEventReferenceM(node, { type: 'deal', seq: 13 }); assert.equal(calls.length, 1);
  scope.decorateEventReferenceM(node, { type: 'system', seq: 14 }); assert.equal(calls.length, 2); assert.equal(calls[1].vars.n, 14);
  scope.decorateEventReferenceM(node, { type: 'system', seq: 15 }); assert.equal(calls.length, 2);
  scope.decorateEventReferenceM(node, { type: 'ai_reasoning', seq: 16 }); assert.equal(calls.length, 3); assert.equal(calls[2].vars.n, 16);
  scope.decorateEventReferenceM(node, { type: 'ai_reasoning', seq: null }); assert.equal(calls.length, 3);
});

test('migration GET/PUT late responses do not repaint or clean a new game’s markers', async () => {
  for (const changeAt of ['GET', 'PUT']) {
    let release;
    const f = mobileNotes({ api: async method => method === changeAt ? new Promise(resolve => { release = resolve; }) : response(0, {}) });
    f.scope.localStorage.setItem('mww_tags_notes-A', JSON.stringify({ 2: 'wolf' }));
    const pending = f.scope.initAnnotations();
    while (!release) await new Promise(resolve => setImmediate(resolve));
    f.state.game = { gameId: 'notes-B', playerToken: 'token-B' }; f.state.anno = { rev: 7, seats: {}, loaded: false };
    release(response(1, { 2: annotation({ candidateRoleIds: ['wolf'] }) })); await pending;
    assert.equal(f.state.anno.rev, 7); assert.equal(f.state.anno.loaded, false);
    assert.ok(f.scope.localStorage.getItem('mww_tags_notes-A')); assert.equal(f.result.updates, 0);
  }
});

test('full candidates and 200-character original remain intact; marker is kept until actually included', async () => {
  const original = '原'.repeat(200); const f = mobileNotes({ locale: 'en-US', seats: { 2: annotation({ note: original, candidateRoleIds: ['seer', 'witch', 'hunter'] }) } });
  f.state.tags = { 2: 'wolf', 5: 'seer' }; f.scope.localStorage.setItem('mww_tags_notes-A', JSON.stringify(f.state.tags));
  f.open(2); f.label('notes.legacyInEditor');
  assert.equal(f.nodes.find(n => n.tag === 'textarea').value, '');
  f.scope.acknowledgeLegacyAnnotationM(f.scope.annotationContextM(), 2, annotation({ candidateRoleIds: ['seer', 'witch', 'hunter'] }));
  assert.equal(JSON.parse(f.scope.localStorage.getItem('mww_tags_notes-A'))[2], 'wolf');
  f.scope.acknowledgeLegacyAnnotationM(f.scope.annotationContextM(), 2, annotation({ candidateRoleIds: ['wolf'] }));
  assert.equal(JSON.parse(f.scope.localStorage.getItem('mww_tags_notes-A'))[2], undefined);
  assert.equal(JSON.parse(f.scope.localStorage.getItem('mww_tags_notes-A'))[5], 'seer'); assert.equal(f.state.anno.seats[2].note, original);
});

test('storage rejection cannot claim a pending legacy marker was discarded', () => {
  const f = mobileNotes({ locale: 'en-US', confirmResult: true }); f.state.tags = { 2: 'wolf' };
  f.scope.localStorage.setItem('mww_tags_notes-A', JSON.stringify(f.state.tags));
  f.scope.openLegacyPendingPrompt(f.state.tags);
  f.scope.localStorage.removeItem = () => { throw Error('blocked'); };
  f.label('notes.legacyDrop').click(); assert.equal(f.state.tags[2], 'wolf'); assert.equal(f.result.modalClosed, undefined);
  assert.equal(JSON.parse(f.scope.localStorage.getItem('mww_tags_notes-A'))[2], 'wolf');
});

test('local marker write helpers only report success after the storage operation succeeds', () => {
  const values = new Map(); const store = { setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  assert.equal(GameDraft.writeTags(store, 'mww_tags_', 'A', { 2: 'wolf' }), true); assert.equal(GameDraft.clearTags(store, 'mww_tags_', 'A'), true);
  assert.throws(() => GameDraft.writeTags({ setItem() { throw Error('blocked'); } }, 'mww_tags_', 'A', {}));
});

test('notes distinguish system reveal, player claim and personal candidates without deriving hidden truth', () => {
  const f = mobileNotes({ locale: 'en-US', seats: { 2: annotation({ claimedRoleId: 'seer', candidateRoleIds: ['wolf'], note: '中文笔记' }) } });
  f.state.view.players[0].role = 'wolf'; f.state.view.players[0].revealed = false;
  f.scope.renderNotesListM();
  assert.equal(f.label('notes.system').textContent, 'System role: Unrevealed'); assert.equal(f.label('notes.claim').textContent, 'Claim: Seer');
  assert.equal(f.label('notes.guess').textContent, 'My candidates: Werewolf');
  for (const n of f.nodes) assert.doesNotMatch(n.textContent, /\p{Script=Han}/u);
});
