'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const J = require('../../../../src/ai/context/journal');
const { Game } = require('../../../../src/engine/game/game');
const { Agent } = require('../../../../src/ai/agent/agent');
const { _internals } = require('../../../../src/engine/phases/flow');
const llm = require('../../../../src/ai/gateway/llm/llm');
const { makeDataDir, cleanupAfter } = require('../../../helpers/helpers-tmpdir');
const log = { debug() {}, info() {}, warn() {}, error() {} };
const req = { task:'vote', candidates:[2,3], allowNone:true };
const result = (payload, reasoning = '') => ({ content:JSON.stringify(payload), reasoning, usage:{promptTokens:10,cachedTokens:0,completionTokens:5} });
function fixture(t, locale = 'en-US', io = fs) {
  const dir=cleanupAfter(t,makeDataDir('journal-acceptance')), store=new J.DecisionJournal(path.join(dir,'journal'),{io});
  const factory=(player,game)=>new Agent(player,game,{contextBudget:12000,apiKey:'TEST-NOT-SENT',baseUrl:'http://fixture.invalid',model:'fixture'},log,null,store);
  const g=new Game({id:'sealed-fixture',board:{wolf:1,seer:1,villager:2},players:Array.from({length:4},(_,i)=>({name:`P${i+1}`})),seed:8,logger:log,agentFactory:factory,contentLocale:locale,stepPauseMs:0});
  g.deal(); g.day=1; g.phase='vote';
  const anchor=g.markAnchor('vote');
  const restore=()=>Game.fromJSON(structuredClone(anchor),{logger:log,agentFactory:factory});
  return {dir,store,g,anchor,restore,factory};
}
const signature = game => game.events;

test('pending replies require exact prompt/schema/rules/locale/snapshot contracts, not just a stable key',t=>{
  const f=fixture(t), c=J.contractOf(f.g,'old',{type:'object'},{visible:[1,2]});
  f.store.record(f.g.id,'candidate',{payload:{target:2},promptHash:'old',compatibility:c});
  assert.equal(f.store.lookup(f.g.id,'candidate','old',c).payload.target,2);
  for(const key of ['version','promptHash','schemaHash','snapshotHash','contentLocale','rulesetId','rulesetVersion','rulesDigest']) {
    assert.equal(f.store.lookup(f.g.id,'candidate','old',{...c,[key]:'changed'}),null,key);
  }
  assert.equal(f.store.size(f.g.id),1,'incompatible candidates are not deleted or mislabeled accepted');
  assert.equal(f.store.stats.incompatible,8);
});

test('sealed normalized actions ignore prompt upgrades, replay private trace, and preserve exact text',async t=>{
  const f=fixture(t); let calls=0;
  t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({text:'  I need recorded evidence.  ',intent:'question',evidenceIds:[]},'PRIVATE_REASONING_SENTINEL');});
  const speech={task:'speech',canExplode:false};
  const value=await _internals.askValidated(f.g,1,speech); assert.equal(value.text,'I need recorded evidence.');
  const restored=f.restore(); restored.agentFor(1).messages[0].content='NEW_PROMPT_VERSION';
  const validator=_internals.TASK_VALIDATORS.speech;
  t.mock.method(_internals.TASK_VALIDATORS,'speech',()=>({ok:false,error:'NEW_STRICT_VALIDATION'}));
  assert.deepEqual(await _internals.askValidated(restored,1,speech),value);
  assert.equal(calls,1); assert.deepEqual(signature(restored),signature(f.g));
  assert.equal(restored.visibleEvents(1,0).some(e=>JSON.stringify(e).includes('PRIVATE_REASONING_SENTINEL')),false);
  assert.equal(restored.visibleEvents('god',0).some(e=>JSON.stringify(e).includes('PRIVATE_REASONING_SENTINEL')),true);
  assert.equal(restored.agentFor(1).lastReasoning,'PRIVATE_REASONING_SENTINEL');
  assert.equal(typeof validator,'function');
});

test('accepted retry history reproduces thinking/reasoning/errors without paying for either attempt again',async t=>{
  const f=fixture(t);let calls=0;
  t.mock.method(llm,'chatCompletion',async()=>result({target:++calls===1?999:2},'reason-'+calls));
  const value=await _internals.askValidated(f.g,1,req); assert.deepEqual(value,{target:2}); assert.equal(calls,2);
  const restored=f.restore(); assert.deepEqual(await _internals.askValidated(restored,1,req),value);
  assert.equal(calls,2);assert.deepEqual(signature(restored),signature(f.g));
  assert.equal(restored.llmStats.journalSavedTokens,30);
});

test('transport failure then correction is sealed as one action, including its recorded diagnostic sequence',async t=>{
  const f=fixture(t);let calls=0;
  t.mock.method(llm,'chatCompletion',async()=>{if(++calls===1)throw Error('FIXTURE_TRANSPORT_FAILURE');return result({target:3});});
  const value=await _internals.askValidated(f.g,1,req);assert.equal(calls,2);
  const restored=f.restore();assert.deepEqual(await _internals.askValidated(restored,1,req),value);
  assert.equal(calls,2);assert.deepEqual(signature(restored),signature(f.g));
});

test('explicit rule fallback is history too; invalid candidates never become a valid action',async t=>{
  const f=fixture(t);let calls=0;
  t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:999});});
  const value=await _internals.askValidated(f.g,1,req,{fallback:()=>({target:0})});
  assert.deepEqual(value,{target:0,degraded:true});assert.equal(calls,2);
  const restored=f.restore();assert.deepEqual(await _internals.askValidated(restored,1,req,{fallback:()=>assert.fail('must replay fallback')}),value);
  assert.equal(calls,2);assert.deepEqual(signature(restored),signature(f.g));
});

test('crash after paid candidate but before acceptance reuses only an exact compatible candidate',async t=>{
  const f=fixture(t);let calls=0;const original=f.store.seal.bind(f.store);
  t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2},'candidate reasoning');});
  f.store.seal=()=>{throw J.failure();};
  await assert.rejects(_internals.askValidated(f.g,1,req),{code:'GAME_PAUSED'});assert.equal(calls,1);
  f.store.seal=original;
  const restored=f.restore();assert.deepEqual(await _internals.askValidated(restored,1,req),{target:2});
  assert.equal(calls,1,'unchanged candidate is revalidated rather than requested twice');
});

test('an interrupted candidate with changed prompt is not mistaken for accepted history',async t=>{
  const f=fixture(t);let calls=0;const original=f.store.seal.bind(f.store);
  t.mock.method(llm,'chatCompletion',async()=>result({target:++calls===1?2:3}));
  f.store.seal=()=>{throw J.failure();};await assert.rejects(_internals.askValidated(f.g,1,req),{code:'GAME_PAUSED'});
  f.store.seal=original;const restored=f.restore();restored.agentFor(1).messages[0].content+=' CHANGED_PROMPT';
  assert.deepEqual(await _internals.askValidated(restored,1,req),{target:3});assert.equal(calls,2);
  assert.ok(f.store.stats.incompatible>0);
});

test('legacy ambiguous reply pauses with no replacement request, no silent reuse and no deletion',async t=>{
  const f=fixture(t), k=J.keyOf({gameId:f.g.id,day:1,phase:'vote',seq:f.g.seq+1,seat:1,task:'vote',contentLocale:'en-US'});
  fs.mkdirSync(f.store.dir,{recursive:true});const bytes=JSON.stringify({k,ph:'OLD_PROMPT',payload:{target:2},t:1})+'\n';fs.writeFileSync(f.store.file(f.g.id),bytes);
  t.mock.method(llm,'chatCompletion',async()=>assert.fail('legacy uncertainty must not dispatch'));
  await assert.rejects(_internals.askValidated(f.g,1,req),{code:'GAME_PAUSED'});
  assert.equal(f.g.paused.code,'JOURNAL_LEGACY_UNVERIFIED');assert.doesNotMatch(f.g.paused.message,/[\u3400-\u9fff]/);
  assert.equal(fs.readFileSync(f.store.file(f.g.id),'utf8'),bytes);assert.equal(f.g.finished,false);
});

test('journal read failure pauses before a model request rather than treating unreadable history as a miss',async t=>{
  const f=fixture(t,'en-US',{...fs,readFileSync(){throw Object.assign(Error('denied'),{code:'EACCES'});}});
  t.mock.method(llm,'chatCompletion',async()=>assert.fail('unreadable history must not dispatch'));
  await assert.rejects(_internals.askValidated(f.g,1,req),{code:'GAME_PAUSED'});
  assert.equal(f.g.paused.code,'JOURNAL_STORAGE_UNAVAILABLE');
});

test('acceptance write/fsync failure blocks application and retains paid work for an in-process repair',async t=>{
  let broken=true,calls=0;const f=fixture(t,'en-US',{...fs,fsyncSync(fd){if(broken)throw Error('disk');return fs.fsyncSync(fd);}});
  t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2});});
  await assert.rejects(_internals.askValidated(f.g,1,req),{code:'GAME_PAUSED'});assert.equal(calls,1);assert.ok(f.store.dirty.size>0);
  broken=false;const restored=f.restore();assert.deepEqual(await _internals.askValidated(restored,1,req),{target:2});
  assert.equal(calls,1);assert.equal(f.store.dirty.size,0);
});

test('accepted actions and legacy potentially paid records are protected from automatic cache pruning',t=>{
  const f=fixture(t), c=J.contractOf(f.g,'old');
  f.store.record('accepted','a',{payload:{target:2},compatibility:c});f.store.commit('accepted','a');
  f.store.record('pending','p',{payload:{target:2},compatibility:c,disposable:true});
  fs.writeFileSync(f.store.file('legacy'),JSON.stringify({k:'l',payload:{target:2}})+'\n');
  const old=(Date.now()-30*86400000)/1000;for(const id of ['accepted','pending','legacy'])fs.utimesSync(f.store.file(id),old,old);
  const startup=new J.DecisionJournal(f.store.dir);
  assert.equal(startup.prune({maxFiles:0,maxAgeMs:1}),1);assert.equal(fs.existsSync(f.store.file('pending')),false);
  assert.equal(fs.existsSync(f.store.file('accepted')),true);assert.equal(fs.existsSync(f.store.file('legacy')),true);assert.equal(startup.stats.protected,2);
  assert.equal(startup.cache.size,0,'startup scan must not keep all archived private histories in memory');
});

test('decision ordinals survive an anchor and distinguish repeated tasks without depending on global seq',async t=>{
  const f=fixture(t);let calls=0;
  t.mock.method(llm,'chatCompletion',async()=>result({target:++calls===1?2:3}));
  await _internals.askValidated(f.g,1,req);const second=f.g.markAnchor('vote');
  const value=await _internals.askValidated(f.g,1,req);assert.equal(calls,2);
  const restored=Game.fromJSON(structuredClone(second),{logger:log,agentFactory:f.factory});
  restored.emit('ai_reasoning',{actor:4,visibleTo:'god',data:{text:'different noise timing'}});
  assert.deepEqual(await _internals.askValidated(restored,1,req),value);assert.equal(calls,2);
  assert.equal(restored._decisionCursors.get('1/vote/1/vote'),2);
});

test('parallel seats replay their own accepted actions even when completion order changes',async t=>{
  const f=fixture(t);let calls=0;
  t.mock.method(llm,'chatCompletion',async(_cfg,_messages,opts)=>{calls++;if(opts.meta.seat===1)await new Promise(r=>setTimeout(r,15));return result({target:opts.meta.seat===1?2:3},`private seat ${opts.meta.seat}`);});
  const values=await Promise.all([_internals.askValidated(f.g,1,req),_internals.askValidated(f.g,4,req)]);assert.equal(calls,2);
  const restored=f.restore();const again=await Promise.all([_internals.askValidated(restored,4,req),_internals.askValidated(restored,1,req)]);
  assert.deepEqual(again,[values[1],values[0]]);assert.equal(calls,2);
  const one=restored.visibleEvents(1,0);assert.equal(one.some(e=>JSON.stringify(e).includes('private seat 4')),false);
  assert.equal(restored.agentFor(1).lastSeq<=restored.seq,true);
});

test('request/rule/locale conflicts stop sealed replay instead of falling through to paid regeneration',async t=>{
  const f=fixture(t);let calls=0;t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2});});
  await _internals.askValidated(f.g,1,req);
  const restored=f.restore();await assert.rejects(_internals.askValidated(restored,1,{...req,candidates:[2]}),{code:'GAME_PAUSED'});
  assert.equal(restored.paused.code,'JOURNAL_HISTORY_CONFLICT');assert.equal(calls,1);
  const changed=f.restore();changed.rulesDigest='wrong';await assert.rejects(_internals.askValidated(changed,1,req),{code:'GAME_PAUSED'});assert.equal(calls,1);
});

test('complete accepted rows still replay after a truncated tail, but unknown decisions pause before dispatch',async t=>{
  const f=fixture(t);let calls=0;t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2});});
  await _internals.askValidated(f.g,1,req);
  fs.appendFileSync(f.store.file(f.g.id),'{"k":"truncated","payload":');
  f.store.forget(f.g.id);
  const restored=f.restore();assert.deepEqual(await _internals.askValidated(restored,1,req),{target:2});assert.equal(calls,1);
  await assert.rejects(_internals.askValidated(restored,4,req),{code:'GAME_PAUSED'});
  assert.equal(restored.paused.code,'JOURNAL_CORRUPT');assert.equal(calls,1);
  assert.equal(f.store.prune({maxFiles:0,maxAgeMs:0}),0,'damage must not trigger automatic history deletion');
});

test('syntactically valid disk damage cannot rewrite an accepted value or silently generate a replacement',async t=>{
  const f=fixture(t);let calls=0;t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2});});
  await _internals.askValidated(f.g,1,req);
  const rows=fs.readFileSync(f.store.file(f.g.id),'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const sealed=rows.find(e=>e.meta?.kind==='accepted');sealed.payload.target=3;
  fs.writeFileSync(f.store.file(f.g.id),rows.map(JSON.stringify).join('\n')+'\n');f.store.forget(f.g.id);
  const restored=f.restore();await assert.rejects(_internals.askValidated(restored,1,req),{code:'GAME_PAUSED'});
  assert.equal(restored.paused.code,'JOURNAL_HISTORY_CONFLICT');assert.equal(calls,1);
});

test('even a correctly encoded trace cannot replay another seat\'s private thinking',async t=>{
  const f=fixture(t);let calls=0;t.mock.method(llm,'chatCompletion',async()=>{calls++;return result({target:2});});
  await _internals.askValidated(f.g,1,req);
  const rows=fs.readFileSync(f.store.file(f.g.id),'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const sealed=rows.find(e=>e.meta?.kind==='accepted');sealed.meta.trace.find(e=>e.type==='ai_thinking').visibleTo=[4];
  const {integrity,...body}=sealed;sealed.integrity=J.digest(body);assert.ok(integrity);
  fs.writeFileSync(f.store.file(f.g.id),rows.map(JSON.stringify).join('\n')+'\n');f.store.forget(f.g.id);
  const restored=f.restore();await assert.rejects(_internals.askValidated(restored,1,req),{code:'GAME_PAUSED'});
  assert.equal(restored.paused.code,'JOURNAL_HISTORY_CONFLICT');assert.equal(calls,1);
  assert.equal(restored.events.some(e=>e.type==='ai_thinking'),false,'validate the entire trace before emitting any fragment');
});

test('an interrupted potentially paid reply with missing usage is never auto-pruned; unreadable files do not prevent startup',t=>{
  const f=fixture(t);f.store.record(f.g.id,'pending',{payload:{target:2},compatibility:J.contractOf(f.g,'old')});
  const old=(Date.now()-30*86400000)/1000;fs.utimesSync(f.store.file(f.g.id),old,old);
  assert.equal(f.store.prune({maxFiles:0,maxAgeMs:0}),0);assert.equal(fs.existsSync(f.store.file(f.g.id)),true);
  const unreadable=new J.DecisionJournal(f.store.dir,{io:{...fs,readFileSync(){throw Object.assign(Error('locked'),{code:'EACCES'});}}});
  assert.equal(unreadable.prune({maxFiles:0,maxAgeMs:0}),0);assert.equal(unreadable.stats.protected,1);
});

test('accepted auxiliary reflection and lessons survive prompt drift without another provider call',async t=>{
  const f=fixture(t);let calls=0;t.mock.method(llm,'chatCompletion',async()=>{calls++;return result(calls===1?{summary:'No public evidence yet.',suspicion:{2:20}}:{lessons:['Check the public timeline first.']});});
  const agent=f.g.agentFor(1);agent.digestMinEvents=0;await agent.scheduleReflection(1);f.g.finished=true;
  const lessons=await agent.generateLessons();assert.equal(calls,2);
  // This changes the actual lesson prompt, not merely the system prefix.
  agent.digests.set(1,'Updated prompt inputs must not replace paid, accepted lessons.');
  assert.deepEqual(await agent.generateLessons(),lessons);assert.equal(calls,2);
  f.g.finished=false;agent.digests.delete(1);agent.digestMinEvents=0;
  f.g.emit('system',{visibleTo:'all',text:'A different reflection prompt.'});
  assert.equal(await agent.scheduleReflection(1),'No public evidence yet.');assert.equal(calls,2);
});

test('a fatal background journal failure pauses the day boundary rather than quietly using a skeleton',async t=>{
  const f=fixture(t,'en-US',{...fs,readFileSync(){throw Object.assign(Error('denied'),{code:'EACCES'});}});
  const agent=f.g.agentFor(1);agent.digestMinEvents=0;
  t.mock.method(llm,'chatCompletion',async()=>assert.fail('no provider call permitted'));
  await assert.rejects(f.g.waitReflection(1),{code:'GAME_PAUSED'});
  assert.equal(f.g.paused.code,'JOURNAL_STORAGE_UNAVAILABLE');
});
