'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const Locale = require('../../../web/shared/locale-state'), Player = require('../../../web/shared/audio-player'), I18N = require('../../../web/i18n');
function fixture({ enabled = false, save = async () => ({ status: 'saved' }) } = {}) {
  let active = { id: 'A', preferences: { ...Locale.DEFAULT_PREFS, audioEnabled: enabled } }, language = 'en-US';
  const nodes = [], listeners = new Map();
  function node(tag) {
    const n = { tagName: tag, children: [], dataset: {}, handlers: {}, textContent: '', attributes: {},
      append(...values) { for (const v of values) { this.children.push(v); v.parent = this; } }, appendChild(v) { this.append(v); },
      setAttribute(k,v) { this.attributes[k]=v; }, addEventListener(k,v) { this.handlers[k]=v; },
      querySelectorAll(selector) { const all = this.children.flatMap(c => [c, ...c.querySelectorAll('*')]); return selector === '*' ? all : all.filter(c => selector === '[data-audio-key]' ? c.dataset.audioKey : selector === '[data-audio-amount]' ? c.dataset.audioAmount : false); },
      querySelector(selector) { return this.querySelectorAll('*').find(n => selector === '.ww-audio-panel' && n.className === 'ww-audio-panel') || null; },
      get isConnected() { return this.attached || this.parent?.isConnected || false; },
    }; nodes.push(n); return n;
  }
  const scope = { AbortController, Promise, setTimeout: () => 1, clearTimeout() {},
    document: { createElement: node, addEventListener(type,fn) { listeners.set(type,fn); } },
    addEventListener() {}, fetch: async () => ({ ok: true, json: async () => ({ schemaVersion:1, packVersion:'judge-core-1', assets:[] }) }),
    WWLocaleState: Locale, WWAudioPlayer: { ...Player, create: opts => Player.create({ ...opts, transport: { unlock: async () => {}, load: async () => {}, play() {} } }) },
  }; scope.window = scope; vm.createContext(scope); vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'web', 'shared', 'audio-ui.js'), 'utf8'), scope);
  const i18n = { lookup: I18N.lookup, t: (key, args) => (I18N.lookup(key,language) || '').replace(/\{(\w+)\}/g,(_,k)=>args?.[k]??''), getLocale: () => language,
    bind(n,key) { n.textContent = I18N.lookup(key,language); } };
  const ui = scope.WWAudioUI.create({ I18N:i18n, profile: () => active, context: () => ({ gameId:'G', viewer:'player:1' }), save });
  return { ui, nodes, node, async flush() { for(let i=0;i<12;i++) await Promise.resolve(); }, setProfile(p) { active=p; ui.refresh(); }, setLanguage(v) { language=v; listeners.get('ww:languagechange')(); } };
}
test('detached game-menu panel initializes captions, saved checkbox and disabled controls before openModal', async () => {
  for (const enabled of [false,true]) {
    const f=fixture({enabled}), host=f.node('div'); f.ui.mount(host,false); await f.flush();
    const checkbox=f.nodes.find(n=>n.dataset.audioKey==='audioEnabled'); assert.equal(checkbox.checked,enabled);
    assert.ok(f.nodes.some(n=>n.textContent?.includes('not been imported')));
    const preview=f.nodes.find(n=>n.textContent==='Preview judge voice'); assert.equal(preview.disabled,true);
    assert.equal(f.nodes.find(n=>n.textContent==='Pause narration').disabled,true);
    host.attached=true; f.ui.refresh(); assert.equal(checkbox.checked,enabled);
    assert.equal(f.nodes.find(n=>n.textContent==='Enable playback').disabled,!enabled);
  }
});
test('English mode locks narration to English and missing assets keep only English captions', async () => {
  const f=fixture({enabled:true}), host=f.node('div'); host.attached=true; f.ui.mount(host); await f.flush();
  const language=f.nodes.find(n=>n.dataset.audioKey==='audioLocale'); assert.equal(language.value,'en-US'); assert.equal(language.disabled,true);
  f.ui.player.enqueue('night-open'); const subtitle=f.nodes.find(n=>n.className==='ww-audio-subtitle'); assert.equal(subtitle.textContent,'Night has fallen. Please close your eyes.');
  f.setLanguage('zh-CN'); assert.equal(language.disabled,false); assert.equal(subtitle.textContent,'');
});
test('late failed preference save cannot repaint a different profile or keep optimistic audio enabled', async () => {
  let resolve; const f=fixture({save:()=>new Promise(done=>{resolve=done;})}), host=f.node('div'); host.attached=true; f.ui.mount(host); await f.flush();
  const checkbox=f.nodes.find(n=>n.dataset.audioKey==='audioEnabled'); checkbox.checked=true; checkbox.handlers.change();
  f.setProfile({id:'B',preferences:{...Locale.DEFAULT_PREFS}}); resolve({status:'error',current:false}); await f.flush();
  assert.equal(checkbox.checked,false); assert.equal(f.ui.player.snapshot().enabled,false);
});
