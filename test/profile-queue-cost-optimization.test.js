'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const Module=require('node:module');
const core=require('../lib/profile-queue-core');
const sql=require('../lib/profile-queue-sql');
const published=require('../lib/profile-queue-published');
const origLoad=Module._load;
const makeIds=n=>Array.from({length:n},(_,i)=>{
 const prefix='55991'+String(i).padStart(4,'0');
 return Array.from({length:10},(_,d)=>prefix+d).find(core.validOrg);
});
const ids=makeIds(36);
let discoveryCalls=0,readyCalls=0;
const source={resolveKnown:async()=>null,resolveFreeWebsite:async()=>null,transientWebsiteError:()=>true};
const actualDiscovery=require('../lib/profile-queue-discovery');
Module._load=function(name,parent,isMain){
 if(name==='pg')return {Client:class{constructor(){throw Error('real_db_forbidden')}}};
 if(name==='@vercel/queue')return {QueueClient:class{async send(){throw Error('real_queue_forbidden')}}};
 if(name==='./profile-queue-source')return source;
 if(name==='./profile-queue-published')return {...published,readPublishedIds:async()=>ids};
 if(name==='./profile-queue-discovery')return {...actualDiscovery,discoverSites:async()=>{discoveryCalls++; throw Error('discovery_http_429')}};
 return origLoad.apply(this,arguments);
};
const service=require('../lib/profile-queue-service');
const original=service;
Module._load=origLoad;
const cfg=service.V10;
const phone='+4631123456', website='https://example.se/';
const candidates=ids.slice(0,12).map(orgnr=>({orgnr,expected_phone:phone,expected_website:website}));
function profile(orgnr){return{orgnr,contactInfo:{phone,website},annualAccounts:[{periodEnd:'2025-12-31',netRevenue:'5000000',netProfit:'200000'}]}}
function journalClient({pending=candidates,conflictIndex=-1,alreadyIndex=-1}={}){
 const rows=new Map(pending.map((x,i)=>[x.orgnr,{...x,status:i===alreadyIndex?'verified':'saved',expected_phone:i===conflictIndex?'+4631999000':x.expected_phone}]));
 const calls=[];
 function update(id,p,w,ok){
  const row=rows.get(id);
  if(!row||row.status!=='saved'||row.expected_phone!==p||row.expected_website!==w)return [];
  if(ok){row.status='verified';row.nextAttempt=null}else row.nextAttempt=15;
  return [{orgnr:id,status:row.status}];
 }
 return {rows,calls,query:async(q,p)=>{
  calls.push({q,p});
  if(q===sql.VERIFY_BATCH){
   assert.equal(new Set(p[0]).size,p[0].length);
   const result=p[0].flatMap((id,i)=>update(id,p[1][i],p[2][i],p[3][i]));
   return {rows:result,rowCount:result.length};
  }
  if(q===sql.VERIFY||q.startsWith('UPDATE orgindex_profile_queue_journal SET next_attempt_at')){
   const result=update(...p,q===sql.VERIFY);return{rows:result,rowCount:result.length};
  }
  assert(q.includes('SELECT orgnr,expected_phone,expected_website'));
  return{rows:pending};
 }};
}
test('12 pending: batch equals original, 13 -> 2 DB calls',async()=>{
 const old=journalClient(), fast=journalClient();
 const reader=async(_,id)=>profile(id);
 const verify=async(p)=>p.orgnr!==ids[11];
 const x=await original.verifyPending(old,{...cfg,batchJournal:false},reader,verify);
 const y=await service.verifyPending(fast,cfg,reader,verify);
 assert.deepEqual(x,{checked:12,verified:11});
 assert.deepEqual(x,y);assert.deepEqual(old.rows,fast.rows);
 assert.equal(old.calls.length,13);assert.equal(fast.calls.length,2);
});
test('expected-value conflict and already verified cannot be counted or overwritten',async()=>{
 const old=journalClient({conflictIndex:2,alreadyIndex:4}),fast=journalClient({conflictIndex:2,alreadyIndex:4});
 const reader=async(_,id)=>profile(id);
 const verify=async(p)=>p.orgnr!==ids[11];
 assert.deepEqual(await service.verifyPending(fast,cfg,reader,verify),{checked:12,verified:9});
 assert.deepEqual(await original.verifyPending(old,{...cfg,batchJournal:false},reader,verify),{checked:12,verified:9});
 assert.deepEqual(old.rows,fast.rows);
 assert.equal(fast.rows.get(ids[2]).expected_phone,'+4631999000');
 assert.equal(fast.rows.get(ids[4]).status,'verified');
});
test('failed public JSON/HTML check remains eligible retry; no fabricated verification',async()=>{
 const client=journalClient();
 const result=await service.verifyPending(client,cfg,async(_,id)=>{if(id===ids[0])throw Error('fetch');return profile(id)},async(p)=>{if(p.orgnr===ids[1])throw Error('HTML');return false});
 assert.deepEqual(result,{checked:12,verified:0});
 assert.equal(client.calls.length,2);
 assert([...client.rows.values()].every(r=>r.status==='saved'&&r.nextAttempt===15));
});
test('empty journal has only one DB read and no write',async()=>{
 const client=journalClient({pending:[]});
 assert.deepEqual(await service.verifyPending(client,cfg,async()=>{throw Error('not called')}),{checked:0,verified:0});
 assert.equal(client.calls.length,1);
});
test('hold+retry: 12 writes -> 1, same deferred IDs and intervals, ignore conflicts/saved',async()=>{
 const receipts=ids.slice(0,15).map((orgnr,i)=>({orgnr,status:i<4?'held':i<10?'retry':i<12?'invalid':i===12?'saved':i===13?'conflict':'already_matches'}));
 const oldCalls=[],fastCalls=[];
 const mock=(calls)=>({query:async(q,p)=>{calls.push({q,p});return{rows:[],rowCount:0}}});
 await service.recordHolds(mock(oldCalls),{...cfg,batchJournal:false},receipts);
 await service.recordHolds(mock(fastCalls),cfg,receipts);
 assert.equal(oldCalls.length,12);assert.equal(fastCalls.length,1);
 const [orgs,retries]=fastCalls[0].p;
 assert.deepEqual(orgs,oldCalls.map(c=>c.p[0]));
 assert.deepEqual(retries,oldCalls.map(c=>c.q===sql.RETRY));
 assert.equal(fastCalls[0].q,sql.HOLD_RETRY_BATCH);
});
test('no deferrals write nothing',async()=>{
 let count=0;await service.recordHolds({query:async()=>{count++}},cfg,[{orgnr:ids[0],status:'saved'}]);assert.equal(count,0);
});
test('outage backoff and empty ready scan are bounded; successful sweep never pauses',()=>{
 assert.equal(service.wikidataCooldownMs(Error('discovery_http_429')),120000);
 assert.equal(service.wikidataCooldownMs(Error('discovery_http_502')),60000);
 assert.deepEqual(service.readyScanState({readySweepQueued:0},{exhausted:false},0,1000,120),{readySweepQueued:0,readyResumeAt:0});
 assert.deepEqual(service.readyScanState({readySweepQueued:0},{exhausted:true},0,1000,120),{readySweepQueued:0,readyResumeAt:121000});
 assert.deepEqual(service.readyScanState({readySweepQueued:3},{exhausted:true},0,1000,120),{readySweepQueued:0,readyResumeAt:0});
});
test('two actual processStep calls: cooldown survives step boundary, cursor advances, no real I/O',async()=>{
 discoveryCalls=0;readyCalls=0;
 let state={enabled:true,last_step:0,cursor:'0000000000',receipt:{publishedPass:'preferred',readyCursor:ids.at(-1)}};
 let writes=[];
 const client={query:async(q,p)=>{
  if(q==='BEGIN'||q==='COMMIT'||q==='ROLLBACK')return{rows:[]};
  if(q.includes('pg_try_advisory_xact_lock'))return{rows:[{locked:true}]};
  if(q.includes('SELECT * FROM orgindex_profile_queue_state'))return{rows:[state]};
  if(q===sql.SELECT_READY_CONTACTS){readyCalls++; return{rows:[]}};
  if(q===sql.SELECT_PUBLISHED_WITH_ACCOUNTS)return{rows:p[0].slice(0,p[2]).map(orgnr=>({orgnr,name:'Example AB',website_url:null,phone:null,phone_marketing_block_type:1,company_status:1}))};
  if(q===sql.HOLD_RETRY_BATCH){writes.push(p);return{rows:[],rowCount:p[0].length}};
  if(q.startsWith('UPDATE orgindex_profile_queue_state')){
   state={...state,cursor:p[1],last_step:p[2],enabled:p[3],next_due_at:new Date(Date.now()+p[4]*1000),receipt:JSON.parse(p[5])};
   return{rows:[state]};
  }
  throw Error('unexpected query '+q.slice(0,100));
 }};
 const local={...cfg,groupsPerStep:1,extraKnownGroups:0};
 const first=await service.processStep(client,local,{job:cfg.job,step:1},async()=>null);
 const second=await service.processStep(client,local,{job:cfg.job,step:2},async()=>null);
 assert.equal(discoveryCalls,1);
 assert.equal(readyCalls,0); // first scan wraps an exhausted manifest; second is paused
 assert(first.receipt.readyResumeAt>Date.now());
 assert(first.receipt.wikidataResumeAt>Date.now());
 assert.equal(second.receipt.wikidataResumeAt,first.receipt.wikidataResumeAt);
 assert(second.receipt.cursor>first.receipt.cursor);
 assert.equal(second.receipt.retry,12);
 assert(writes.every(x=>x[1].every(Boolean)));
 assert.equal(state.last_step,2);
});
test('existing replay/disabled/order protection unchanged',()=>{
 assert.equal(service.stateDecision(cfg,{enabled:true,last_step:5},5),'replay');
 assert.equal(service.stateDecision(cfg,{enabled:false,last_step:5},6),'disabled');
 assert.throws(()=>service.stateDecision(cfg,{enabled:true,last_step:5},7),/out_of_order_step/);
});
