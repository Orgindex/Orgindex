const assert=require('node:assert/strict');
const Module=require('module'),orig=Module._load;
Module._load=function(k,...a){return k==='pg'?{}:k==='@vercel/queue'?{QueueClient:class{}}:orig.call(this,k,...a)};
const pub=require('../lib/profile-queue-published');
const {validOrg}=require('../lib/profile-queue-core');
const ids=Array.from({length:1300},(_,i)=>String(5560000000+i)).filter(validOrg);
pub.readPublishedIds=async()=>ids;
let fail=false;
require('../lib/profile-queue-discovery').discoverSites=async rows=>{if(fail&&rows.some(x=>!x.website_url))throw Error('discovery_http_429');return new Map()};
const {processStep,PROD,nextMessage}=require('../lib/profile-queue-service');
let state={enabled:true,last_step:0,cursor:ids[1],receipt:{publishedPass:'preferred'}},delay;
const client={async query(sql,v){
 if(sql.includes('pg_try'))return {rows:[{locked:true}]};
 if(sql.startsWith('SELECT *'))return {rows:[state]};
 if(sql.includes('unnest'))return {rows:v[0].filter(x=>!sql.includes('LIKE')||x>=ids[70]).slice(0,v[2]).map(orgnr=>({orgnr,website_url:orgnr>=ids[70]?'https://example.org':null}))};
 if(sql.startsWith('UPDATE orgindex_profile_queue_state')){
 v=v.slice(1);delay=v[3];state={enabled:v[2],last_step:v[1],cursor:v[0],receipt:JSON.parse(v[4]),next_due_at:new Date(Date.now()+delay*1000)};return {rows:[state]}}
 if(sql.includes('UPDATE orgindex_company_contacts'))throw Error('unexpected write');
 return {rows:[]}
}};
async function step(step){return (await processStep(client,PROD,{job:PROD.job,step},async row=>{if(row.orgnr===ids[70])throw Error('timeout');return null})).receipt}
(async()=>{
let a=await step(1);assert.equal(a.scanned,60);assert.equal(a.errors.site_timeout,1);assert.equal(a.knownPosition.cursor,ids[81]);assert.equal(a.cursor,ids[49]);assert.equal(delay,PROD.delay);assert.equal(await step(1),null);
fail=true;
let b=await step(2);
assert.equal(b.errors.discovery_http_429,12);
assert.equal(b.saved,0);
assert.equal(b.groups,5);
assert.equal(b.knownScanned,48);
assert.equal(delay,300);
assert.equal(nextMessage(PROD,state).options.delaySeconds,300);
assert.equal(b.knownPosition.cursor,ids[129]);
assert.equal(b.cursor,ids[61]);
console.log('PASS');
})();
