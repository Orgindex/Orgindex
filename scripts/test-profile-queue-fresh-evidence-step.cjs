const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const core=require('../lib/profile-queue-core');
const sql=require('../lib/profile-queue-sql');
const src=require('../lib/profile-queue-source');
const rows=[];
for(let i=5520000000;rows.length<2;i++){
 const orgnr=String(i);
 if(core.validOrg(orgnr))rows.push({orgnr,name:'Example Bolag AB',phone:'031123456',phone_origin:'registry',website_url:null,website_origin:null,phone_marketing_block_type:1});
}
const {findPublishedCandidates}=require('../lib/profile-queue-published');
const mod={exports:{}};
const serviceCode=fs.readFileSync(path.join(__dirname,'../lib/profile-queue-service.js'),'utf8');
const env={env:{}};
const thrown=Object.assign(new Error('getaddrinfo EAI_AGAIN'),{code:'EAI_AGAIN'});
const overrides={
 pg:{Client:class{constructor(){throw Error('real DB forbidden')}}},
 '@vercel/queue':{QueueClient:class{constructor(){}send(){throw Error('queue forbidden')}}},
 './profile-queue-core':core,
 './profile-queue-source':{...src,resolveFreeWebsite:async row=>{throw thrown}},
 './profile-queue-sql':sql,
 './profile-queue-discovery':{discoverSites:async()=>new Map(),resolveWithDiscovery:async row=>row.orgnr===rows[1].orgnr?{orgnr:row.orgnr,exactOrg:true,websiteOnly:true,website:'https://example.test/',source:'https://example.test/kontakt'}:null,searchSerper:()=>{throw Error('Serper forbidden')}},
 './profile-queue-published':{readPublishedIds:async()=>rows.map(r=>r.orgnr),position:s=>({cursor:s.cursor,pass:s.receipt.publishedPass}),findPublishedCandidates,findPublishedContactCandidates:()=>{throw Error('unexpected contact selection')}},
 './profile-queue-public':{verifyPublicPage:()=>{throw Error('public verify forbidden in this test')}}
};
vm.runInNewContext(serviceCode,{require:n=>{assert.ok(n in overrides,n);return overrides[n]},module:mod,process:env,Date,console,URL,AbortSignal});
let state={job:'test-v10',enabled:true,last_step:0,cursor:'0000000000',receipt:{publishedPass:'preferred'}};
let saved=[],retries=[],held=[],queries=0;
const client={query:async (q,p)=>{
 queries++;
 if(q==='BEGIN'||q==='COMMIT'||q==='ROLLBACK')return {rows:[]};
 if(q.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:true}]};
 if(q.includes('FOR UPDATE'))return {rows:[state]};
 if(q===sql.SELECT_PUBLISHED_WITH_ACCOUNTS){
  assert.equal(p[1],true); assert.deepEqual([...p[0]],rows.map(r=>r.orgnr));return {rows};
 }
 if(q===sql.SAVE){saved.push(p[0]);return {rowCount:1}}
 if(q===sql.RETRY){retries.push(p[0]);return {rowCount:1}}
 if(q===sql.HOLD){held.push(p[0]);return {rowCount:1}}
 if(q.startsWith('UPDATE orgindex_profile_queue_state')){
  state={...state,cursor:p[1],last_step:p[2],enabled:p[3],receipt:JSON.parse(p[5])};return {rows:[state]}
 }
 throw Error('unexpected SQL '+q)
}};
(async()=>{
 const cfg={job:'test-v10',env:'production',groupSize:2,groupsPerStep:1,maxSteps:null,delay:15,accountReadyOnly:true,freeOnly:true,preverifiedPerStep:0};
 const out=await mod.exports.processStep(client,cfg,{job:'test-v10',step:1});
 assert.deepEqual(saved,[rows[1].orgnr]);
 assert.deepEqual(retries,[rows[0].orgnr]);
 assert.deepEqual(held,[]);
 assert.equal(out.state.cursor,rows[1].orgnr);
 assert.equal(out.state.last_step,1);
 assert.equal(out.receipt.saved,1);
 assert.equal(out.receipt.retry,1);
 const replay=await mod.exports.processStep(client,cfg,{job:'test-v10',step:1});
 assert.equal(replay.receipt,null);
 assert.equal(saved.length,1);
 assert.equal(retries.length,1);
 console.log('PASS actual processStep: transient retry, alternate discovery save, cursor + non-writing replay; mocked SQL only',queries);
})().catch(e=>{console.error(e);process.exit(1)});
