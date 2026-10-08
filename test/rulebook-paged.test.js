const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const Content = require('../web/shared/content-locale');
const Reference = require('../web/rulebook');

function createPagedDOM() {
  const nodes = [], listeners = new Map();
  let lang = 'zh-CN', focused;

  class Node {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attrs = {};
      this.style = {};
      this.dataset = {};
      this.classList = {
        _set: new Set(),
        add(...c) { c.forEach(x => this._set.add(x)); },
        remove(...c) { c.forEach(x => this._set.delete(x)); },
        contains(c) { return this._set.has(c); },
      };
      this.isConnected = true;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.offsetHeight = 48;
      this._text = '';
      nodes.push(this);
    }
    get textContent() { return this._text + this.children.map(c => c.textContent).join('\n'); }
    set textContent(value) { this._text = String(value); this.children = []; }
    set innerHTML(value) { this.children = []; this._text = ''; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    removeAttribute(key) { delete this.attrs[key]; }
    addEventListener(type, fn) { this[type] = fn; }
    removeEventListener(type) { delete this[type]; }
    getBoundingClientRect() { return { top: 0, bottom: 100, left: 0, right: 100 }; }
    scrollIntoView(options) { this.scrollCall = options; }
    querySelector(selector) {
      for (const c of this.children) {
        if (selector === '.rb-h' && c.className?.includes('rb-h')) return c;
        const found = c.querySelector?.(selector);
        if (found) return found;
      }
      return null;
    }
    focus() { focused = this; }
  }

  const document = {
    createElement: tag => new Node(tag),
    addEventListener(type, callback) { listeners.set(type, callback); },
  };

  const scope = {
    document,
    I18N: { getLocale: () => lang },
    WWContentLocale: Content,
    WWPresentation: { reducedMotion: () => false },
  };

  const code = fs.readFileSync(path.join(__dirname, '../web/rulebook.js'), 'utf8');
  vm.runInNewContext(code, scope);

  return {
    scope,
    host: new Node('main'),
    get focused() { return focused; },
    change(locale) {
      lang = locale;
      listeners.get('ww:languagechange')?.({ detail: { locale } });
    },
  };
}

test('paged novel reader mounts with header, body, pager bar and TOC overlay', () => {
  const d = createPagedDOM();
  const reader = d.scope.Rulebook.render(d.host, { mode: 'paged' });

  assert.ok(d.host.classList.contains('rb-paged-mode'), 'host must have rb-paged-mode class');
  assert.equal(typeof reader.showPage, 'function');
  assert.equal(typeof reader.nextChapter, 'function');
  assert.equal(typeof reader.prevChapter, 'function');
  assert.equal(typeof reader.openToc, 'function');
  assert.equal(typeof reader.closeToc, 'function');

  assert.equal(reader.currentPage(), 0, 'initial chapter should be 0');
});

test('paged novel reader flips chapters forward and backward with bound limits', () => {
  const d = createPagedDOM();
  const reader = d.scope.Rulebook.render(d.host, { mode: 'paged' });

  assert.equal(reader.currentPage(), 0);
  reader.prevChapter();
  assert.equal(reader.currentPage(), 0, 'cannot go before chapter 0');

  reader.nextChapter();
  assert.equal(reader.currentPage(), 1, 'nextChapter goes to chapter 1');

  reader.nextChapter();
  assert.equal(reader.currentPage(), 2, 'nextChapter goes to chapter 2');

  reader.prevChapter();
  assert.equal(reader.currentPage(), 1, 'prevChapter goes back to chapter 1');

  reader.showPage(7);
  assert.equal(reader.currentPage(), 7, 'direct showPage to chapter 7');
  reader.nextChapter();
  assert.equal(reader.currentPage(), 7, 'cannot go beyond last chapter');
});

test('paged novel reader with effective rules displays 自定义规则 in Chinese and Setup draft rules in English', () => {
  const d = createPagedDOM();
  const rules = { crowVoteBonus: 1 };
  const reader = d.scope.Rulebook.render(d.host, {
    mode: 'paged',
    effective: { active: false, rules, meta: [], roles: {} },
  });

  assert.equal(reader.currentPage(), 0, 'page 0 is effective card when effective rules present');
  assert.ok(d.host.textContent.includes('自定义规则'), 'Chinese copy must be 自定义规则, not 草稿规则');
  assert.ok(d.host.textContent.includes('这是自定义规则'), 'Chinese hint must be 这是自定义规则');

  d.change('en-US');
  assert.ok(d.host.textContent.includes('Setup draft rules'), 'English copy must be Setup draft rules');
  assert.ok(!d.host.textContent.includes('自定义规则'), 'English should not contain Chinese');

  reader.dispose();
});
