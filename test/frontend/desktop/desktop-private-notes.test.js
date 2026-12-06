'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { desktopNotes } = require('../../helpers/helpers-desktop-notes');
const Model = require('../../../web/shared/annotations-model');
const N = require('../../../src/annotations/note-translations');
const note = text => Model.normalizeSeatAnnotation({ note: text });
const response = (revision, seats, noteDisplays = {}) => ({ revision, annotations: { seats }, noteDisplays });
const conflict = () => Object.assign(Error('conflict'), { status: 409 });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const original = '2号自称预言家，尚待验证。';
const display = (source = original, text = 'Seat 2 claims Seer; not confirmed.') => ({ sourceNote: source, sourceHash: N.sourceHash(source), status: 'current',
  translation: { text, revision: 1, sourceHash: N.sourceHash(source) } });
const field = f => f.nodes.find(n => n.tag === 'textarea');

test('desktop English editor hides but preserves the Chinese original during structured saves', async () => {
  let submitted;
  const f = desktopNotes({ locale: 'en-US', seats: { 2: note(original) }, api: async (_method, _url, body) => {
    submitted = body.seats[2]; return response(1, { 2: submitted });
  } });
  f.open(2); assert.equal(field(f).value, ''); assert.equal(field(f).readOnly, true);
  for (const node of f.nodes) assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
  f.label('notes.lean.lean_wolf').click(); await f.label('notes.save').click();
  assert.equal(submitted.note, original); assert.equal(submitted.leaning, 'lean_wolf'); assert.equal(f.result.closed, 1);
});

test('known-role projection separates own revealed role, public reveal and inaccessible hidden roles', () => {
  const known = desktopNotes().scope.WWPrivateNotesUI.knownRole;
  const view = { me: { seat: 1, role: 'hunter' } }, own = { seat: 1, role: 'hunter' }, other = { seat: 2, role: 'wolf' };
  assert.equal(known(view, own, false), null); assert.equal(known(view, own, true), 'hunter');
  assert.equal(known(view, other, true), null); assert.equal(known(view, { ...other, revealed: true }, true), 'wolf');
  assert.equal(known({ ...view, finished: true }, other, false), 'wolf'); assert.equal(known(view, other, true, true), 'wolf');
});

test('desktop source editing requires explicit Chinese mode; language changes preserve draft, input and focus', () => {
  const f = desktopNotes({ locale: 'en-US', seats: { 2: note(original) } }); f.open(2);
  const input = field(f); f.label('notes.editChinese').click(); assert.equal(input.value, original);
  input.value = '修改后的中文原文'; input.handlers.input(); f.result.body.handlers.input(); input.focus();
  f.setLocale('en-US'); assert.equal(input.value, ''); assert.equal(input.readOnly, true);
  f.setLocale('zh-CN'); assert.equal(input.value, '修改后的中文原文'); assert.equal(f.scope.document.activeElement, input);
  assert.equal(f.scope.WWDraftStore.readNoteDraft(f.scope.sessionStorage, { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2 }).note, '修改后的中文原文');
});

test('restored candidate roles remain visible even when no longer in the possible pool', () => {
  const f = desktopNotes({ locale: 'en-US' }); f.state.noteDraftHook.save(2, { candidateRoleIds: ['seer', 'witch'] }); f.open(2);
  const selected = f.nodes.filter(n => n.tag === 'button' && n.getAttribute('aria-pressed') === 'true').map(n => n.textContent);
  assert.ok(selected.some(t => t.includes('Seer'))); assert.ok(selected.some(t => t.includes('Witch')));
  assert.equal(f.nodes.find(n => n.tag === 'select').getAttribute('aria-label'), 'Their claimed role · not confirmed');
});

test('desktop save conflict loads a preview first and requires a second explicit replacement', async () => {
  const calls = []; let puts = 0;
  const f = desktopNotes({ locale: 'en-US', api: async (method, _url, body) => {
    calls.push({ method, body }); if (method === 'PUT' && !puts++) throw conflict();
    return method === 'GET' ? response(4, { 2: note('Saved version'), 5: note('Neighbour') }) : response(5, { 2: body.seats[2], 5: note('Neighbour') });
  } });
  let saved = 0; await f.scope.saveAnnotations(2, note('My draft'), { onSaved: () => saved++ });
  await f.label('notes.reviewLatest').click(); assert.deepEqual(calls.map(c => c.method), ['PUT','GET']);
  assert.equal(f.label('notes.useMine').getAttribute('aria-label'), f.scope.I18N.t('notes.useMine'));
  await f.label('notes.useMine').click(); assert.deepEqual(calls.map(c => c.method), ['PUT','GET','GET','PUT']);
  assert.equal(calls[3].body.expectedRevision, 4); assert.equal(f.state.anno.seats[5].note, 'Neighbour'); assert.equal(saved, 1);
  assert.equal(f.state.annoUndo.prev.note, 'Saved version');
});

test('desktop clear cannot delete another window’s same-seat replacement after 409', async () => {
  const calls = [];
  const f = desktopNotes({ locale: 'en-US', seats: { 2: note('Mine') }, api: async method => {
    calls.push(method); if (method === 'DELETE') throw conflict(); return response(2, { 2: note('Replacement'), 5: note('Neighbour') });
  } });
  assert.equal(await f.scope.clearSeatAnnotation(2), false); assert.deepEqual(calls, ['DELETE','GET']);
  assert.equal(f.state.anno.seats[2].note, 'Replacement'); assert.equal(f.state.anno.seats[5].note, 'Neighbour');
  assert.match(f.result.flashes.at(-1), /not deleted/);
});

test('desktop undo IO failure retains the snapshot; repeated clicks are single-flight', async () => {
  const pending = deferred(); let calls = 0;
  const f = desktopNotes({ locale: 'en-US', seats: { 2: note('After') }, api: () => { calls++; return pending.promise.then(() => { throw Error('offline'); }); } });
  const undo = f.state.annoUndo = { gameId: 'notes-A', seat: 2, prev: null, after: f.state.anno.seats[2] };
  const ui = f.scope.getPrivateNotesUI(), p = ui.undo(undo, {}); await ui.undo(undo, {}); assert.equal(calls, 1);
  pending.resolve(); await p; assert.equal(f.state.annoUndo, undo); assert.equal(f.state.anno.seats[2].note, 'After'); assert.equal(f.state.anno.busy, false);
});

test('desktop annotation context rejects rotated credentials and owner changes on the same game', async () => {
  for (const change of ['token', 'owner']) {
    const pending = deferred(), f = desktopNotes({ api: () => pending.promise });
    const ctx = f.scope.getPrivateNotesUI().context(), saving = f.scope.saveAnnotations(2, note('A'));
    if (change === 'token') f.state.game.playerToken = 'new-token'; else f.state.game.ownerProfileId = 'owner-B';
    assert.equal(ctx.active(), false); pending.resolve(response(2, { 2: note('A') }));
    assert.equal(await saving, false); assert.equal(f.state.anno.rev, 0); assert.equal(f.state.annoUndo, undefined);
  }
});

test('late migration cannot repaint a different game or consume its local markers', async () => {
  const pending = deferred(), f = desktopNotes({ api: () => pending.promise });
  f.scope.localStorage.setItem('ww_tags_notes-A', '{"2":"wolf"}');
  const reading = f.scope.initAnnotations(); f.state.game = { gameId: 'notes-B', playerToken: 'token-B', ownerProfileId: 'owner-B' };
  f.state.anno = { rev: 8, seats: {} }; pending.resolve(response(0, {})); await reading;
  assert.equal(f.state.anno.rev, 8); assert.equal(f.result.updates, 0); assert.equal(f.scope.localStorage.getItem('ww_tags_notes-A'), '{"2":"wolf"}');
});

test('a slow initial GET cannot roll back a newer annotation revision on the same document', async () => {
  const pending = deferred(), f = desktopNotes({ api: () => pending.promise });
  const reading = f.scope.initAnnotations(); f.state.anno.rev = 4; f.state.anno.seats = { 2: note('Newer') };
  pending.resolve(response(1, { 2: note('Old') })); await reading;
  assert.equal(f.state.anno.rev, 4); assert.equal(f.state.anno.seats[2].note, 'Newer');
});

test('desktop list renders current independent English and all candidates, retaining removed-source copies', () => {
  const f = desktopNotes({ locale: 'en-US', seats: { 2: { ...note(original), candidateRoleIds: ['wolf','seer','witch'] } } });
  f.state.anno.noteDisplays = { 2: display() }; f.scope.renderNotesList();
  assert.ok(f.nodes.some(n => n.textContent === display().translation.text));
  const roles = ['wolf','seer','witch'].map(id => f.scope.roleInfo(id).name).join(' / ');
  assert.ok(f.nodes.some(n => n.textContent.includes(roles))); assert.ok(f.label('translation.edit'));
  f.state.anno.seats = {}; f.state.anno.noteDisplays[2] = { ...display(''), status: 'removed' }; f.scope.renderNotesList();
  assert.ok(f.label('translation.preserved')); assert.ok(f.label('translation.removedShort'));
  assert.equal(f.scope.noteDisplayText(2, '不同中文原文'), f.scope.I18N.t('translation.staleShort'));
});

test('manual desktop English saves never rewrite original annotations or their optimistic revision', async () => {
  const calls = []; const f = desktopNotes({ locale: 'en-US', seats: { 2: note(original) }, api: async (method, _url, body) => {
    calls.push({ method, body }); return response(5, { 2: note(original) }, { 2: display(original, method === 'PUT' ? body.text : 'Old English') });
  } });
  f.state.anno.rev = 3; await f.scope.openNoteTranslation(2);
  const input = field(f); input.value = 'My English copy'; input.handlers.input(); await f.label('translation.save').click();
  assert.deepEqual(calls.map(c => c.method), ['GET','PUT']); assert.equal(calls[1].body.sourceHash, N.sourceHash(original));
  assert.equal(calls[1].body.expectedRevision, 1); assert.equal(f.state.anno.rev, 3); assert.equal(f.state.anno.seats[2].note, original);
});

test('desktop paid preview remains opt-in; cancelled consent sends no generation request', async () => {
  const calls = []; const f = desktopNotes({ locale: 'en-US', api: async method => { calls.push(method); return response(1, { 2: note(original) }, { 2: display() }); } });
  await f.scope.openNoteTranslation(2); await f.label('translation.generate').click(); assert.deepEqual(calls, ['GET']);
});

test('desktop late source save preserves the original owner’s draft and never closes a new editor', async () => {
  const pending = deferred(), f = desktopNotes({ locale: 'en-US', api: () => pending.promise }); f.open(2);
  f.input('textarea', 'A-only draft'); const saving = f.label('notes.save').click();
  f.result.options.onDismiss(); assert.equal(f.result.closed, 0);
  f.state.game = { gameId: 'notes-B', playerToken: 'token-B', ownerProfileId: 'owner-B' }; f.state.anno = { rev: 9, seats: {} };
  pending.resolve(response(1, { 2: note('A-only draft') })); await saving;
  assert.equal(f.state.anno.rev, 9); assert.equal(f.result.closed, 0);
  assert.equal(f.state.noteDraftHook.bindTo(2).load(), null);
  assert.match(f.scope.sessionStorage.getItem('ww_draft_note:owner-A:notes-A:2'), /A-only draft/);
});
