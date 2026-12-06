'use strict';
// Real desktop adapter/functions + shared UI; modal geometry and focus are browser evidence, not this fixture.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mobileNotes } = require('./helpers-mobile-notes');
const source = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'app.js'), 'utf8');
const impl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[^\\n]*}\\r?\\n`).exec(source)?.[0]
  || new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\r?\\n}\\r?\\n`).exec(source)?.[0]
  || (() => { throw Error('Missing desktop ' + name); })();

function desktopNotes(options = {}) {
  const f = mobileNotes(options), s = f.scope;
  s.$ = selector => selector === '#notes-list' ? f.listBox : null;
  s.A = s.AM; s.state.notesChoice = true;
  s.setHint = text => f.result.flashes.push(text); s.applyNotesMode = () => {};
  s.PHASE_LABEL = {};
  s.WWContentLocale = require('../../web/shared/content-locale');
  s.closeModal = () => { f.result.options?.onTeardown?.(); f.result.closed++; };
  s.openModal = (body, opts) => {
    f.result.modal = body; f.result.modalOptions = opts; f.result.options = opts;
    f.result.body = body.children.find(child => child.classList.contains('note-editor-body'));
    f.result.foot = body.children.at(-1);
    return body;
  };
  vm.runInContext('let privateNotesUI = null; let privateNotesChildHost = null;\n' +
    ['getPrivateNotesUI', 'openTagModal', 'initAnnotations', 'seatTagSummary', 'renderNotesList', 'openNoteTranslation', 'noteDisplayText'].map(impl).join('\n'), s);
  const start = source.indexOf('state.noteDraftHook = (() => {'), end = source.indexOf('\nfunction openTagModal', start);
  vm.runInContext(source.slice(start, end), s);
  s.saveAnnotations = (...args) => s.getPrivateNotesUI().save(...args);
  s.clearSeatAnnotation = (...args) => s.getPrivateNotesUI().clear(...args);
  f.open = seat => s.openTagModal(seat);
  return f;
}
module.exports = { desktopNotes };
