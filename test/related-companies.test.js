'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
 getRelated, normalizeCity, render, shardFor,
} = require('../related-companies');
const {
 buildGroups, enrichSeoPage, readSnapshot, writeSnapshot,
} = require('../scripts/build-related-companies');
const { findRelated } = require('../lib/related-company-snapshot.cjs');

const kyl = { orgnr:'5566733472', sni:'43.221', industryName:'Värme- och sanitetsarbeten' };
const newCompany = { orgnr:'5568519754', sni:'43.320', industryName:'Byggnadssnickeriarbeten' };
const candidate = (orgnr, name, extra = {}) => ({code:'43320',city:'LERUM',orgnr,name,...extra});

test('same exact industry and post town, with Swedish accents and no fallback to another town', () => {
 const data = buildGroups([
  candidate('5569430720','Rätt bolag',{canonical:true}),
  candidate('5569592099','Fel postort',{city:'Floda'}),
  candidate('5569901803','Fel SNI',{code:'43210'}),
  candidate('5561056986','Svenskt ortnamn',{city:'Göteborg'}),
  candidate('5563005734','Decomposed city',{city:'  GO\u0308TEBORG  '}),
 ]);
 assert.deepEqual(getRelated(newCompany,' Lerum ',data).peers, [
  {id:'5569430720',name:'Rätt bolag',href:'/bolag/5569430720'},
 ]);
 assert.equal(normalizeCity('  O\u0308stra   Fro\u0308lunda  '),'östra frölunda');
 assert.equal(getRelated(newCompany,'GÖTEBORG',data).peers.length,2);
 assert.equal(getRelated(newCompany,'Goteborg',data).peers.length,0);
 assert.equal(shardFor('43320|'+normalizeCity('Go\u0308teborg')),shardFor('43320|göteborg'));
});

test('excludes self and duplicate candidates, with at most four named peers', () => {
 const group = [newCompany.orgnr, '5569430720','5569430720','5569592099','5569901803','5569296469','5564279395'];
 const peers = getRelated(newCompany,'Lerum',buildGroups(group.map(id=>candidate(id,id)))).peers;
 assert.deepEqual(peers.map(peer=>peer.id),['5569430720','5569592099','5569901803','5569296469']);
 assert.match(peers[0].href,/^\/foretag\.html\?orgnr=/);
});

test('keeps pilot suggestions and the verified secondary SNI for Svensk Kylservice', () => {
 const related = getRelated(kyl,'Göteborg');
 assert.equal(related.key,'43223|göteborg');
 assert.equal(related.peers.length,4);
 assert.equal(related.secondary,true);
 assert.match(related.href,/bransch=43223/);
 assert.equal(getRelated({...kyl,sni:'43210'},'Göteborg').secondary,false);
});

test('skips missing, broad, personal and invalid data', () => {
 assert.equal(getRelated({...kyl,orgnr:'N/A'},'Göteborg'),null);
 assert.equal(getRelated({...kyl,orgnr:'9010011234'},'Göteborg'),null);
 assert.equal(getRelated({...kyl,sni:'00000'},'Göteborg'),null);
 assert.equal(getRelated(kyl,''),null);
 assert.equal(getRelated({...newCompany,industryName:'Övrig verksamhet'},'Lerum'),null);
 assert.deepEqual(buildGroups([
  candidate('9010011234','Privat person'),
  candidate('5569430720','Utan SNI',{code:'00000'}),
  candidate('5569296469','Utan ort',{city:' '}),
 ]),{__proto__:null});
});

function mockDocument(embedded = false) {
 function node() {
  return {children:[],textContent:'',hidden:true,append(child){this.children.push(child);},replaceChildren(...args){this.children=args;}};
 }
 const els = Object.fromEntries(['h2','p','ul','.related-search'].map(key=>[key,node()]));
 const section = node();
 section.querySelector = key => els[key];
 return { section, els, document: { getElementById:()=>section,
  documentElement:{classList:{contains:()=>embedded}},createElement:node } };
}

test('dynamic profile reads exactly one static shard, renders safe text and does not add duplicate links', async () => {
 const page = mockDocument();
 let requests = 0;
 const name = '<script>example</script>';
 const load = async url => {
  requests++;
  assert.equal(url,'/related-index/v1/'+shardFor('43320|lerum')+'.json');
  return {ok:true,json:async()=>({version:1,groups:{'43320|lerum':[
   ['5569430720',name,2],['5569430720','Duplicate'],[newCompany.orgnr,'Self'],
  ]}})};
 };
 await render(newCompany,'Lerum',page.document,load);
 assert.equal(requests,1);
 assert.equal(page.section.hidden,false);
 assert.equal(page.els.ul.children.length,1);
 assert.equal(page.els.ul.children[0].children[0].textContent,name);
 assert.equal(page.els.ul.children[0].children[0].href,'/bolag/foretag/5569430720');
 assert.match(page.els['.related-search'].href,/ort=Lerum/);
});

test('keeps pilot matches during CDN failure, but trusts an empty group in a valid snapshot', async () => {
 const page = mockDocument();
 await render(kyl,'Göteborg',page.document,async()=>{throw new Error('timeout');});
 assert.equal(page.els.ul.children.length,4);
 await render(kyl,'Göteborg',page.document,async()=>({ok:true,json:async()=>({version:1,groups:{}})}));
 assert.equal(page.els.ul.children.length,0);
 assert.equal(page.section.hidden,false);
 assert.equal(page.els.ul.hidden,true);
 assert.match(page.els['.related-search'].href,/liknande=5566733472/);
});

test('embedded profiles and unusable groups cause no network request', async () => {
 let requests = 0;
 const load = async () => {requests++;};
 await render(newCompany,'',mockDocument().document,load);
 await render(newCompany,'Lerum',mockDocument(true).document,load);
 assert.equal(requests,0);
});

test('static SEO pages get escaped links and keep existing content and canonical', () => {
 const source = '<link rel="canonical" href="/bolag/5568519754"><main><h1>Original</h1></main>';
 const profile = {orgnr:newCompany.orgnr,code:'43320',city:'LERUM'};
 const routes = new Map([['5569430720','/bolag/foretag/5569430720']]);
 const result = enrichSeoPage(source,profile,buildGroups([
  candidate('5569430720','A & B <C>',{canonical:true}),
 ],routes),routes);
 assert.match(result,/<link rel="canonical" href="\/bolag\/5568519754">/);
 assert.match(result,/<h1>Original<\/h1>/);
 assert.match(result,/href="\/bolag\/foretag\/5569430720"/);
 assert.match(result,/A &amp; B &lt;C&gt;/);
 assert.equal(enrichSeoPage(source,profile,{},routes),source);
});

test('snapshot writes all cacheable shards and enriches only mapped static pages', async () => {
 const output = await fs.mkdtemp(path.join(os.tmpdir(),'orgindex-related-'));
 try {
  const page = path.join(output,'page.html');
  await fs.writeFile(page,'<main>Original</main>');
  const stats = await writeSnapshot(output,new Map([[newCompany.orgnr,[page]]]),{
   candidates:[candidate('5569430720','Any'),candidate('5569296469','Legacy'),candidate('5568519754','Self')],
   profiles:[{orgnr:newCompany.orgnr,code:'43320',city:'LERUM'}],
  },new Map([['5569430720','/bolag/foretag/5569430720'],['5569296469','/bolag/5569296469']]));
  assert.equal(stats.groups,1);
  assert.equal(stats.enriched,1);
  const index = path.join(output,'related-index','v1');
  assert.equal((await fs.readdir(index)).length,256);
  const payload = JSON.parse(await fs.readFile(path.join(index,shardFor('43320|lerum')+'.json'),'utf8'));
  assert.deepEqual(payload,{version:1,groups:{'43320|lerum':[['5569430720','Any',2],['5569296469','Legacy',1],['5568519754','Self']]}});
  const found = findRelated({...newCompany,city:'LERUM'},index);
  assert.deepEqual(found.peers.map(peer=>peer.href),['/bolag/foretag/5569430720','/bolag/5569296469']);
  assert.equal(findRelated({...newCompany,city:'Floda'},index)?.peers.length ?? 0,0);
  assert.match(await fs.readFile(page,'utf8'),/Liknande företag i Lerum/);
 } finally {
  await fs.rm(output,{recursive:true,force:true});
 }
});

test('snapshot is read-only and rolls back when the query fails', async () => {
 const calls = [];
 const fakeClient = {query:async sql=>{
  calls.push(sql);
  if (sql.includes('WITH preferred')) throw Error('test failure');
 }};
 await assert.rejects(readSnapshot(fakeClient,[]),/test failure/);
 assert.equal(calls[0],'BEGIN READ ONLY');
 assert.match(calls[1],/statement_timeout/);
 assert.equal(calls.at(-1),'ROLLBACK');
});
