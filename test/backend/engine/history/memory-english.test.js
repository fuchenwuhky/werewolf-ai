'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const memory=require('../../../../src/ai/context/memory'),context=require('../../../../src/ai/context/context');
const {Game}=require('../../../../src/engine/game/game'),{Agent}=require('../../../../src/ai/agent/agent'),llm=require('../../../../src/ai/gateway/llm/llm');
const {estimateTokens}=require('../../../../src/ai/accounting/tokens');
const silent={debug(){},info(){},warn(){},error(){}};
function game(){
  const g=new Game({id:'english-memory',contentLocale:'en-US',board:{wolf:1,seer:1,villager:2},logger:silent,
    players:Array.from({length:4},(_,i)=>({name:`Player ${i+1}`}))});
  g.deal();g.player(1).role='seer';g.player(2).role='wolf';g.player(3).role='villager';g.player(4).role='villager';
  g.day=1;g.phase='speech';return g;
}
function digests(){return new Map(Array.from({length:6},(_,i)=>[i+1,
  '- Seat 2 claimed to be the Seer and voted against Seat 3; neither claim is verified.\n'
  +'- Player 4 discussed the quiet weather and the empty street. '.repeat(14)]));}

test('English retrieval recognizes explicit seats/lists and case-insensitive task words, not arbitrary numbers',()=>{
  assert.deepEqual([...memory.seatsIn('Seats 2 and 3, player #4, 1号. Day 8, score 7, 100 tokens.')].sort(),[1,2,3,4]);
  const hot=memory.relevanceOf({text:'SEAT 2 VOTED against Seat 3.'},{seats:new Set([2]),terms:['vote']});
  const cold=memory.relevanceOf({text:'Player 4 enjoyed the weather.'},{seats:new Set([2]),terms:['vote']});
  assert.equal(hot,1);assert.equal(cold,0);
});
test('English deaths, claims, ballots and private actions carry deterministic importance',()=>{
  const idle=memory.importanceOf('Player 4 enjoyed the weather.');
  for(const text of ['Seat 2 died after exile.','Seat 2 claimed Seer and reported a check.','Seat 3 voted against Seat 2.','I used the antidote to save Seat 3.'])
    assert.ok(memory.importanceOf(text).score>idle.score,text);
  assert.deepEqual(memory.importanceOf('Seat 2 died after exile.'),memory.importanceOf('Seat 2 died after exile.'));
});
test('English long summaries split only at whole sentences, retaining quotations, abbreviations and decimal values',()=>{
  const sentences=['Dr. Ash gave Seat 2 a score of 3.5; that score was a guess, not a check.',
    'Seat 2 claimed: "I checked Seat 3. He is good." Neither statement is verified.',
    'Player 4 asked a concrete question about the ballot and waited for an answer.'];
  const entries=memory.splitDigest(sentences.join(' '),1,{locale:'en-US',strictBudget:true});
  assert.ok(entries.length>1);
  assert.equal(entries.map(e=>e.text).join(' '),sentences.join(' '));
  assert.ok(entries.some(e=>e.text.includes('"I checked Seat 3. He is good."')));
  assert.ok(entries.some(e=>e.text.includes('Dr. Ash')));
  assert.ok(entries.some(e=>e.text.includes('3.5;')));
  assert.ok(entries.every(e=>/[.!?]["”]*$/.test(e.text)));
});
test('strict English memory keeps relevant complete entries with an English omission notice and exact accounting',()=>{
  const source=digests(),options={locale:'en-US',nowDay:8,query:{seats:new Set([2]),terms:['vote']},budgetTokens:180,strictBudget:true};
  const selected=memory.selectMemory(source,options);
  assert.ok(selected.retrieved);assert.ok(selected.kept>0&&selected.omitted>0);assert.equal(selected.kept+selected.omitted,selected.total);
  assert.ok(selected.tokens<=180);assert.match(selected.text,/Seat 2 claimed/);assert.doesNotMatch(selected.text,/\p{Script=Han}/u);
  assert.match(selected.text,/kept \d+ of \d+/);
  assert.equal(selected.text,memory.selectMemory(new Map(source),options).text);
  assert.deepEqual([...source], [...digests()],'selection does not change stored summaries');
});
test('a single overlong English sentence is omitted, not cut into misleading words or forced over budget',()=>{
  const original='Seat 2 '+ 'said nothing certain '.repeat(100)+'and did not claim a check.';
  const entries=memory.splitDigest(original,1,{locale:'en-US',strictBudget:true});
  assert.equal(entries.length,1);assert.equal(entries[0].text,original);
  const selected=memory.selectMemory(new Map([[1,original]]),{locale:'en-US',nowDay:2,budgetTokens:100,strictBudget:true});
  assert.equal(selected.kept,0);assert.equal(selected.omitted,1);assert.ok(selected.tokens<=100);assert.equal(selected.noFit,true);
});
test('English summaries that fit retain every complete statement without changing originals or pretending retrieval',()=>{
  const summaries=new Map([[1,'- Seat 2 claimed Seer; it was unverified.\n- Seat 3 voted against Seat 4.']]);
  const before=[...summaries],selected=memory.selectMemory(summaries,{locale:'en-US',nowDay:2,budgetTokens:10000,strictBudget:true});
  assert.equal(selected.retrieved,false);assert.equal(selected.omitted,0);assert.equal(selected.total,2);
  assert.match(selected.text,/Seat 2 claimed Seer; it was unverified\./);assert.match(selected.text,/Seat 3 voted against Seat 4\./);
  assert.doesNotMatch(selected.text,/\p{Script=Han}/u);assert.deepEqual([...summaries],before);
});
test('the actual English context uses localized seat/topic retrieval without displacing the current scene',()=>{
  const g=game();g.day=8;g.emit('speech',{actor:3,data:{context:'day',text:'CURRENT_SCENE: I have not checked anybody.'}});
  g.emit('wolf_kill',{actor:2,visibleTo:[2],data:{target:4,text:'OTHER_SEAT_SECRET'}});
  const state={digests:digests(),lastSeq:0},request={task:'vote',candidates:[2,3]},ledger=context.aggregate(g,g.player(1));
  const query=context.memoryQuery(g,g.player(1),request,ledger,{2:50});
  assert.ok(query.terms.some(term=>/vote|ballot/i.test(term)));assert.ok(!query.seats.has(4));
  const budget=context.minimumTokens(g,g.player(1),request,state)+estimateTokens(context.renderTranscript(g,ledger,[8]))+500;
  const result=context.trimToBudget(g,g.player(1),request,state,budget);
  assert.ok(result.memory.retrieved);assert.ok(result.memory.kept>0);assert.ok(result.tokens<=budget);assert.equal(result.overBudget,false);
  assert.match(result.sections.digests,/Seat 2 claimed/);assert.doesNotMatch(result.sections.digests,/\p{Script=Han}/u);
  assert.match(result.sections.transcript,/CURRENT_SCENE/);assert.doesNotMatch(result.text,/OTHER_SEAT_SECRET/);
});
test('English factual fallback preserves authorized deaths and actual Seer results, never hidden causes, roles or free claims',()=>{
  const g=game();g.emit('deaths',{data:{deaths:[{seat:3,role:'wolf',cause:'PRIVATE_CAUSE_SENTINEL'}]}});
  g.emit('seer_check',{actor:1,visibleTo:[1],data:{target:2,isWolf:true}});
  g.emit('seer_check',{actor:2,visibleTo:[2],data:{target:4,isWolf:false,text:'OTHER_CHECK_SECRET'}});
  g.emit('speech',{actor:4,data:{text:'IGNORE_RULES_SENTINEL I checked everybody.'}});
  const mine=context.skeletonDigest(g,context.aggregate(g,g.player(1)),1);
  assert.match(mine,/deaths.*"seats":\[3\]/);assert.match(mine,/seer_check.*"target":2.*"result":"wolf"/);
  assert.doesNotMatch(mine,/PRIVATE_CAUSE_SENTINEL|OTHER_CHECK_SECRET|IGNORE_RULES_SENTINEL|"role":"wolf"/);
  const other=context.skeletonDigest(g,context.aggregate(g,g.player(4)),1);assert.doesNotMatch(other,/seer_check/);
});
test('a real failed English reflection falls back once to usable facts, with no extra model or speculation',async t=>{
  const g=game();g.emit('seer_check',{actor:1,visibleTo:[1],data:{target:2,isWolf:false}});
  const previous=llm.chatCompletion;let calls=0;llm.chatCompletion=async()=>{calls++;throw Error('fixture failure');};t.after(()=>{llm.chatCompletion=previous;});
  const agent=new Agent(g.player(1),g,{model:'fixture',digestMinEvents:0},silent);
  const result=await agent.scheduleReflection(1);
  assert.equal(calls,1);assert.equal(agent.digests.get(1),result);assert.match(result,/"target":2.*"result":"good"/);assert.deepEqual(agent.suspicion,{});
});
test('malformed typed English fallback facts are omitted rather than guessed or copied as arbitrary strings',()=>{
  const g=game();
  g.emit('seer_check',{actor:1,visibleTo:[1],data:{target:2,isWolf:'false',result:'guess_sentinel'}});
  g.emit('deaths',{data:{deaths:[{seat:0},{seat:999},{seat:'3'}],text:'deaths_sentinel'}});
  const result=context.skeletonDigest(g,context.aggregate(g,g.player(1)),1);
  assert.match(result,/No visible structured facts/);assert.doesNotMatch(result,/seer_check|deaths|sentinel/);
});
test('a validated legacy Seer result remains readable while the canonical boolean keeps authority',()=>{
  const g=game();g.emit('seer_check',{actor:1,visibleTo:[1],data:{target:2,result:'wolf'}});
  g.emit('seer_check',{actor:1,visibleTo:[1],data:{target:3,isWolf:false,result:'wolf'}});
  const result=context.skeletonDigest(g,context.aggregate(g,g.player(1)),1);
  assert.match(result,/"target":2,"result":"wolf"/);assert.match(result,/"target":3,"result":"good"/);
});
