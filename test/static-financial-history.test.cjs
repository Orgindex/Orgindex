'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {test}=require('node:test');
const {appendHistory,writePilot}=require('../lib/static-financial-history.cjs');
const pilot=require('../lib/static-financial-history.json');
const root=path.join(__dirname,'..');
async function input(id){
 return fs.readFile(path.join(root,pilot[id].folder,id+'.html'),'utf8');
}
const repeated='<section id="existing-related"><a href="/bolag/5565120432">Existing related</a></section>';
for(const [id,item] of Object.entries(pilot))test('existing short canonical '+id,async()=>{
 const original=(await input(id)).replace('</main>',repeated+'</main>');
 const html=appendHistory(original,id,item.periods);
 assert.equal((html.match(/<svg /g)||[]).length,2);
 assert.doesNotMatch(html,/<script\b/);
 assert.equal(html.replace(/<section id="static-financial-history"[\s\S]+?<\/section>/,''),original);
 for(const [start,end,r,p] of item.periods){
  const money=n=>new Intl.NumberFormat('sv-SE').format(Number(n));
  assert.ok(html.includes('<td>'+start+'</td><th scope="row">'+end+'</th><td>'+money(r)+'</td><td>'+money(p)+'</td>'));
 }
 assert.match(html,new RegExp(item.periods.length+' bokslutsperiod'));
 assert.match(html,/<svg[^>]+role="img"/);
 assert.doesNotMatch(html,/source_document_id/);
 const signed=html.includes('fill="#ab452e"');
 assert.equal(signed,item.periods.some(x=>Number(x[2])<0||Number(x[3])<0));
});
test('a genuine zero renders, but a missing year does not become a zero row',async()=>{
 const id='5593906935', original=await input(id);
 const [first,,,,last]=structuredClone(pilot[id].periods);
 first[2]='0';
 const html=appendHistory(original,id,[first,last]);
 assert.match(html,/<circle[^>]+/);
 assert.match(html,/Inga uppgifter visas för 2023, 2024, 2025/);
 assert.equal((html.match(/<th scope="row">/g)||[]).length,2);
});
test('rejects invalid source, missing value, wrong canonical and duplicate insertion',async()=>{
 const id='5561592048', original=await input(id);
 const sample=pilot[id].periods;
 for(const [idx,value] of [[0,'2026-02-31'],[2,null],[3,'<script>'],[4,'unknown']]){
  const bad=structuredClone(sample);bad[0][idx]=value;
  assert.throws(()=>appendHistory(original,id,bad),/Invalid paired period/);
 }
 assert.throws(()=>appendHistory(original,id,[]),/Invalid history budget/);
 assert.throws(()=>appendHistory(original,'5593906935',sample),/Unexpected legacy/);
 assert.throws(()=>appendHistory(appendHistory(original,id,sample),id,sample),/Unexpected legacy/);
});
test('build requires exact sitemap membership and changes only the two chosen files',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'history-pilot-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const pages=new Map(),routes=new Map();
 for(const [id,item] of Object.entries(pilot)){
  const file=path.join(dir,item.folder,id+'.html');
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,await input(id));
  pages.set(id,[file]);routes.set(id,'/bolag/'+id);
 }
 const n=path.join(dir,'seo-company-pages','unrelated.html');
 await fs.writeFile(n,'unaffected');
 const bad=new Map(routes);bad.set('5593906935','/bolag/foretag/5593906935');
 await assert.rejects(writePilot(dir,pages,bad),/canonical mismatch/);
 for(const [id,[file]] of pages)assert.equal(await fs.readFile(file,'utf8'),await input(id));
 assert.equal(await writePilot(dir,pages,routes),2);
 assert.equal(await fs.readFile(n,'utf8'),'unaffected');
});
