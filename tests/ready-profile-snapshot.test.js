'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {Script}=require('node:vm');
const ready=require('../lib/ready-profile-snapshot');
const profiles=require('../lib/orgindex-ready-profiles.json');
const handler=require('../api/company-seo-extra');
const config=require('../vercel.json');

function request(query,method='GET'){
 const result={headers:{}};
 const res={set statusCode(v){result.status=v},setHeader(k,v){result.headers[k.toLowerCase()]=v},end(v){result.body=v}};
 handler({method,query},res);return result;
}
test('all verified snapshots match the sitemap and render on their public routes',()=>{
 assert.equal(ready.ids.length,Object.keys(profiles).length);
 assert.ok(ready.ids.length>=229);
 const r=request({ready:'1'});
 assert.equal(r.status,200);assert.equal(r.headers['x-robots-tag'],undefined);
 assert.match(r.headers['cache-control'],/s-maxage=86400/);
 const links=[...r.body.matchAll(/<loc>https:\/\/www\.orgindex\.se\/bolag\/foretag\/(\d{10})<\/loc>/g)].map(m=>m[1]);
 assert.deepEqual(links,ready.ids);
 for(const id of links){
  const res=request({orgnr:id}),h=res.body;
  assert.equal(res.status,200);assert.equal(res.headers['x-robots-tag'],undefined);
  assert.match(h,/<meta name="robots" content="index,follow">/);
  assert.ok(h.includes('rel="canonical" href="https://www.orgindex.se/bolag/foretag/'+id+'"'));
  assert.ok(h.includes('href="'+profiles[id].contactInfo.phoneUrl+'"'));
  assert.ok(h.includes('id="company-contact-website"><a href="'+profiles[id].contactInfo.website+'"'));
  assert.ok(h.includes('Verifierade bokslut från Bolagsverket'));
  assert.ok(h.includes('href="/foretag.html?orgnr='+id+'" rel="nofollow"'));
  assert.ok(h.includes('id="snapshot-note"'));
  assert.doesNotMatch(h,/\/api\/company\?orgnr=/); // no DB hydration per page
  assert.doesNotMatch(h,/<meta name="robots" content="noindex">/);
  for(const m of h.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g))if(m[1].trim())new Script(m[1]);
 }
});
test('fail closed when official contact source, phone or finance is incomplete',()=>{
 const id=ready.ids[0];
 for(const mutate of [
  p=>p.contactInfo.phone=null,p=>p.contactInfo.website='https://other.invalid/',
  p=>p.contactInfo.sources[0].checkedAt='',p=>p.annualAccounts=[],p=>p.orgnr='5000000000',
 ]){
  const p=structuredClone(profiles[id]);mutate(p);
  assert.throws(()=>ready.validate(p,id));
 }
});
test('invalid sitemap queries rejected, HEAD does not return body',()=>{
 for(const q of [{ready:'2'},{ready:'1',part:'1'},{ready:'1',orgnr:ready.ids[0]}]){
  const r=request(q);assert.equal(r.status,404);assert.equal(r.headers['x-robots-tag'],'noindex');
 }
 assert.equal(request({ready:'1'},'HEAD').body,undefined);
 assert.equal(request({orgnr:ready.ids[0]},'HEAD').body,undefined);
});
test('same existing public route, new sitemap declared, raw API protected',()=>{
 assert.ok(config.rewrites.some(x=>x.source==='/bolag/foretag/:orgnr(\\d{10})'&&x.destination==='/api/company-seo-extra?orgnr=:orgnr'));
 assert.ok(config.rewrites.some(x=>x.source==='/sitemap-ready-profiles.xml'&&x.destination==='/api/company-seo-extra?ready=1'));
 assert.ok(config.headers.some(x=>x.source==='/api/company-seo-extra'&&x.headers.some(h=>h.key==='X-Robots-Tag'&&h.value==='noindex, nofollow')));
 assert.ok(config.functions['api/company-seo-extra.js'].includeFiles.includes('foretag.html'));
 assert.match(fs.readFileSync(require('node:path').join(__dirname,'../robots.txt'),'utf8'),/^Sitemap: https:\/\/www\.orgindex\.se\/sitemap-ready-profiles\.xml$/m);
});
