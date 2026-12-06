'use strict';
// Run actual mobile functions and actual i18n bindings. This is not layout evidence.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Model = require('../../web/shared/annotations-model');
const Content = require('../../web/shared/content-locale');
const GameLocale = require('../../web/shared/game-locale');
const { ROLES } = require('../../src/engine/rules/roles');
const source = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'm', 'm.js'), 'utf8');
const impl = name => new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[^\\n]*}\\r?\\n`).exec(source)?.[0]
  || new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(source)?.[0]
  || (() => { throw Error(`Missing actual function ${name}`); })();
function storage() {
  const values = new Map();
  return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key), values };
}

function mobileNotes(options = {}) {
  const nodes = [], listeners = new Map(), result = { closed: 0, confirms: 0, options: null, flashes: [], updates: 0 };
  let scope;
  function el(tag, cls, html = '') {
    const classes = new Set((cls || '').split(/\s+/).filter(Boolean));
    const node = { tag, tagName: tag.toUpperCase(), cls, html, style: {}, dataset: {}, attrs: {}, children: [], handlers: {}, isConnected: true,
      classList: { add: (...xs) => xs.forEach(x => classes.add(x)), remove: x => classes.delete(x), contains: x => classes.has(x), toggle: x => classes.has(x) ? classes.delete(x) : classes.add(x) },
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(type, fn) { this.handlers[type] = fn; }, appendChild(child) {
        if (child.nodeType === 11) { this.children.push(...child.children); child.children = []; }
        else this.children.push(child); return child;
      }, append(...children) { children.forEach(child => this.appendChild(child)); },
      replaceChildren(...children) { this.children = children; },
      querySelectorAll(selector) { const tags = selector.split(','); return this.children.flatMap(child => [child, ...child.querySelectorAll(selector)]).filter(n => tags.includes(n.tag)); },
      click() { if (!this.disabled) return this.handlers.click?.(); }, focus() { scope.document.activeElement = this; },
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    };
    Object.defineProperty(node, 'textContent', { get() { return this.html || ''; }, set(value) { this.html = String(value); this.children = []; } });
    nodes.push(node); return node;
  }
  const listBox = el('div');
  const markClosed = () => { if (result.options?.onTeardown) result.options.onTeardown(); result.closed++; };
  scope = { console, AbortController, navigator: { language: options.locale || 'zh-CN' }, localStorage: storage(), sessionStorage: storage(),
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    document: { readyState: 'loading', documentElement: {}, activeElement: null,
      createDocumentFragment: () => ({ nodeType: 11, children: [], get firstChild() { return this.children[0]; }, appendChild(child) { this.children.push(child); return child; } }),
      getElementById: id => nodes.find(n => n.id === id) || null,
      querySelectorAll: selector => nodes.filter(n => n.isConnected && n.getAttribute(selector.slice(1, -1)) !== null),
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); }, dispatchEvent(event) { for (const fn of listeners.get(event.type) || []) fn(event); },
    },
    state: { game: { gameId: 'notes-A', playerToken: 'token-A', ownerProfileId: 'owner-A' }, tags: {},
      view: { board: { wolf: 1, seer: 1 }, players: [{ seat: 2, name: '测试座位', alive: true }], day: 1, phase: 'night' },
      anno: { gameId: 'notes-A', seats: options.seats || {}, rev: 0, available: true, loaded: true }, meta: { roles: ROLES } },
    WWGameLocale: GameLocale, WWStatsBucket: require('../../web/shared/stats-bucket'), WWAnnotationsModel: Model, WWIcons: { mount() {} },
    el, elText: el, $: selector => selector === '#m-notes-list' ? listBox : null,
    AM: () => Model, possibleRolesFor: () => ['wolf'],
    roleInfo: id => ({ ...ROLES[id], name: Content.roleName(id, ROLES[id], scope.I18N.getLocale()) }),
    confirm: () => { result.confirms++; return options.confirmResult === true; },
    flash: text => result.flashes.push(text), updateSeats: () => { result.updates++; },
    closeSheet: markClosed, closeModalTop: () => { result.modalClosed = true; }, closeModalDom() {},
    openSheet: (_title, body, foot, opts) => { result.options = opts; result.body = body; result.foot = foot; },
    openModal: (body, opts) => { result.modal = body; result.modalOptions = opts; },
    api: options.api || (async () => { throw Object.assign(Error('offline'), { status: 503 }); }), encodeURIComponent,
  };
  scope.window = scope;
  vm.createContext(scope);
  for (const file of ['shared/locale-state.js', 'i18n.js', 'shared/game-draft.js', 'shared/draft-store.js', 'shared/public-history-ui.js', 'shared/private-notes-ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'web', file), 'utf8'), scope);
  }
  const hookStart = source.indexOf('state.noteDraftHook = (() => {');
  vm.runInContext(source.slice(hookStart, source.indexOf('\nfunction openTagModal', hookStart)), scope);
  const functions = ['getPrivateNotesUIM', 'noteDisplayTextM', 'openNoteTranslationM', 'undoAnnotationM', 'seatTagSummary', 'renderNotesListM', 'initAnnotations', 'openTagModal'];
  vm.runInContext('let privateNotesUIM = null;\n' + functions.map(impl).join('\n'), scope);
  scope.ln = (tag, cls, key, vars) => scope.I18N.bind(el(tag, cls), key, vars);
  scope.lb = (cls, key, icon, vars) => scope.I18N.bind(scope.ln('button', cls, key, vars), key, vars, 'aria-label');
  // Invoke shared production behavior directly for moved functions, rather than retain unused frontend wrappers for tests.
  for (const [name, method] of Object.entries({ annotationContextM: 'context', noteSeatEqualM: 'seatEqual', noteErrorM: 'noteError',
    saveAnnotations: 'save', clearSeatAnnotation: 'clear', acknowledgeLegacyAnnotationM: 'acknowledgeLegacy',
    openLegacyTagModal: 'openLegacyEditor', openLegacyPendingPrompt: 'openLegacyPending' })) scope[name] = (...args) => scope.getPrivateNotesUIM()[method](...args);
  scope.saveTags = () => scope.WWGameDraft.writeTags(scope.localStorage, 'mww_tags_', scope.state.game.gameId, scope.state.tags);
  scope.I18N.setLang(options.locale || 'zh-CN');
  if (options.save) scope.saveAnnotations = options.save;
  return { nodes, result, scope, state: scope.state, listBox, open: seat => scope.openTagModal(seat), label: key => nodes.find(n => n.attrs['data-i18n'] === key),
    setLocale: locale => scope.I18N.setLang(locale), input(tag, value) { const node = nodes.find(n => n.tag === tag); node.value = value; node.handlers.input(); result.body?.handlers.input?.(); return node; } };
}
module.exports = { mobileNotes, impl };
