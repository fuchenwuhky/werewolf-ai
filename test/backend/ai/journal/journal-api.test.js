'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http');
const { Api }=require('../../../../src/api'),{ Game }=require('../../../../src/engine/game/game'),J=require('../../../../src/ai/context/journal');
const { makeDataDir, savesOf, terminateApi }=require('../../../helpers/helpers-tmpdir');
const log={debug(){},info(){},warn(){},error(){},openGameLog(){},closeGameLog(){}};
async function fixture(t){
  const dataDir=makeDataDir('journal-api');let api,server;
  t.after(async()=>{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}if(api){clearInterval(api._saveTimer);clearInterval(api._streamTimer);}await terminateApi(api,dataDir);});
  api=new Api({config:{get:()=>({apiKey:'',journal:true}),save(){}},logger:log,saveDir:savesOf(dataDir)});await api._profileMigrationReady;
  const g=new Game({id:'journal-api-fixture',board:{wolf:1,seer:1,villager:2},players:Array.from({length:4},(_,i)=>({name:`P${i+1}`})),logger:log,seed:8,stepPauseMs:0});
  g.deal();g.started=true;g.day=1;g.phase='speech';g.markAnchor('speech');g.pause({kind:'storage',code:'JOURNAL_STORAGE_UNAVAILABLE',message:'Fixture storage failure.'});
  const entry={game:g,mock:true,tokens:{god:'fixture-god'},running:false,ownerProfileId:api.defaultProfileId};api.games.set(g.id,entry);
  server=http.createServer((req,res)=>{const u=new URL(req.url,'http://127.0.0.1');api.handle(req,res,u.pathname,u.searchParams);});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const call=async(token='fixture-god')=>{const res=await fetch(`http://127.0.0.1:${server.address().port}/api/games/${g.id}/resume`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});return {status:res.status,body:await res.json()};};
  return {api,g,entry,call};
}
test('real HTTP recheck reloads repaired journal data, with authorization before the reload and no provider dispatch',async t=>{
  const f=await fixture(t),c=J.contractOf(f.g,'fixture');f.api.journal.record(f.g.id,'probe',{payload:{target:2},compatibility:c});
  new J.DecisionJournal(f.api.journalDir).record(f.g.id,'probe',{payload:{target:3},compatibility:c});
  assert.equal(f.api.journal.lookup(f.g.id,'probe','fixture',c).payload.target,2,'old memory cache reproduces the stale-read precondition');
  let drove=0;t.mock.method(f.api,'_drive',()=>{drove++;assert.equal(f.api.journal.lookup(f.g.id,'probe','fixture',c).payload.target,3);});
  assert.equal((await f.call('wrong-token')).status,403);assert.equal(drove,0);
  assert.equal(f.api.journal.lookup(f.g.id,'probe','fixture',c).payload.target,2,'unauthorized requests may not clear the cache');
  assert.equal((await f.call()).status,200);assert.equal(drove,1);
});
test('real HTTP failed paid-work flush returns 503 and preserves the original paused entry and dirty replies',async t=>{
  const f=await fixture(t);f.api.journal.io={...fs,fsyncSync(){throw Error('fixture disk failure');}};
  f.api.journal.record(f.g.id,'paid',{payload:{target:2},compatibility:J.contractOf(f.g,'fixture'),usage:{promptTokens:10,completionTokens:5}});
  assert.equal(f.api.journal.dirty.size,1);t.mock.method(f.api,'_drive',()=>assert.fail('storage failure may not drive a replacement game'));
  const res=await f.call();assert.equal(res.status,503);assert.equal(res.body.code,'JOURNAL_STORAGE_UNAVAILABLE');
  assert.equal(f.api.games.get(f.g.id),f.entry);assert.ok(f.g.paused);assert.equal(f.api.journal.dirty.size,1);
  assert.equal(f.api.journal.cache.get(f.g.id).get('paid').payload.target,2);
});
