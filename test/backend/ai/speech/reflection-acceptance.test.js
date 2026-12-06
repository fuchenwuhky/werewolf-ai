'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Game } = require('../../../../src/engine/game/game');
const { Agent } = require('../../../../src/ai/agent/agent');
const llm = require('../../../../src/ai/gateway/llm/llm');
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const answer = { content: JSON.stringify({ summary: 'Seat 3 made an unverified claim. I have no additional check result.', suspicion: { 3: 50 } }), usage: { promptTokens: 10, completionTokens: 20 } };
function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
function fixture(t) {
  const g = new Game({ id:'reflection-acceptance', seed:3, contentLocale:'en-US', logger, stepPauseMs:0,
    board:{wolf:1,seer:1,villager:2}, players:Array.from({length:4},(_,i)=>({name:`Guest ${i+1}`})) });
  g.deal(); g.player(2).role='seer'; g.started=true; g.day=2; g.phase='speech';
  g.emit('speech',{actor:3,data:{context:'day',text:'I suspect Seat 4, but I have not checked them.'}});
  const writes=[], commits=[], journal={lookup(){return null;},record(...args){writes.push(args);},commit(...args){commits.push(args);}};
  const agent=new Agent(g.player(2),g,{apiKey:'',baseUrl:'http://127.0.0.1:1/v1',model:'offline-fixture',digestMinEvents:0,contextBudget:20000},logger,null,journal);
  g._agents.set(2,agent); agent.digests.set(1,'KEEP_OLD_SUMMARY');agent._lightDays=[1];agent.suspicion={3:10};
  const before={digests:[...agent.digests],lightDays:[...agent._lightDays],suspicion:{...agent.suspicion},compressions:agent.compressions};
  const reply=deferred(),started=deferred(),previous=llm.chatCompletion;let calls=0,pauseCalls=0;
  llm.chatCompletion=async(_cfg,_messages,opts)=>{calls++;started.resolve(opts);return reply.promise;};
  const oldPause=g.pause.bind(g);g.pause=info=>{pauseCalls++;return oldPause(info);};
  let work;
  t.after(async()=>{reply.resolve(answer);await work?.catch(()=>{});llm.chatCompletion=previous;});
  return {g,agent,before,reply,started,writes,commits,start(){work=agent.scheduleReflection(2);return work;},calls:()=>calls,pauseCalls:()=>pauseCalls};
}
function unchanged(f) {
  assert.deepEqual([...f.agent.digests],f.before.digests);
  assert.deepEqual(f.agent._lightDays,f.before.lightDays);
  assert.deepEqual(f.agent.suspicion,f.before.suspicion);
  assert.equal(f.agent.compressions,f.before.compressions);
  assert.equal(f.writes.length,0);assert.equal(f.commits.length,0);
}
test('manual termination releases an uncooperative reflection wait and leaves original memory intact',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;
  f.g.terminate('fixture stop');
  const state=await Promise.race([work.then(()=> 'settled'),new Promise(r=>setImmediate(()=>r('still waiting')))]);
  assert.equal(state,'settled');unchanged(f);assert.equal(f.agent._reflecting.size,0);assert.equal(f.pauseCalls(),0);
  f.reply.resolve(answer);await Promise.resolve();await Promise.resolve();unchanged(f);assert.equal(f.calls(),1);
});
test('natural completion rejects a late reflection without journal or belief changes',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;f.g.finish();f.reply.resolve(answer);await work;
  unchanged(f);assert.equal(f.agent._reflecting.size,0);assert.equal(f.g.memory,null);assert.equal(f.pauseCalls(),0);
});
test('a seat that dies during reflection preserves its pre-death summary and beliefs',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;f.g.player(2).alive=false;f.reply.resolve(answer);await work;
  unchanged(f);assert.equal(f.agent._reflecting.size,0);assert.equal(f.calls(),1);
});
test('a late fatal provider rejection cannot re-pause a terminated match',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;f.g.terminate('fixture stop');
  const error=Object.assign(new Error('fixture authentication'),{fatal:true,code:'LLM_AUTH',kind:'auth'});f.reply.reject(error);
  await work;unchanged(f);assert.equal(f.pauseCalls(),0);assert.equal(f.g.paused,null);
});
test('coalescing days does not delete the prior summary while the provider is pending',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;unchanged(f);
  assert.equal(f.agent.scheduleReflection(2),work);assert.equal(f.calls(),1);
  f.reply.resolve(answer);assert.equal(await work,JSON.parse(answer.content).summary);
  assert.equal(f.agent.digests.has(1),false);assert.deepEqual([...f.agent.digests.keys()],[2]);assert.equal(f.agent.suspicion[3],50);
  assert.deepEqual(f.agent._lightDays,[]);assert.equal(f.writes.length,1);assert.equal(f.commits.length,1);
});
test('ordinary reflection failure keeps older low-information summaries and uses only current-day factual fallback',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;f.reply.reject(new Error('fixture network'));const result=await work;
  assert.match(result,/factual fallback/);assert.equal(f.agent.digests.get(1),'KEEP_OLD_SUMMARY');assert.equal(f.agent.digests.get(2),result);
  assert.deepEqual(f.agent._lightDays,[1]);assert.deepEqual(f.agent.suspicion,{3:10});assert.equal(f.writes.length,0);assert.equal(f.commits.length,0);assert.equal(f.calls(),1);
});
test('active fatal failure still pauses once and preserves memory for recovery',async t=>{
  const f=fixture(t),work=f.start();await f.started.promise;f.reply.reject(Object.assign(new Error('fixture quota'),{fatal:true,code:'LLM_QUOTA',kind:'quota'}));
  await assert.rejects(work,{code:'LLM_QUOTA'});unchanged(f);assert.equal(f.pauseCalls(),1);assert.equal(f.g.paused.code,'LLM_QUOTA');
});
test('direct reflection after termination does not call a provider or change any memory',async t=>{
  const f=fixture(t);f.g.terminate('fixture stop');f.reply.resolve(answer);const text=await f.agent._reflectDay(2);
  assert.equal(text,null);unchanged(f);assert.equal(f.calls(),0);assert.equal(f.agent.scheduleReflection(2),null);
});
test('a journal acceptance failure preserves prior memory and pauses rather than applying a half-merge',async t=>{
  const f=fixture(t);f.agent.journal.commit=()=>{throw Object.assign(new Error('fixture journal'),{fatal:true,local:true,kind:'storage',code:'JOURNAL_STORAGE_UNAVAILABLE'});};
  const work=f.start();await f.started.promise;f.reply.resolve(answer);await assert.rejects(work,{code:'JOURNAL_STORAGE_UNAVAILABLE'});
  assert.deepEqual([...f.agent.digests],f.before.digests);assert.deepEqual(f.agent._lightDays,f.before.lightDays);assert.deepEqual(f.agent.suspicion,f.before.suspicion);
  assert.equal(f.agent.compressions,0);assert.equal(f.writes.length,1);assert.equal(f.pauseCalls(),1);assert.equal(f.agent._reflecting.size,0);
});
test('a compatible reflection journal hit still merges once without a replacement provider call',async t=>{
  const f=fixture(t);f.agent.journal.lookup=()=>({payload:{content:answer.content},usage:answer.usage});
  const work=f.start();assert.equal(await work,JSON.parse(answer.content).summary);assert.equal(f.calls(),0);assert.equal(f.writes.length,0);assert.equal(f.commits.length,1);
  assert.deepEqual([...f.agent.digests.keys()],[2]);assert.equal(f.agent.suspicion[3],50);assert.equal(f.agent.compressions,0);assert.equal(f.g.llmStats.journalHits,1);
});
