const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const {render}=require("../lib/canonical-company.cjs");
const template=fs.readFileSync("foretag.html","utf8");
const fixture=require("./fixtures.json");
class Node {
 constructor(tag){this.tag=tag;this.hidden=true;this.children=[];this.attributes={};this.style={};this.dataset={};this.events={};this._text="";}
 set textContent(t){this._text=String(t);this.children=[]}
 get textContent(){return this._text+this.children.map(v=>typeof v==="string"?v:v.textContent).join("")}
 get childElementCount(){return this.children.filter(v=>typeof v!=="string").length}
 append(...nodes){this.children.push(...nodes)}
 replaceChildren(...nodes){this._text="";this.children=nodes}
 addEventListener(type,fn){this.events[type]=fn}
 setAttribute(k,v){this.attributes[k]=String(v)}
 getAttribute(k){return this.attributes[k]??null}
 removeAttribute(k){delete this.attributes[k]}
 createTHead(){const x=new Node("thead");this.append(x);return x}
 createTBody(){const x=new Node("tbody");this.append(x);return x}
 insertRow(){const x=new Node("tr");this.append(x);return x}
 insertCell(){const x=new Node("td");this.append(x);return x}
 find(tag){if(this.tag===tag)return this;for(const c of this.children){const found=c?.find?.(tag);if(found)return found;}return null;}
}
async function live(html){
 const ids=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Node("div")]));
 const document={
  getElementById:(id)=>ids.get(id)??null,
  createElement:(tag)=>new Node(tag),
  createElementNS:(_,tag)=>new Node(tag),
  querySelector:(sel)=>sel===".copy-number"?new Node("button"):null,
 };
 let related;
 const window={orgindexRelated:{render:(data)=>{related=data.orgnr;}}};
 const g={URL,URLSearchParams,Intl,document,window,location:{search:""},navigator:{clipboard:{writeText:async()=>{}}},fetch:()=>{throw new Error("Profile network request forbidden");}};
 const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
 for (const [,script] of scripts) await vm.runInNewContext(script,g);
 return {ids,related};
}
for(const [i,d] of fixture.entries()) test("shared renderer full chart, "+d.orgnr,async()=>{
 const route=(i?"/bolag/foretag/":"/bolag/")+d.orgnr;
 const {html,snapshot}=render(template,route,d);
 assert(html.includes('href="https://www.orgindex.se'+route+'"'));
 assert(!html.includes("/api/company?"));
 assert(!html.includes("/_vercel/insights/script.js"));
 assert(!html.includes('content="noindex"'));
 assert(html.includes("Verifierade bokslut från Bolagsverket"));
 const {ids,related}=await live(html);
 assert.equal(related,d.orgnr);
 assert.equal(ids.get("name").textContent,d.name);
 assert.equal(ids.get("profile").hidden,false);
 assert.equal(ids.get("status").hidden,true);
 assert.equal(ids.get("company-overview-period").textContent,"Senaste bokslut: "+d.annualAccounts[0].periodEnd);
 assert(ids.get("financial-chart").find("svg"));
 if(d.contactInfo.phone) assert.equal(ids.get("company-contact-phone").find("a").textContent,d.contactInfo.phone);
 if(d.contactInfo.website) assert(ids.get("company-contact-website").find("a"));
 if(d.latestEmployees)assert.equal(snapshot.latestEmployees.count,String(d.latestEmployees.count));
});
test("missing is not zero, latest not lost, and suppressed phone never returns",async()=>{
 const d={...fixture[1],name:"Prov < & >",contactInfo:{website:"https://example.com/",phone:"",phoneUrl:""},annualAccounts:[
  {periodEnd:"2026-09-30",netRevenue:1400000,netProfit:null,totalAssets:2100000,equity:740000,profitAfterFinancialItems:120000},
  {periodEnd:"2025-09-30",netRevenue:1200000,netProfit:0}
 ]};
 const {html}=render(template,"/bolag/foretag/"+d.orgnr,d);
 assert(html.includes("Prov &lt; &amp; &gt;"));
 assert(html.includes("Uppgift saknas"));
 assert(!html.includes('href="tel:'));
 assert(html.includes('href="https://example.com/"'));
 const {ids}=await live(html);
 assert.equal(ids.get("company-overview-period").textContent,"Senaste bokslut: 2026-09-30");
 assert.equal(ids.get("company-overview-profit").textContent,"Uppgift saknas");
 assert(ids.get("financial-chart").find("svg"));
 assert.equal(ids.get("financial-chart").textContent.includes("2025-09-30"),true);
});
test("fail closed for bad route and mismatched orgnr",()=>{
 assert.throws(()=>render(template,"/bolag/5568257850",fixture[1]),/Profile mismatch/);
 assert.throws(()=>render(template,"/bolag/foretag/invalid",fixture[1]),/Invalid canonical route/);
});

const pilot=require('../api/company-canonical-pilot');
const extra=require('../api/company-seo-extra');
const sample='5593776528';
const ref=require('../lib/orgindex-canonical-pilot/5593776528.json');
function call(fn,method,query,env={VERCEL_ENV:'preview'},now=Date.parse(ref.observedAt)+1000){
 const h={};
 let out;
 const reply={statusCode:0,setHeader:(k,v)=>{h[k.toLowerCase()]=v},end:body=>{out={status:reply.statusCode,headers:h,body};}};
 fn({method,query},reply,env,now);
 return out;
}
test('real config points only two natural addresses at the same pilot', ()=>{
 const paths=require('../vercel.json').rewrites.filter(r=>r.destination.startsWith('/api/company-canonical-pilot'));
 assert.deepEqual(paths.map(x=>x.source),['/bolag/5568257850','/bolag/foretag/5593776528']);
 for(const {source,destination} of paths) {
  const orgnr=new URL(destination,'https://www.orgindex.se').searchParams.get('pilot');
  const get=call(pilot.handler,'GET',{pilot:orgnr});
  const head=call(pilot.handler,'HEAD',{pilot:orgnr});
  assert.equal(get.status,200);assert.equal(head.status,200);
  assert.deepEqual(head.headers,get.headers);assert.equal(head.body,undefined);
  assert.equal(get.headers['cache-control'],'no-store');
  assert.match(get.headers['x-robots-tag'],/noindex/);
  assert.ok(get.body.includes('rel="canonical" href="https://www.orgindex.se'+source+'"'));
  assert.ok(get.body.includes('<table>'));
 }
});
test('four original EMJO links survive as crawlable canonical anchors', ()=>{
 const original=call(extra,'GET',{orgnr:sample});
 const current=call(pilot.handler,'GET',{pilot:sample});
 const links=body=>[...body.matchAll(/<a href="(\/bolag\/(?:foretag\/)?\d{10})"/g)].map(m=>m[1]);
 assert.equal(links(original.body).length,4);
 assert.deepEqual(links(current.body),links(original.body));
});
test('unlisted route, duplicate query and bad method never render snapshots', ()=>{
 assert.equal(call(pilot.handler,'GET',{pilot:'5593776529'}).status,404);
 assert.equal(call(pilot.handler,'GET',{pilot:[sample,sample]}).status,404);
 const post=call(pilot.handler,'POST',{pilot:sample});
 assert.equal(post.status,405);assert.equal(post.headers.allow,'GET, HEAD');
});
test('stage does not activate in production; sitemap output unchanged', ()=>{
 const production=call(pilot.handler,'GET',{pilot:sample},{VERCEL_ENV:'production'});
 const before=call(extra,'GET',{orgnr:sample});
 assert.equal(production.body,before.body);
 const map=call(extra,'GET',{part:'3'});
 assert.equal(map.status,200);
 assert.equal((map.body.match(/<loc>/g)||[]).length,30000);
 assert.ok(Buffer.byteLength(map.body)<4_500_000);
});
test('contact TTL and field-level suppression exclude older snapshots and sources', ()=>{
 const p={...ref,profile:{...ref.profile,contactInfo:{phone:'010-123 45 67',phoneUrl:'tel:0101234567',website:'https://example.com/',sources:[{url:'https://example.com/',name:'Example',fields:['phone','website']}]}}};
 const current=Date.parse(p.observedAt)+2000;
 assert.equal(pilot.contactFor(p,current).phoneUrl,'tel:0101234567');
 const partial=pilot.contactFor(p,current,{phone:true});
 assert.equal(partial.phoneUrl,null);assert.equal(partial.website,'https://example.com/');
 assert.deepEqual(partial.sources[0].fields,['website']);
 for(const now of [Date.parse(p.contactExpiresAt),Date.parse(p.observedAt)-1]) {
  const after=pilot.contactFor(p,now);
  assert.equal(after.phoneUrl,null);assert.equal(after.website,null);assert.deepEqual(after.sources,[]);
 }
});

test('build refresh requests exactly two same-origin public endpoints and fails closed on identity mismatch',async ()=>{
 const {refresh}=require('../scripts/refresh-canonical-pilot.cjs');
 const calls=[];
 const actual=new Date('2026-12-13T20:20Z').getTime();
 const fetcher=async (url,options)=>{
   const u=new URL(url); calls.push(u.href);
   assert.equal(u.origin,'https://www.orgindex.se');
   assert.equal(u.pathname,'/api/company');
   assert.equal(options.redirect,'error');
   return Response.json(fakeContactRaw()); // Exact for Qualis, wrong legal ID for EMJO.
 };
 const x=await refresh(fetcher,actual);
 assert.equal(calls.length,2);
 assert.deepEqual(Object.keys(x.profiles),['5568257850']);
 assert.equal(x.profiles['5568257850'].contactInfo.phoneUrl,'tel:0101234560');
 assert.equal(Date.parse(x.contactExpiresAt)-actual,6*60*60*1000);
});

const previewObservation=Date.parse('2026-12-13T20:20Z');
const fakeContactRaw=()=>({...fixture[0],contactInfo:{...fixture[0].contactInfo,sources:[{url:'https://example.com/',name:'Example',checkedAt:'2026-12-12',fields:['phone','website']}]}});
test('fresh fetch does not rehabilitate a bundled fallback',async ()=>{
 const {publishedContact,refresh}=require('../scripts/refresh-canonical-pilot.cjs');
 const raw=fakeContactRaw(), id=raw.orgnr, fallback={[id]:{phone:'old fallback'}};
 assert.equal(publishedContact(raw,id,previewObservation,fallback),null);
 let touched=false;
 const x=await refresh(async url=>{
   if(new URL(url).searchParams.get('orgnr')===id)touched=true;
   throw Object.assign(Error('simulated store failure'),{name:'TimeoutError'});
 },previewObservation,fallback);
 assert.equal(touched,false);
 assert.equal(x.version,2);
 assert.deepEqual(Object.keys(x.profiles),[]);
});
test('website survives a withdrawn phone without inheriting a stale phone or source field',()=>{
 const {publishedContact}=require('../scripts/refresh-canonical-pilot.cjs');
 const raw=fakeContactRaw(), id=raw.orgnr;
 raw.contactInfo.phone=null;
 raw.contactInfo.phoneUrl=null;
 const x=publishedContact(raw,id,previewObservation,{});
 assert.equal(x.contactInfo.phoneUrl,null);
 assert.equal(x.contactInfo.website,'https://example.com/');
 assert.deepEqual(x.contactInfo.sources[0].fields,['website']);
 assert.deepEqual(x.fieldEvidenceDate,{website:'2026-12-12'});
 raw.contactInfo.sources[0].checkedAt='2026-10-12';
 const stale=publishedContact(raw,id,previewObservation,{});
 assert.equal(stale.contactInfo.website,null);
 assert.deepEqual(stale.contactInfo.sources,[]);
});
test('contact expiry is exclusive and a newly evidenced build can recover',()=>{
 const {publishedContact}=require('../scripts/refresh-canonical-pilot.cjs');
 const raw=fakeContactRaw(), id=raw.orgnr;
 const record=publishedContact(raw,id,previewObservation,{});
 const end=previewObservation+6*60*60*1000;
 const display={profile:record, observedAt:new Date(previewObservation).toISOString(), contactExpiresAt:new Date(end).toISOString()};
 assert.ok(pilot.contactFor(display,end-1).phoneUrl);
 assert.equal(pilot.contactFor(display,end).phoneUrl,null);
 assert.equal(pilot.contactFor(display,end+1).website,null);
 const next=publishedContact(raw,id,end+1,{});
 assert.ok(pilot.contactFor({profile:next,observedAt:new Date(end).toISOString(),contactExpiresAt:new Date(end+6*60*60*1000).toISOString()},end+1).website);
});
