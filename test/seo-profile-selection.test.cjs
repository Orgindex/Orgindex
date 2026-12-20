'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {select,REQUIRED_MAPS}=require('../scripts/select-seo-profile-candidates.cjs');
const id=n=>String(5500000000+n);
const xml=(ids,short=false)=>'<urlset>'+ids.map(n=>'<url><loc>https://www.orgindex.se/bolag/'+(short?'':'foretag/')+id(n)+'</loc></url>').join('')+'</urlset>';
const m=(n)=>({orgnr:id(n),source:'Bolagsverket',scope:'company',currency:'SEK',documentId:'a'.repeat(36),periodStart:'2025-01-01',periodEnd:'2025-12-31',revenue:'0',profit:'-1'});
const candidate=n=>({orgnr:id(n),phoneOrigin:'verified_site',websiteOrigin:'verified_site',phoneVerifiedAt:'2026-12-20',websiteVerifiedAt:'2026-12-20',accounts:[m(n)]});
const make=()=>{
  const maps=Object.fromEntries(REQUIRED_MAPS.map((k,i)=>[k,xml([100+i])]));
  maps['sitemap-bolag-extra-1.xml']=xml([1,2,3,4,5,7,8,9]);
  maps['sitemap-bolag-base-1.xml']=xml([6,7]);
  maps['sitemap-bolag.xml']=xml([11],true);
  const records=[1,2,3,4,5,6,7,8,9,10,11].map(candidate);
  records[1].accounts[0].scope='group';
  records[3].accounts[0].periodEnd='2025-02-31';
  records[4].phoneOrigin='registry';
  records[7].accounts.push(m(8));
  return {maps,records,alreadyComplete:[id(3)],codeRevision:'a'.repeat(40)};
};
test('deduplicates across maps, keeps exact routes, requires traced standalone accounts and verified origins',()=>{
 const r=select(make());
 assert.deepEqual(r.candidates.map(c=>c.orgnr),[id(1),id(9)]);
 assert.deepEqual(r.held,{noTracedAccounts:2,knownComplete:1,sourceVerificationRequired:1,unsupportedRenderer:1,ambiguousOrMissingRoute:3,ambiguousPeriods:1});
 assert.ok(r.candidates.every(x=>x.state.startsWith('needs_live')));
});
test('resuming a frozen input is deterministic and protects against changed maps or source records',()=>{
 const input=make(),first=select({...input,limit:1});
 assert.deepEqual(select({...input,limit:1,checkpoint:first.checkpoint}).candidates.map(x=>x.orgnr),[id(9)]);
 const moved=make();moved.maps['sitemap-bolag-extra-1.xml']=xml([2,3,4,5,7,8,9]);
 assert.throws(()=>select({...moved,checkpoint:first.checkpoint}),/Stale checkpoint/);
 input.records[0].accounts[0].profit='42';
 assert.throws(()=>select({...input,checkpoint:first.checkpoint}),/Stale checkpoint/);
});
test('bounded scan never skips unexamined rows; incomplete or malformed maps fail shut',()=>{
 const input=make(),a=select({...input,scanLimit:3});
 assert.equal(a.checked,3); assert.equal(a.checkpoint.after,id(3));
 delete input.maps['sitemap-bolag-base-16.xml'];
 assert.throws(()=>select(input),/Incomplete/);
 const broken=make();broken.maps['sitemap-bolag.xml']='<urlset><loc>https://www.orgindex.se/</loc></urlset>';
 assert.throws(()=>select(broken),/Unexpected/);
});
