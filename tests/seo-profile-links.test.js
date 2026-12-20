'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { relatedCompanyItem, readPublishedRoutes } = require('../lib/seo-profile-links');
const { enrichSeoPage, groupSql, readSnapshot } = require('../scripts/build-related-companies');
const handler = require('../api/company-seo-extra');
const root = path.join(__dirname, '..');

async function repositoryManifest() {
 const xml = await fs.readFile(path.join(root, 'sitemap-bolag.xml'), 'utf8');
 // Local fixture: manifests from GitHub, not all 10k physical files.
 const pages = new Set(Array.from(xml.matchAll(/<loc>https:\/\/www\.orgindex\.se\/bolag\/(\d{10})<\/loc>/g), m => m[1]));
 return readPublishedRoutes(root, pages);
}
async function request(query, method='GET') {
 const result = { headers: {} };
 const response = {
  set statusCode(code) { result.code=code; },
  setHeader(key,value) { result.headers[key.toLowerCase()]=value; },
  end(body) { result.body=body; },
 };
 await handler({method,query},response);
 return result;
}
const route = (id, extra=false) => '/bolag/' + (extra ? 'foretag/' : '') + id;
const hrefs = html => Array.from(html.matchAll(/<a\b[^>]*href="([^"]+)"/g), m=>m[1]);

test('primary link always retains existing full profile; static canonical is separate', () => {
 const id='5561592048';
 const html=relatedCompanyItem(id,'Stolpes Bil & Maskin',route(id));
 assert.deepEqual(hrefs(html),['/foretag.html?orgnr='+id,route(id)]);
 assert.match(html,/rel="nofollow"/);
 assert.match(html,/Stolpes Bil &amp; Maskin/);
 assert.match(html,/href="\/bolag\/5561592048" aria-label="Bokslut och grunduppgifter/);
});

test('extra canonical uses the existing /bolag/foretag route', () => {
 const id='5569430720';
 assert.deepEqual(hrefs(relatedCompanyItem(id,'Lerum Bygg',route(id,true))),
  ['/foretag.html?orgnr='+id,route(id,true)]);
});

test('unpublished peer remains accessible without inventing a canonical URL', () => {
 const id='5569296469';
 for (const invalid of [undefined, '/bolag/5561592048', 'javascript:alert(1)', 'https://other.invalid']) {
  assert.deepEqual(hrefs(relatedCompanyItem(id,'Test',invalid)),['/foretag.html?orgnr='+id]);
 }
});

test('input validation and HTML escaping', () => {
 assert.equal(relatedCompanyItem('9001011234','Personal ID','/bolag/9001011234'),'');
 assert.equal(relatedCompanyItem('5569430720<script>','Test',''), '');
 const html=relatedCompanyItem('5569430720','A < B & "C"','/bolag/foretag/5569430720');
 assert.doesNotMatch(html,/<script>|A < B/);
 assert.match(html,/A &lt; B &amp; &quot;C&quot;/);
});

test('all 100,229 repository sitemap URLs are unique with exact canonical route', async () => {
 const routes=await repositoryManifest();
 assert.equal(routes.size,100229);
 assert.equal([...routes.values()].filter(x=>/^\/bolag\/\d{10}$/.test(x)).length,10000);
 assert.equal([...routes.values()].filter(x=>/^\/bolag\/foretag\/\d{10}$/.test(x)).length,90229);
 assert.equal(routes.get('5561592048'),route('5561592048'));
 assert.equal(routes.get('5569430720'),route('5569430720',true));
 assert.doesNotThrow(()=>handler.validateRelatedRoutes(routes));
});

test('static sitemap entry without a corresponding copied SEO file fails the guard', async () => {
 await assert.rejects(readPublishedRoutes(root,new Set()),/unpublished URL/);
});

test('stale extra route in related group fails deployment guard', async () => {
 const routes=await repositoryManifest();
 routes.delete('5566463039');
 assert.throws(()=>handler.validateRelatedRoutes(routes),/no longer published/);
});

test('static renderer uses canonical membership rather than guessing; keeps original robots/canonical', async () => {
 const routes=await repositoryManifest();
 const source=await fs.readFile(path.join(root,'seo-pilot-pages/5561592048.html'),'utf8');
 // Synthetic same-city/SNI peer group tests the renderer, not real industry relationships.
 const profile={orgnr:'5561592048',code:'43210',city:'Göteborg'};
 const groups={'43210|göteborg':[
  ['5566733472','Static & peer',1],['5569430720','Extra peer'],
  ['5561234567','Unpublished peer'],
 ]};
 // Explicit removal ensures the third peer is treated as unpublished independent of source snapshot.
 routes.delete('5561234567');
 const result=enrichSeoPage(source,profile,groups,routes);
 assert.match(result,/<meta name="robots" content="index,follow">/);
 assert.match(result,/<link rel="canonical" href="https:\/\/www.orgindex.se\/bolag\/5561592048">/);
 for (const link of ['/foretag.html?orgnr=5566733472',route('5566733472'),'/foretag.html?orgnr=5569430720',route('5569430720',true),'/foretag.html?orgnr=5561234567']) assert.ok(hrefs(result).includes(link),link);
 assert.ok(!hrefs(result).includes(route('5561234567')));
 assert.ok(!hrefs(result).includes(route('5561234567',true)));
 assert.match(result,/Static &amp; peer/);
});

test('Svensk Kylservice live peer example: one published extra SEO route and three full-only links', async () => {
 const routes=await repositoryManifest();
 const source=await fs.readFile(path.join(root,'seo-pilot-pages/5566733472.html'),'utf8');
 const profile={orgnr:'5566733472',code:'43221',city:'Göteborg'};
 const peers=[
  ['5164123290','AXIMA CONCEPT Sweden Filial'],
  ['5562262419','Carrier Refrigeration Sweden AB'],
  ['5562606482','EB Kylservice i Väst AB'],
  ['5566698451','Kyl-Effekt AB']
 ];
 const result=enrichSeoPage(source,profile,{'43223|göteborg':peers},routes);
 assert.match(result,/EB Kylservice i Väst AB/);
 for (const [id] of peers) assert.ok(hrefs(result).includes('/foretag.html?orgnr='+id));
 assert.deepEqual(hrefs(result).filter(href=>href.startsWith('/bolag/')),['/bolag/foretag/5562606482']);
});

test('actual extra fixture (Lerum) HTML: 200, canonical, robots, full profile and crawlable peers', async () => {
 const routes=await repositoryManifest();
 const id='5569430720';
 const result=await request({orgnr:id});
 assert.equal(result.code,200);
 assert.equal(result.headers['x-robots-tag'],undefined);
 assert.match(result.headers['cache-control'],/s-maxage=86400/);
 assert.match(result.body,/<meta name="robots" content="index,follow">/);
 assert.ok(result.body.includes('rel="canonical" href="https://www.orgindex.se'+route(id,true)+'"'));
 assert.ok(hrefs(result.body).includes('/foretag.html?orgnr='+id));
 assert.ok(hrefs(result.body).includes('/foretag.html?orgnr=5569296469'));
 assert.ok(hrefs(result.body).includes(route('5569296469',true)));
 for(const href of hrefs(result.body).filter(x=>x.startsWith('/bolag/'))) assert.equal(routes.get(href.slice(-10)),href);
});

test('all three extra XML endpoints emit 30,000 canonical destinations and correct cache policy', async () => {
 for(const part of ['1','2','3']){
  const result=await request({part});
  assert.equal(result.code,200);
  assert.match(result.headers['content-type'],/application\/xml/);
  assert.equal((result.body.match(/<loc>/g)||[]).length,30000);
  assert.doesNotMatch(result.body,/foretag\.html|seo-company-pages/);
  assert.ok(result.body.endsWith('</urlset>\n'));
  assert.equal(result.headers['x-robots-tag'],undefined);
 }
});

test('missing company 404, invalid query 404 and HEAD no body', async () => {
 for(const query of [{orgnr:'5000000000'},{orgnr:'invalid'},{orgnr:'5569430720',part:'1'}]){
  const result=await request(query);assert.equal(result.code,404);
  assert.equal(result.headers['x-robots-tag'],'noindex');
  assert.equal(result.headers['cache-control'],'no-store');
 }
 const head=await request({orgnr:'5569430720'},'HEAD');
 assert.equal(head.code,200);assert.equal(head.body,undefined);
});

test('build snapshot retains exactly two SELECTs, read-only transaction and existing bounds', async () => {
 const calls=[];
 const client={query:async(sql,args)=>{
  calls.push({sql,args});
  if(sql===groupSql)return{rows:[{orgnr:'5561592048'}]};
  if(sql.includes('FROM orgindex_company_details WHERE'))return{rows:[{orgnr:'5561592048'}]};
  return {rows:[]};
 }};
 await readSnapshot(client,['5561592048']);
 assert.equal(calls.filter(x=>/\bSELECT\b/.test(x.sql)).length,2);
 assert.equal(calls[0].sql,'BEGIN READ ONLY');
 assert.equal(calls.at(-1).sql,'COMMIT');
 assert.equal(calls.find(x=>x.sql===groupSql).args[3],350001);
 assert.ok(calls.some(x=>x.sql.includes('35s')));
});

test('redirect rules, HTTP robots headers and full profile remain unchanged by the fix', async () => {
 const cfg=JSON.parse(await fs.readFile(path.join(root,'vercel.json'),'utf8'));
 assert.ok(cfg.headers.every(x=>!x.source.startsWith('/bolag/')));
 assert.ok(cfg.headers.some(x=>x.source==='/api/company-seo-extra'&&x.headers.some(h=>h.key==='X-Robots-Tag'&&h.value.includes('noindex'))));
 const full=await fs.readFile(path.join(root,'foretag.html'),'utf8');
 assert.match(full,/<meta name="robots" content="noindex">/);
 assert.match(full,/\/api\/company\?orgnr=/);
 const robots=await fs.readFile(path.join(root,'robots.txt'),'utf8');
 assert.match(robots,/Disallow:\n/);
 assert.match(robots,/sitemap-bolag-extra.xml/);
});
