'use strict';
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {test}=require('node:test');
const batch=require('../lib/verified-profile-batch.cjs');
const links=require('../lib/published-profile-pilot-links.cjs');
const ready=require('../lib/ready-profile-snapshot');
const inplace=require('../lib/in-place-company-profiles');
const {rows}=require('../lib/verified-profile-batch.json');
const host='https://www.orgindex.se';
const idRx=/^(?:\d{10})$/;
const format=new Intl.NumberFormat('sv-SE');
const normalize=s=>s.replace(/[ \u00a0\u202f]/g,'');
const alternate=(r,id)=>r==='/bolag/'+id?'/bolag/foretag/'+id:'/bolag/'+id;
for(const [id,row] of Object.entries(rows))test('full published-route presentation '+id,()=>{
 const html=batch.page(row.route);
 assert.ok(idRx.test(id));assert.ok(html);
 assert.equal(batch.page(alternate(row.route,id)),null);
 assert.ok(html.includes('rel="canonical" href="'+host+row.route+'"'));
 assert.match(html,/name="robots" content="index,follow"/);
 assert.ok(html.includes('href="'+row.profile.contactInfo.phoneUrl+'"'));
 assert.ok(html.includes('href="'+row.profile.contactInfo.website.replace(/&/g,'&amp;')+'"'));
 const accounts=row.profile.annualAccounts.filter(x=>x.netRevenue!=null&&x.netProfit!=null);
 assert.ok(accounts.length);
 for(const a of accounts)assert.ok(normalize(html).includes(a.periodEnd+'</th><td>'+normalize(format.format(Number(a.netRevenue)))+'</td><td>'+normalize(format.format(Number(a.netProfit)))+'</td>'));
 assert.ok(html.includes('chart-table-scroll'));
});
test('existing sitemap membership enforced and no route expansion or aliases',()=>{
 const routes=new Map(Object.entries(rows).map(([id,row])=>[id,row.route]));
 assert.doesNotThrow(()=>batch.requireMembership(routes,[]));
 const legacy=[...routes].find(([id,r])=>r==='/bolag/'+id);
 assert.ok(legacy);
 routes.set(legacy[0],alternate(legacy[1],legacy[0]));
 assert.throws(()=>batch.requireMembership(routes,[]),/matches an existing sitemap URL/);
 const right=new Map(Object.entries(rows).map(([id,row])=>[id,row.route]));
 const base=[...right].find(([id,r])=>r==='/bolag/foretag/'+id)[0];
 assert.throws(()=>batch.requireMembership(right,[base]),/matches an existing sitemap URL/);
 right.delete(base);
 assert.doesNotThrow(()=>batch.requireMembership(right,[base]));
 assert.equal(batch.page('/bolag/foretag/5000000000'),null);
});
test('only existing static files with exact canonical are replaced',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'verified-legacy-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'seo-company-pages');await fs.mkdir(dir);
 const legs=Object.entries(rows).filter(([id,row])=>row.route==='/bolag/'+id);
 await fs.writeFile(path.join(dir,'unused.html'),'unchanged');
 for(const [id,row] of legs)await fs.writeFile(path.join(dir,id+'.html'),'<link rel="canonical" href="'+host+row.route+'">');
 assert.equal(await batch.writeLegacy(root),legs.length);
 assert.equal(await fs.readFile(path.join(dir,'unused.html'),'utf8'),'unchanged');
 for(const [id] of legs)assert.match(await fs.readFile(path.join(dir,id+'.html'),'utf8'),/href="tel:\+46/);
 await fs.writeFile(path.join(dir,legs[0][0]+'.html'),'wrong route');
 await assert.rejects(batch.writeLegacy(root),/another canonical/);
});
test('same-category links use reciprocal canonical targets and protect exact match',()=>{
 const a='5569036923',b='5565792099', base='/bolag/foretag/';
 const routes=new Map([[a,base+a],[b,base+b]]);
 assert.doesNotThrow(()=>links.validatePublished(routes));
 const aliased=new Map(routes);aliased.set(a,'/bolag/'+a);
 assert.throws(()=>links.validatePublished(aliased),/pilot link pair changed/);
 assert.match(inplace.page(a),new RegExp('href="'+base+b+'"'));
 assert.match(ready.page(b),new RegExp('href="'+base+a+'"'));
 assert.match(ready.page(b),/Server snapshot already supplies verified canonical peers/);
});
test('the homepage links to a real existing full profile, not a noindex route',async()=>{
 const html=await fs.readFile(path.join(__dirname,'../index.html'),'utf8');
 assert.match(html,/href="\/bolag\/foretag\/5565304713"/);
 assert.match(inplace.page('5565304713'),/href="tel:\+46/);
});
test('Implefy keeps all six paired reporting years',()=>{
 const p=require('../lib/orgindex-ready-profiles.json')['5568531155'];
 const periods=p.annualAccounts.filter(x=>x.netRevenue!=null&&x.netProfit!=null).map(x=>x.periodEnd.slice(0,4));
 for(const y of ['2020','2021','2022','2023','2024','2025']){
  assert.ok(periods.includes(y));
  assert.ok(ready.page('5568531155').includes(y+'-12-31'));
 }
});

test('directory URLs cannot be presented as company websites even with an official label',()=>{
 const [id,row]=Object.entries(rows)[0];
 for(const domain of ['www.näringslivsregistret.se','xn--nringslivsregistret-gwb.se','sub.xn--nringslivsregistret-gwb.se.']){
   const copy=structuredClone(row),c=copy.profile.contactInfo;
   c.website='https://'+domain+'/foretag/'+id+'/';
   c.sources=[{url:c.website,name:'Företagets officiella webbplats',fields:['phone','website'],checkedAt:'2026-12-17'}];
   assert.throws(()=>batch.assertBatch({version:'2026-12-17.1',rows:{[id]:copy}}),/Directory is not an official company website/);
 }
});

test('verified replacement keeps its route; unresolved candidates remain untouched',()=>{
 const id='5565458907',row=rows[id];
 assert.match(batch.page(row.route),/href="https:\/\/internetvikings\.com\/"/);
 assert.match(batch.page(row.route),/href="tel:\+4684414499"/);
 for(const id of ['5565418653','5565426698','5563063139']){
   assert.equal(batch.page('/bolag/foretag/'+id),null);
   assert.equal(batch.page('/bolag/'+id),null);
 }
});

test('GS Material uses only its existing base route and retains four reporting years',()=>{
 const id='5566370036';
 const row=rows[id];
 assert.equal(row.route,'/bolag/foretag/'+id);
 assert.equal(ready.has(id),false);
 assert.equal(inplace.page(id),null);
 assert.deepEqual(row.profile.annualAccounts.map(a=>a.periodEnd),['2025-12-31','2024-12-31','2023-12-31','2022-12-31']);
 const routes=new Map(Object.entries(rows).filter(([key])=>key!==id).map(([key,value])=>[key,value.route]));
 assert.doesNotThrow(()=>batch.requireMembership(routes,[id]));
 assert.throws(()=>batch.requireMembership(routes,[]),/matches an existing sitemap URL/);
 routes.set(id,row.route);
 assert.throws(()=>batch.requireMembership(routes,[id]),/matches an existing sitemap URL/);
});
test('reviewed presentation remains bounded to 33 entries and 64 KiB',()=>{
 const fixture=structuredClone(require('../lib/verified-profile-batch.json'));
 assert.equal(Object.keys(fixture.rows).length,33);
 assert.doesNotThrow(()=>batch.assertBatch(fixture));
 const id='5566370036',oversize=structuredClone(fixture);
 oversize.rows[id].profile.businessDescription+='x'.repeat(65536);
 assert.throws(()=>batch.assertBatch(oversize),/outside budget/);
 fixture.rows['5000000000']=structuredClone(fixture.rows[id]);
 assert.throws(()=>batch.assertBatch(fixture),/outside budget/);
});
