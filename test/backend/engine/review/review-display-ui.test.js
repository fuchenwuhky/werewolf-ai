'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { mobileNotes } = require('../../../helpers/helpers-mobile-notes');
const C = require('../../../../src/reviews/display-copy');
const source = fs.readFileSync(require.resolve('../../../../web/shared/review-reader'), 'utf8');
const review = { status: 'done', mode: 'ai', text: '旧中文点评。', seat: 1, at: 10, contentLocale: 'zh-CN' };
const record = text => ({ targetLocale: 'en-US', sourceHash: C.sourceHash(review), text, revision: 1, editedByUser: true, translatorVersion: C.VERSION, updatedAt: new Date().toISOString() });
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(request) {
  const f = mobileNotes({ locale: 'en-US' }), calls = []; vm.runInContext(source, f.scope);
  const api = async (...args) => { calls.push(args); return request ? request(...args) : C.snapshot(review); };
  let alive = true, saved = 0;
  const open = () => f.scope.WWReviewReader.mountDisplay({ host: f.listBox, pid: 'owner-A', gameId: 'match-A', isAlive: () => alive, onSaved: () => { saved++; } }, { ...f.scope, api });
  const ui = open(); ui.update(review);
  return { ...f, calls, ui, open, saved: () => saved, kill: () => { alive = false; },
    node: id => f.nodes.filter(n => n.dataset.reviewDisplay === id).at(-1),
    fill(value) { const input = f.nodes.filter(n => n.dataset.reviewDisplay === 'text').at(-1); input.value = value; input.handlers.input(); } };
}
test('shared editor opens read-only, keeps saved paragraphs, makes no implicit preview and explicit save refreshes the reader', async () => {
  const f = fixture(async (method, _url, body) => method === 'PUT' ? C.snapshot(review, record(body.text)) : C.snapshot(review));
  f.node('open').click(); await tick(); assert.deepEqual(f.calls.map(c => c[0]), ['GET']);
  assert.equal(f.scope.document.activeElement, f.node('text')); f.fill('First paragraph.\n\nSecond paragraph.');
  assert.equal(f.ui.isDirty(), true); f.node('save').click(); f.node('save').click(); await tick();
  assert.deepEqual(f.calls.map(c => c[0]), ['GET', 'PUT']); assert.equal(f.calls[1][2].sourceHash, C.sourceHash(review));
  assert.equal(f.saved(), 1); assert.equal(f.ui.isDirty(), false); assert.equal(f.scope.document.activeElement, f.node('open'));
  assert.doesNotMatch(f.scope.I18N.t('review.displayHint'), /\p{Script=Han}/u); f.ui.dispose();
});
test('lost save response locks repeats; explicit GET preserves unsaved text and uses current revision after comparison', async () => {
  let saved = false;
  const f = fixture(async method => { if (method === 'PUT') { saved = true; throw Error('reply lost'); } return C.snapshot(review, saved ? record('Accepted elsewhere.') : null); });
  f.node('open').click(); await tick(); f.fill('Keep my complete draft.'); f.node('save').click(); await tick();
  assert.equal(f.node('save').disabled, true); f.node('save').click(); assert.equal(f.calls.filter(c => c[0] === 'PUT').length, 1);
  assert.equal(f.scope.I18N.t('review.displayCheck'), f.node('open').textContent);
  f.node('open').click(); await tick(); assert.equal(f.node('text').value, 'Keep my complete draft.'); assert.equal(f.node('save').disabled, false);
  f.node('save').click(); await tick(); assert.equal(f.calls.at(-1)[2].expectedRevision, 1); f.ui.dispose();
});
test('cancelled preview consent sends nothing; disposal aborts late preview and session backup survives reader remount', async () => {
  let resolve, signal;
  const f = fixture(async (method, _url, _body, options) => {
    if (method === 'POST') { signal = options.signal; return new Promise(r => { resolve = r; }); } return C.snapshot(review);
  });
  f.node('open').click(); await tick(); f.fill('Kept draft.');
  f.scope.confirm = () => false; f.node('preview').click(); await tick(); assert.equal(f.calls.some(c => c[0] === 'POST'), false);
  f.scope.confirm = () => true; f.node('preview').click(); await tick(); f.ui.dispose(); assert.equal(signal.aborted, true);
  resolve({ ...C.snapshot(review), text: 'Late translation.' }); await tick(); assert.equal(f.node('text').value, 'Kept draft.');
  assert.equal(f.state.reviewDisplayDirty, null); assert.equal(f.ui.isDirty(), false);
  const next = f.open(); next.update(review); f.node('open').click(); await tick(); assert.equal(f.node('text').value, 'Kept draft.');
  assert.equal(f.calls.filter(c => c[0] === 'POST').length, 1); next.dispose();
});
