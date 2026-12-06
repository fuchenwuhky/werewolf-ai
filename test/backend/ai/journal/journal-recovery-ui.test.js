'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const L = require('../../../../web/shared/game-locale');
const I18N = require('../../../../web/i18n');

for (const locale of ['zh-CN', 'en-US']) test(`journal notices distinguish storage/compatibility from provider permissions in ${locale}`, () => {
  for (const code of ['JOURNAL_LEGACY_UNVERIFIED', 'JOURNAL_CORRUPT', 'JOURNAL_HISTORY_CONFLICT', 'JOURNAL_STORAGE_UNAVAILABLE']) {
    const notice = L.pauseNotice({ code, kind: 'storage' }, locale);
    assert.equal(notice.storage, true); assert.equal(notice.actionKey, 'game.retryRecovery');
    assert.notEqual(notice.title, L.t(locale, 'game.permission')); assert.ok(notice.hint);
    if (locale === 'en-US') assert.doesNotMatch(notice.title + notice.hint, /\p{Script=Han}/u);
    const text = L.event({}, { type: 'game_paused', data: { code, kind: 'storage' } }, 'en-US');
    assert.doesNotMatch(text, /permission restriction/); assert.doesNotMatch(text, /\p{Script=Han}/u);
  }
  const quota = L.pauseNotice({kind:'quota'}, locale); assert.equal(quota.actionKey, 'resume.continue');
  assert.equal(quota.title, L.t(locale, 'game.quota')); assert.equal(quota.hint, L.t(locale, 'game.quotaHint'));
});

for (const file of ['web/m/m.js', 'web/app.js']) test(`${file} hides paused action controls without erasing a player's draft`, () => {
  const src=fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file),'utf8');
  const fn=/function updateActionbar\(v\) \{[\s\S]*?\n}/.exec(src)[0];
  const nodes=new Map(),node=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'PRESERVED_DRAFT',hidden:false,dataset:{}});return nodes.get(id);};
  const scope={$:node,I18N:{t:key=>L.t('en-US',key)},actionState:{needTarget:true,candidates:[2]}};
  vm.createContext(scope);vm.runInContext(fn,scope);
  scope.updateActionbar({paused:{code:'JOURNAL_STORAGE_UNAVAILABLE'}});
  const controls=file.includes('/m/')?['#m-dialog','#m-keys']:['#action-controls'];
  for(const id of controls){assert.equal(node(id).hidden,true);assert.equal(node(id).innerHTML,'PRESERVED_DRAFT');}
  assert.equal(node(file.includes('/m/')?'#m-pending-hint':'#pending-hint').textContent,L.t('en-US','game.pausedHint'));
});

for (const file of ['web/m/m.js', 'web/app.js']) test(`${file} renders a genuine localized paused banner and binds only explicit recheck/end actions`, () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '.', file), 'utf8');
  const fn = /function updatePausedBanner\(v\) \{[\s\S]*?\n}/.exec(src)[0];
  for (const locale of ['zh-CN', 'en-US']) {
    const nodes = new Map(), node = id => {
      if (!nodes.has(id)) nodes.set(id, {dataset:{},innerHTML:'',hidden:true,setAttribute(){},classList:{add(){},remove(){},contains(){return true;}},addEventListener(type, handler){this[type]=handler;}});
      return nodes.get(id);
    };
    const i18n = {t(key,vars){let text=I18N.DICT[locale]?.[key] || key; for(const [k,v] of Object.entries(vars||{}))text=text.replaceAll(`{${k}}`,String(v));return text;},getLocale:()=>locale,displayText:String};
    const scope = {$:node,state:{},I18N:i18n,window:{WWGameLocale:L},escapeHtml:String,icoLabel:(_icon,label)=>label,resumePausedGame(){},terminateGame(){}};
    vm.createContext(scope);vm.runInContext(fn,scope);
    scope.updatePausedBanner({paused:{kind:'storage',code:'JOURNAL_LEGACY_UNVERIFIED',message:'Recovery is paused.'}});
    const banner=node(file.includes('/m/')?'#m-paused-banner':'#paused-banner').innerHTML;
    assert.ok(banner.includes(L.t(locale,'game.legacyTitle')));assert.ok(banner.includes(L.t(locale,'game.retryRecovery')));
    assert.ok(banner.includes(L.t(locale,'game.legacyHint')));assert.ok(!banner.includes(i18n.t('game.checkQuota')));
    assert.ok([...nodes.values()].filter(n=>n.click).length===2);
    if(locale==='en-US')assert.doesNotMatch(banner,/\p{Script=Han}/u);
  }
});
