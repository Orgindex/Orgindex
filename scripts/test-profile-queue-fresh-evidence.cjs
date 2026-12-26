const assert=require('node:assert/strict');
const fs=require('node:fs');
const next=require('../lib/profile-queue-source');
const core=require('../lib/profile-queue-core');
const path=require('node:path');
const sql=require('../lib/profile-queue-sql');
const rows=[];
for(let i=5520000000;rows.length<12;i++){
 const orgnr=String(i);
 if(core.validOrg(orgnr))rows.push({orgnr,name:'Example Bolag AB',phone:'031123456',phone_origin:'registry',website_url:null,website_origin:null,phone_marketing_block_type:1});
}
const row=rows[0];
const tmp=()=>Object.assign(Error('getaddrinfo EAI_AGAIN'),{code:'EAI_AGAIN'});
const good='<html><p>Org.nr: '+row.orgnr+'</p></html>';
const wrong='<html><p>Org.nr: '+rows[1].orgnr+'</p></html>';
const noIdentity='<html><a href="/kontakt/">Kontakt</a><a href="/om-oss">Om oss</a></html>';
const notFound=()=>Object.assign(Error('getaddrinfo ENOTFOUND'),{code:'ENOTFOUND'});
let count=0;
async function test(name,fn){await fn();count++;console.log('PASS',name)}
(async()=>{
 await test('new EAI_AGAIN propagates for retry',async()=>assert.rejects(next.resolveFreeWebsite(row,async()=>{throw tmp()}),{code:'EAI_AGAIN'}));
 await test('permanent ENOTFOUND remains held with www fallback',async()=>{let n=0;assert.equal(await next.resolveFreeWebsite(row,async()=>{n++;throw notFound()}),null);assert.equal(n,2)});
 await test('temporary www fallback error propagates',async()=>{let n=0;await assert.rejects(next.resolveFreeWebsite(row,async()=>{if(++n===1)throw notFound();throw tmp()}),{code:'EAI_AGAIN'})});
 await test('valid exact identity still finds website',async()=>assert.equal((await next.resolveFreeWebsite(row,async()=>good)).orgnr,row.orgnr));
 await test('wrong org still blocked',async()=>assert.equal(await next.resolveFreeWebsite(row,async()=>wrong),null));
 await test('successful alternate evidence survives temporary contact failure',async()=>{let n=0;assert.equal((await next.resolveFreeWebsite(row,async()=>{n++;if(n===1)return noIdentity;if(n===2)throw tmp();return good})).orgnr,row.orgnr);assert.equal(n,3)});
 await test('temporary contact followed by no identity retries',async()=>{let n=0;await assert.rejects(next.resolveFreeWebsite(row,async()=>{if(++n===2)throw tmp();return noIdentity}),{code:'EAI_AGAIN'})});
 await test('unsafe URL is not accepted',async()=>assert.equal(await next.resolveFreeWebsite(row,async()=>{throw Error('non_public_address')}),null));
 await test('known site temporary DNS error propagates without excess lookups',async()=>{let n=0;await assert.rejects(next.resolveKnown({...row,website_url:'https://example.se/'},async()=>{n++;throw tmp()}),{code:'EAI_AGAIN'});assert.equal(n,1)});
 await test('runBatch retries 12 temporary failures, never writes unverified data',async()=>{let writes=0;const actual=rows.slice(0,12);const result=await core.runBatch({cursor:'0000000000',pending:[]},{load:async()=>actual,resolve:async r=>next.resolveFreeWebsite(r,async()=>{throw tmp()}),save:async()=>{writes++;throw Error('unexpected save')}},12);assert.equal(result.receipts.filter(r=>r.status==='retry').length,12);assert.equal(writes,0);assert.equal(result.cursor,actual.at(-1).orgnr)});
 // Actual changed service resolution block, dependencies substituted only.
 const svc=fs.readFileSync(path.join(__dirname,'../lib/profile-queue-service.js'),'utf8');
 const block=svc.slice(svc.indexOf('      let freeRetry=null;'),svc.indexOf('     }catch(err){\n      if(/^serper_/'));
 const invoke=new Function('row','hasSerper','serperResumeAt','resolveFreeWebsite','transientWebsiteError','resolveWithDiscovery','discovered','resolve','cfg','wikidataUnavailable','discoveryError','errors','searchSerper','freeWebsiteMatches','serperSearches','serperCandidates','serperFailed','return (async()=>{'+block+'})()');
 const execute=(fallback,free)=>invoke(row,false,0,free,next.transientWebsiteError,fallback,new Map(),()=>{}, {freeOnly:true},false,null,{},()=>{throw Error('Serper must not run')},0,0,0,false);
 await test('service attempts alternate discovery after transient DNS failure',async()=>{const e={orgnr:row.orgnr,exactOrg:true,websiteOnly:true};assert.equal(await execute(async()=>e,async()=>{throw tmp()}),e)});
 await test('service fallback without evidence preserves retry',async()=>assert.rejects(execute(async()=>null,async()=>{throw tmp()}),{code:'EAI_AGAIN'}));
 await test('service normal negative remains null',async()=>assert.equal(await execute(async()=>null,async()=>null),null));
 await test('early retry only for V10 missing-site selection',async()=>{
  assert.match(sql.SELECT_PUBLISHED_WITH_ACCOUNTS,/phone_verified_at>j.next_attempt_at-interval '7 days'/);
  assert.match(sql.SELECT_PUBLISHED_WITH_ACCOUNTS,/ct.website_url IS NULL/);
  assert.doesNotMatch(sql.SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS,/phone_verified_at>j.next_attempt_at/);
  assert.doesNotMatch(sql.SELECT_PUBLISHED,/phone_verified_at>j.next_attempt_at/);
  assert.match(sql.HOLD,/interval '7 days'/);
  assert.match(sql.RETRY,/interval '15 minutes'/);
 });
 console.log('TOTAL',count);
})().catch(e=>{console.error(e);process.exit(1)});
