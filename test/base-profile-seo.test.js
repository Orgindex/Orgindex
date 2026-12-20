'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const base = require('../lib/base-profile-seo');

function idFor(n) {
 const prefix = '556' + String(n).padStart(6,'0');
 for(let i=0;i<10;i++) if (base.validId(prefix+i)) return prefix+i;
 throw Error('cannot generate test orgnr');
}
test('preserves 400k published base profiles and appends beyond the former limit', async () => {
 const existing = new Map(Array.from({length: 100}, (_,i) => [idFor(i), '/bolag/' + idFor(i)]));
 const previous = Array.from({length: 400000}, (_,i) => idFor(i+101));
 const rows = [idFor(99), idFor(100), idFor(101), idFor(400101)].map(orgnr => ({orgnr}));
 const selected = await base.selectIds({query: async (sql, params) => {
  assert.match(sql,/c.orgnr > \$1/); assert.match(sql,/c.source = 'SCB'/);
  assert.deepEqual(params,['0000000000',5000]);
  return {rows};
 }}, existing, 400002, previous);
 assert.deepEqual(selected.slice(0,400000),previous);
 assert.deepEqual(selected.slice(400000),[idFor(100),idFor(400101)]);
 assert.equal(selected.length,400002);
 assert.ok(selected.every(id => !existing.has(id) && base.validId(id)));
 const dir = await fs.mkdtemp(path.join(os.tmpdir(),'base-seo-test-'));
 try {
  assert.deepEqual(await base.writeSitemaps(dir,selected), {profiles:400002,parts:17});
  const index = await fs.readFile(path.join(dir,'sitemap-bolag-base.xml'),'utf8');
  assert.equal((index.match(/<sitemap>/g)||[]).length,17);
  const all = [];
  for(let i=1;i<=17;i++) {
   const xml = await fs.readFile(path.join(dir,'sitemap-bolag-base-'+i+'.xml'),'utf8');
   const part = [...xml.matchAll(/<loc>https:\/\/www\.orgindex\.se\/bolag\/foretag\/(\d{10})<\/loc>/g)].map(m=>m[1]);
   assert.equal(part.length,i===17?2:25000); all.push(...part);
  }
  assert.equal(new Set(all).size,400002);
  assert.deepEqual(all,selected);
 } finally { await fs.rm(dir,{recursive:true,force:true}); }
});
test('refuses incomplete selection and duplicate sitemap IDs', async () => {
 await assert.rejects(base.selectIds({query:async(_, [cursor])=>({rows:cursor==='0000000000'?[{orgnr:idFor(1)}]:[]})},new Map(),2), /Not enough/);
 await assert.rejects(base.writeSitemaps('/tmp',[idFor(1),idFor(1)]),/Invalid/);
});
test('keeps published IDs even when the target is lower and recognizes same-address promotions', async () => {
 const retained = [idFor(1),idFor(2),idFor(3)];
 const sameRoute = new Map([[retained[0],'/bolag/foretag/'+retained[0]]]);
 const changedRoute = new Map([[retained[0],'/bolag/'+retained[0]]]);
 const client = {query:async()=>{throw Error('Unexpected database query');}};
 assert.deepEqual(await base.selectIds(client,sameRoute,1,retained),retained.slice(1));
 await assert.rejects(base.selectIds(client,changedRoute,1,retained),/Published company URL changed/);
});
test('base profile uses real identity and escaped, accurate fields', () => {
 const id=idFor(1);
 const result=base.page(id,{orgnr:id,name:'Test & <Company>',city:'Gothenburg',sni:'43210'},{'43210':'Elinstallationer'});
 assert.match(result,/<meta name="robots" content="index,follow">/);
 assert.ok(result.includes('https://www.orgindex.se/bolag/foretag/'+id));
 assert.match(result,/Test &amp; &lt;Company&gt;/);
 assert.match(result,/Elinstallationer/); assert.match(result,/Källa: SCB/);
 assert.ok(!result.includes('Nettoomsättning'));
 assert.doesNotMatch(result, /Postadress|Registrerat|Senaste tillgängliga bokslut/);
 assert.throws(()=>base.page(id,{orgnr:idFor(2)},{}),/Invalid/);
});
test('base profile serves source-backed registration, postal address and financial values as HTML', () => {
 const id = idFor(1);
 const company = {
  orgnr: id, name: 'Testbolag AB', city: 'Göteborg', sni: '43210',
  address: 'A & B 1', postal_code: '41101', registration_date: '2016-03-04',
  period_end: '2025-08-31', net_revenue: '0', net_profit: '-1234.5', total_assets: '9999999999999999',
 };
 const html = base.page(id, company, {});
 assert.match(html, /<dt>Postadress<\/dt><dd>A &amp; B 1, 41101 Göteborg<\/dd>/);
 assert.match(html, /<dt>Registrerat<\/dt><dd><time datetime="2016-03-04">2016<\/time><\/dd>/);
 assert.match(html, /<time datetime="2025-08-31">2025-08-31<\/time>/);
 assert.match(html, /<dt>Nettoomsättning<\/dt><dd>0 kr<\/dd>/);
 assert.match(html, /<dt>Årets resultat<\/dt><dd>[−-]1\s234,5 kr<\/dd>/);
 assert.match(html, /<dt>Summa tillgångar<\/dt><dd>9\s999\s999\s999\s999\s999 kr<\/dd>/);
 assert.doesNotMatch(html, /Eget kapital/);
 assert.match(html, /Källa: Bolagsverket/);
});
