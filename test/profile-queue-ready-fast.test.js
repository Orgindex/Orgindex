'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {before,test}=require('node:test');
const {V10,PROD,processStep}=require('../lib/profile-queue-service');
const {validOrg}=require('../lib/profile-queue-core');
const {SELECT_READY_CONTACTS,ENQUEUE_READY_CONTACTS,SELECT_PREVERIFIED_CONTACTS,
 ENQUEUE_PREVERIFIED_CONTACTS,SELECT_PUBLISHED_WITH_ACCOUNTS,SELECT_CONTACTBOT_CANDIDATES}=require('../lib/profile-queue-sql');
const ids=Array.from({length:400},(_,i)=>String(5568000000+i)).filter(validOrg);
const manifest=path.resolve(__dirname,'../lib/profile-queue-published.json');
before(t=>{
 const read=fs.readFile;
 t.mock.method(fs,'readFile',(file,...args)=>file===manifest?Promise.resolve(JSON.stringify(ids)):read(file,...args));
});
function dbFor(n,last_step=0) {
 let state={cursor:'5560000000',enabled:true,last_step,receipt:{publishedPass:'preferred',knownPosition:{pass:'other',cursor:'5560000001'},readyCursor:'0000000000'}};
 const queued=[],calls=[];
 return {queued,calls,state:()=>state,client:{async query(sql,params){
  calls.push(sql);
  if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rows:[]};
  if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:true}]};
  if(sql.startsWith('SELECT * FROM orgindex_profile_queue_state'))return {rows:[state]};
  if(sql===SELECT_READY_CONTACTS)return {rows:[{orgnr:'5567999999'},...ids.slice(0,n).map(orgnr=>({orgnr}))].filter(row=>params[0].includes(row.orgnr)).slice(0,params[1])};
  if(sql===ENQUEUE_READY_CONTACTS){queued.push(...params[0]);return {rowCount:params[0].length}}
  if(sql===SELECT_PUBLISHED_WITH_ACCOUNTS)return {rows:[]};
  if(sql.startsWith('UPDATE orgindex_profile_queue_state SET cursor=')){state={cursor:params[1],last_step:params[2],enabled:params[3],delay:params[4],receipt:JSON.parse(params[5])};return {rows:[state]}}
  assert.fail('Unexpected SQL '+sql);
 }}};
}
const cfg={...V10,groupsPerStep:1,extraKnownGroups:0};
test('SCB-ready SQL keeps source, age, marketing, website and finance gates on select and insert',()=>{
 assert.equal(V10.allowScbPhone,true);assert.equal(PROD.allowScbPhone,undefined);
 for(const sql of [SELECT_READY_CONTACTS,ENQUEUE_READY_CONTACTS]){
  for(const re of [/ct.phone_origin='registry'/,/ct.phone_source_name='SCB'/,/https:\/\/www\.scb\.se\/vara-tjanster/,/phone_verified_at>=current_date-interval '30 days'/,/website_verified_at>=current_date-interval '90 days'/,/website_origin='verified_site'/,/phone_marketing_block_type=1/,/net_revenue IS NOT NULL AND a.net_profit IS NOT NULL/,/j.status<>'held'/]) assert.match(sql,re);
 }
 for(const sql of [SELECT_PREVERIFIED_CONTACTS,ENQUEUE_PREVERIFIED_CONTACTS,SELECT_CONTACTBOT_CANDIDATES]) assert.doesNotMatch(sql,/phone_source_name='SCB'/);
 assert.doesNotMatch(ENQUEUE_READY_CONTACTS,/UPDATE orgindex_company_contacts/);
});
test('full ready step enqueues only published IDs, commits once, preserves cursors, and skips expensive discovery',async()=>{
 const db=dbFor(11);
 const run=await processStep(db.client,cfg,{job:cfg.job,step:1},async()=>{throw Error('network prohibited')});
 assert.equal(run.receipt.preverifiedOnly,true);
 assert.equal(run.receipt.preverifiedQueued,11);assert.deepEqual(db.queued,ids.slice(0,11));
 assert.equal(run.state.delay,5);assert.equal(run.state.last_step,1);
 assert.equal(run.state.cursor,'5560000000');assert.deepEqual(run.receipt.knownPosition,{pass:'other',cursor:'5560000001'});
 assert.equal(run.receipt.readyCursor,ids[10]);assert.ok(!db.calls.includes(SELECT_PUBLISHED_WITH_ACCOUNTS));
 assert.equal((await processStep(db.client,cfg,{job:cfg.job,step:1})).receipt,null);
 assert.equal(db.queued.length,11);
});
test('every fourth full ready step still runs regular discovery',async()=>{
 const db=dbFor(11,3);
 const run=await processStep(db.client,cfg,{job:cfg.job,step:4},async()=>{throw Error('network prohibited')});
 assert.equal(run.receipt.preverifiedQueued,11);assert.equal(run.receipt.preverifiedOnly,undefined);
 assert.ok(db.calls.includes(SELECT_PUBLISHED_WITH_ACCOUNTS));assert.equal(run.state.delay,5);
});
test('an incomplete batch preserves regular discovery and normal delay',async()=>{
 const db=dbFor(10);
 const run=await processStep(db.client,cfg,{job:cfg.job,step:1},async()=>{throw Error('network prohibited')});
 assert.equal(run.receipt.preverifiedQueued,10);assert.equal(run.receipt.preverifiedOnly,undefined);
 assert.ok(db.calls.includes(SELECT_PUBLISHED_WITH_ACCOUNTS));assert.equal(run.state.delay,15);
});

