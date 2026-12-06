'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mobileNotes } = require('../../helpers/helpers-mobile-notes');
const N = require('../../../src/annotations/note-translations');
const original = '2号自称预言家，尚待验证。';
const record = (text = 'Seat 2 claims Seer; not confirmed.', revision = 1) => ({ targetLocale: 'en-US', viewerScope: 'owner-private', sourceHash: N.sourceHash(original), sourceRevision: 3,
  text, revision, editedByUser: true, translatorVersion: N.VERSION, updatedAt: '2026-10-02T00:00:00.000Z' });
const response = (r = null, source = original, revision = 3) => ({ revision, annotations: { seats: { 2: { note: source, leaning: 'neutral' } } },
  noteDisplays: { 2: { sourceNote: source, sourceHash: N.sourceHash(source), sourceRevision: revision, status: !r ? 'missing' : r.sourceHash === N.sourceHash(source) ? 'current' : 'stale', translation: r, targetLocale: 'en-US', viewerScope: 'owner-private' } } });
const field = f => f.nodes.find(n => n.tag === 'textarea');
const enter = (f, text) => { const input = field(f); input.value = text; input.handlers.input(); return input; };

test('English display editor is separate, localized, explicitly paid and does not mutate the source editor revision', async () => {
  const calls = []; const f = mobileNotes({ locale: 'en-US', api: async (method, url, body) => { calls.push({ method, url, body }); return response(); } });
  f.state.anno.rev = 2; f.state.anno.seats = { 2: { note: original } };
  await f.scope.openNoteTranslationM(2);
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'GET'); assert.equal(field(f).value, ''); assert.equal(f.state.anno.rev, 2);
  assert.equal(f.label('translation.save').disabled, true);
  for (const node of f.nodes) assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
  assert.equal(f.scope.I18N.getMissingKeys().length, 0);
});
test('manual English saves with source hash and separate revision, preserves original and clears only its own draft', async () => {
  const calls = []; const f = mobileNotes({ locale: 'en-US', api: async (method, url, body) => { calls.push({ method, url, body }); return response(method === 'PUT' ? record(body.text) : null); } });
  f.state.anno.rev = 3; f.state.anno.seats = { 2: { note: original } }; f.state.noteDraftHook.save(2, { note: '原笔记草稿' });
  await f.scope.openNoteTranslationM(2); enter(f, 'English that I edited'); await f.label('translation.save').click();
  const put = calls.find(c => c.method === 'PUT'); assert.equal(put.body.text, 'English that I edited'); assert.equal(put.body.sourceHash, N.sourceHash(original)); assert.equal(put.body.expectedRevision, 0);
  assert.equal(f.state.anno.rev, 3); assert.equal(f.state.anno.seats[2].note, original); assert.equal(f.state.noteDraftHook.load(2).note, '原笔记草稿');
  const at = { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2, targetLocale: 'en-US' };
  assert.equal(f.scope.WWDraftStore.readTranslationDraft(f.scope.sessionStorage, at), null); assert.equal(f.result.modalClosed, true);
});
test('language switch preserves English draft, selection and focus; Chinese draft is hidden in English, never erased', async () => {
  const f = mobileNotes({ locale: 'en-US', api: async () => response() }); await f.scope.openNoteTranslationM(2);
  const input = enter(f, 'Edited English 🐦'); input.focus(); input.setSelectionRange(2, 8);
  f.setLocale('zh-CN'); f.setLocale('en-US'); assert.equal(input.value, 'Edited English 🐦'); assert.equal(input.selectionStart, 2); assert.equal(f.scope.document.activeElement, input);
  enter(f, '中文草稿'); assert.equal(input.value, ''); assert.equal(input.readOnly, true); assert.equal(f.label('translation.save').disabled, true);
  f.setLocale('zh-CN'); assert.equal(input.value, '中文草稿'); f.setLocale('en-US'); assert.equal(input.value, '');
  assert.equal(f.scope.WWDraftStore.readTranslationDraft(f.scope.sessionStorage, { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2, targetLocale: 'en-US' }).text, '中文草稿');
});
test('409 requires latest review and never auto retries; draft survives comparison and unrelated source revisions remain unchanged', async () => {
  let rev = 0; const calls = []; const f = mobileNotes({ locale: 'en-US', api: async (method, url, body) => {
    calls.push(method); if (method === 'PUT' && !rev) { rev = 2; throw Object.assign(Error('conflict'), { status: 409, errorCode: 'NOTE_TRANSLATION_CHANGED' }); }
    return response(rev ? record('Another saved version', rev) : null);
  } });
  await f.scope.openNoteTranslationM(2); enter(f, 'My revision'); await f.label('translation.save').click();
  assert.deepEqual(calls, ['GET', 'PUT']); assert.equal(f.label('translation.save').disabled, true); assert.equal(field(f).value, 'My revision');
  await f.label('translation.loadLatest').click(); assert.equal(field(f).value, 'My revision'); assert.equal(f.label('translation.save').disabled, false);
  assert.ok(f.nodes.some(n => n.textContent === 'Another saved version')); await f.label('translation.save').click(); assert.deepEqual(calls, ['GET', 'PUT', 'GET', 'PUT']);
});
test('outdated manual English can be explicitly reused but requires confirmation and current source hash', async () => {
  const changed = '原备注已经更新'; let saved;
  const f = mobileNotes({ locale: 'en-US', confirmResult: true, api: async (method, url, body) => { if (method === 'PUT') saved = body; return response(record(), changed); } });
  await f.scope.openNoteTranslationM(2); assert.equal(f.label('translation.keep').hidden, false); await f.label('translation.keep').click();
  assert.equal(f.result.confirms, 1); assert.equal(saved.sourceHash, N.sourceHash(changed)); assert.equal(saved.text, record().text); assert.equal(saved.expectedRevision, 1);
});
test('preview requires confirmation; it updates only the draft, never a saved/manual record or original', async () => {
  const calls = []; const f = mobileNotes({ locale: 'en-US', confirmResult: true, api: async (method, url, body) => { calls.push({ method, body }); return method === 'POST' ? { text: 'Model preview only' } : response(record()); } });
  await f.scope.openNoteTranslationM(2); await f.label('translation.generate').click();
  assert.equal(calls[1].body.confirmPaid, true); assert.equal(f.result.confirms, 1); assert.equal(field(f).value, 'Model preview only');
  assert.equal(calls.filter(c => c.method === 'PUT').length, 0); assert.equal(f.state.anno.noteDisplays[2].translation.text, record().text);
  assert.equal(f.result.modalOptions.vetoClose(), false); // Explicit confirmation keeps the draft on close.
});
test('cancelled paid consent or preview replacement sends zero model requests', async () => {
  const calls = []; const f = mobileNotes({ locale: 'en-US', confirmResult: false, api: async method => { calls.push(method); return response(record()); } });
  await f.scope.openNoteTranslationM(2); await f.label('translation.generate').click(); assert.deepEqual(calls, ['GET']);
  enter(f, 'My unsaved English'); await f.label('translation.generate').click(); assert.deepEqual(calls, ['GET']);
});
test('modal close aborts pending preview; late results cannot change draft, saved version or another game', async () => {
  let release, signal; const f = mobileNotes({ locale: 'en-US', confirmResult: true, api: async (method, _url, _body, opts) => method === 'POST'
    ? (signal = opts.signal, new Promise(resolve => { release = resolve; })) : response(record()) });
  await f.scope.openNoteTranslationM(2); const pending = f.label('translation.generate').click();
  f.result.modalOptions.onTeardown(); assert.equal(signal.aborted, true); f.state.game = { gameId: 'notes-B' }; f.state.anno = { rev: 9, noteDisplays: {} };
  release({ text: 'Late preview must not appear' }); await pending;
  assert.equal(field(f).value, record().text); assert.equal(f.state.anno.rev, 9); assert.deepEqual(f.state.anno.noteDisplays, {});
});
test('initial late GET and committed save cannot repaint a different game or consume its drafts', async () => {
  for (const at of ['GET', 'PUT']) {
    let release; const f = mobileNotes({ locale: 'en-US', api: async method => method === at ? new Promise(resolve => { release = resolve; }) : response() });
    const opened = f.scope.openNoteTranslationM(2); if (at === 'PUT') { await opened; enter(f, 'My English'); }
    const pending = at === 'PUT' ? f.label('translation.save').click() : opened;
    f.state.game = { gameId: 'notes-B', ownerProfileId: 'owner-B' }; f.state.anno = { rev: 9, noteDisplays: {} };
    release(response(record())); await pending; assert.equal(f.state.anno.rev, 9); assert.equal(f.result.modalClosed, undefined);
    if (at === 'PUT') assert.ok(f.scope.WWDraftStore.readTranslationDraft(f.scope.sessionStorage, { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2, targetLocale: 'en-US' }));
  }
});
test('restored display draft is owner/game/seat scoped; stale source or display version blocks save until explicit review', async () => {
  const f = mobileNotes({ locale: 'en-US', api: async () => response(record()) });
  const at = { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2, targetLocale: 'en-US' };
  f.scope.WWDraftStore.writeTranslationDraft(f.scope.sessionStorage, at, { text: 'Recovered English', sourceHash: N.sourceHash(original), expectedRevision: 0, apiKey: 'secret' });
  await f.scope.openNoteTranslationM(2); assert.equal(field(f).value, 'Recovered English'); assert.equal(f.label('translation.save').disabled, true);
  assert.equal(f.scope.WWDraftStore.readTranslationDraft(f.scope.sessionStorage, { ...at, gameId: 'notes-B' }), null);
  assert.equal(f.scope.WWDraftStore.readTranslationDraft(f.scope.sessionStorage, at).apiKey, undefined);
  await f.label('translation.loadLatest').click(); assert.equal(field(f).value, 'Recovered English'); assert.equal(f.label('translation.save').disabled, false);
});
test('English note summary uses only current display for the exact original; stale copies are not presented as current', () => {
  const f = mobileNotes({ locale: 'en-US' }); f.state.anno.noteDisplays = response(record()).noteDisplays;
  assert.equal(f.scope.noteDisplayTextM(2, original), record().text); f.setLocale('zh-CN'); assert.equal(f.scope.noteDisplayTextM(2, original), original);
  f.setLocale('en-US'); assert.match(f.scope.noteDisplayTextM(2, '其他中文备注'), /outdated/i);
  f.state.anno.noteDisplays = response(record(), '原备注已更新').noteDisplays; assert.match(f.scope.noteDisplayTextM(2, '原备注已更新'), /outdated/i);
});

test('removed originals keep an accessible English copy, but cannot generate or associate without a saved original', async () => {
  const calls = [];
  const f = mobileNotes({ locale: 'en-US', api: async method => { calls.push(method); return response(record(), ''); } });
  await f.scope.openNoteTranslationM(2);
  assert.equal(field(f).value, record().text);
  assert.equal(field(f).readOnly, true);
  assert.equal(f.label('translation.save').disabled, true);
  assert.equal(f.label('translation.generate').disabled, true);
  assert.equal(f.label('translation.save').hidden, true);
  assert.equal(f.label('translation.generate').hidden, true);
  assert.equal(f.label('translation.keep').hidden, true);
  assert.ok(f.nodes.some(n => n.textContent === record().text));
  await f.label('translation.generate').click(); await f.label('translation.save').click();
  assert.deepEqual(calls, ['GET']);
  f.state.anno.seats = {}; f.state.anno.loaded = true; f.scope.renderNotesListM();
  assert.ok(f.label('translation.preserved'));
  for (const node of f.nodes) assert.doesNotMatch(node.textContent, /\p{Script=Han}/u);
});

test('initial read failure offers retry; latest read restores editing without discarding the session draft', async () => {
  let count = 0;
  const f = mobileNotes({ locale: 'en-US', api: async () => { if (!count++) throw Error('offline'); return response(); } });
  const at = { ownerProfileId: 'owner-A', gameId: 'notes-A', seat: 2, targetLocale: 'en-US' };
  f.scope.WWDraftStore.writeTranslationDraft(f.scope.sessionStorage, at, { text: 'My preserved draft', sourceHash: N.sourceHash(original), expectedRevision: 0 });
  await f.scope.openNoteTranslationM(2);
  assert.equal(f.label('translation.loadLatest').hidden, false);
  assert.equal(f.label('translation.save').disabled, true);
  await f.label('translation.loadLatest').click();
  assert.equal(field(f).value, 'My preserved draft'); assert.equal(f.label('translation.save').disabled, false);
  assert.equal(f.label('translation.loadLatest').hidden, true); assert.equal(count, 2);
});
