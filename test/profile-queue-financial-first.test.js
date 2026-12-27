'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {PROD,V10,verifyPending}=require('../lib/profile-queue-service');
const {SELECT_PUBLISHED,SELECT_KNOWN_CONTACTS,SELECT_PUBLISHED_WITH_ACCOUNTS,SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS,SELECT_CONTACTBOT_CANDIDATES,VERIFY_BATCH}=require('../lib/profile-queue-sql');
const gate='EXTRACT(YEAR FROM max(period_end) FILTER';
test('only V10 opts into financial-first filtering',()=>{
 assert.equal(V10.accountReadyOnly,true);
 assert.equal(PROD.accountReadyOnly,undefined);
 assert.ok(SELECT_PUBLISHED_WITH_ACCOUNTS.includes(gate));
 assert.ok(SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS.includes(gate));
 for(const original of [SELECT_PUBLISHED,SELECT_KNOWN_CONTACTS,SELECT_CONTACTBOT_CANDIDATES]) assert.ok(!original.includes(gate));
});
test('V10 uses readiness before public checks and does not mutate missing-finance records',async()=>{
 const statements=[];
 const db={query:async(sql,params)=>{
  statements.push(sql);
  assert.match(sql,/WHERE financial_ready/);
  assert.match(sql,/ORDER BY \(age_rank=min\(age_rank\) OVER \(\)\) DESC, likely_ready DESC, age_rank/);
  assert.deepEqual(params,[12]);
  return {rows:[]};
 }};
 const noNetwork=()=>{throw Error('public fetch was not expected')};
 assert.deepEqual(await verifyPending(db,V10,noNetwork,noNetwork),{checked:0,verified:0});
 assert.equal(statements.length,1);
});
test('eligible public profile still requires actual public verification; failed case retries',async()=>{
 const items=[{orgnr:'5568000001',expected_phone:'031123456',expected_website:'https://example.com/'},{orgnr:'5568000002',expected_phone:'031123456',expected_website:'https://example.com/'}];
 const verified=[],retries=[];
 const db={query:async(sql,params)=>{
  if(sql.includes('FROM ranked')){assert.match(sql,/WHERE financial_ready/);return {rows:items}}
  assert.equal(sql,VERIFY_BATCH);
  assert.match(sql,/next_attempt_at=CASE WHEN v.ok THEN NULL ELSE now\(\)\+interval '15 minutes' END/);
  assert.deepEqual(params, [items.map(x=>x.orgnr),items.map(x=>x.expected_phone),items.map(x=>x.expected_website),[true,false]]);
  const rows=params[0].map((orgnr,i)=>{(params[3][i]?verified:retries).push(orgnr);return {orgnr,status:params[3][i]?'verified':'saved'}});
  return {rows,rowCount:rows.length};
 }};
 const result=await verifyPending(db,V10,async(_,id)=>({orgnr:id}),async(p,expected)=>p.orgnr===items[0].orgnr&&p.orgnr===expected.orgnr);
 assert.deepEqual(result,{checked:2,verified:1});
 assert.deepEqual(verified,[items[0].orgnr]);assert.deepEqual(retries,[items[1].orgnr]);
});
test('old V9 queue behavior remains unchanged',async()=>{
 const db={query:async(sql)=>{assert.doesNotMatch(sql,/WHERE financial_ready/);return {rows:[]}}};
 assert.deepEqual(await verifyPending(db,PROD),{checked:0,verified:0});
});

test('V10 candidate selection calls the financial-gated SQL for known and regular groups',async(t)=>{
 const fs=require('node:fs/promises');
 const path=require('node:path');
 const {validOrg}=require('../lib/profile-queue-core');
 const {processStep}=require('../lib/profile-queue-service');
 const ids=Array.from({length:200},(_,i)=>String(5568000000+i)).filter(validOrg);
 const target=path.resolve(__dirname,'../lib/profile-queue-published.json');
 const previous=fs.readFile;
 t.mock.method(fs,'readFile',(file,...opts)=>file===target?Promise.resolve(JSON.stringify(ids)):previous(file,...opts));
 let state={cursor:'0000000000',enabled:true,last_step:0,receipt:null};
 const visited=[];
 const db={query:async(sql,params)=>{
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return {rows:[]};
  if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:true}]};
  if(sql.startsWith('SELECT * FROM orgindex_profile_queue_state'))return {rows:[state]};
  if(sql===SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS||sql===SELECT_PUBLISHED_WITH_ACCOUNTS){visited.push(sql);return {rows:[]}};
  if(sql.startsWith('UPDATE orgindex_profile_queue_state SET cursor=')){state={cursor:params[1],last_step:params[2],enabled:params[3],receipt:JSON.parse(params[5])};return {rows:[state]}};
  throw Error('unexpected SQL '+sql);
 }};
 const cfg={...V10,groupsPerStep:2,extraKnownGroups:0,preverifiedPerStep:0};
 await processStep(db,cfg,{job:cfg.job,step:1},async()=>{throw Error('network prohibited')});
 assert.ok(visited.includes(SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS));
 assert.ok(visited.includes(SELECT_PUBLISHED_WITH_ACCOUNTS));
});

