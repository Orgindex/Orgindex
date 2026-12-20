'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

const component = path.join(__dirname, '../api/company-seo-extra.js');
const requireFromRoute = createRequire(component);
const source = fs.readFileSync(component, 'utf8');
const baseId = '5560485053';
const legacyId = '5594357955';
const baseRoute = '/bolag/foretag/' + baseId;
const legacyRoute = '/bolag/' + legacyId;
const periodEnd = '2026-08-31';

async function request(query, { available = true, method = 'GET', annualAccounts } = {}) {
 const calls = [];
 const company = {
  orgnr:query.orgnr, name:'Test & Företag AB', city:'Luleå', address:'Testgatan 1',
  postalCode:'97231', source:'SCB', registrationDate:'2016-03-04',
  businessDescription:'Testar <mätinstrument>.', latestEmployees:{ count:'9' },
  contactInfo:{ phone:'0920-123456', phoneUrl:'tel:+46920123456', website:'https://test.example/',
   visitingAddress:'Hamngatan & 1', deliveryAddress:'Port 4',
   sources:[{name:'Officiell kontaktsida',url:'https://test.example/kontakt',fields:['phone','website'],checkedAt:'2026-12-19'}] },
  parentCompany:{orgnr:'5566370036',name:'Test Moder AB',sourceName:'Verifierat bokslut',sourceUrl:'https://test.example/report'},
  subsidiaries:[{orgnr:'5569430720',name:'Test Dotter AB'}],
  beneficialOwnership:{status:'reported',sourceName:'Offentlig källa',sourceUrl:'https://test.example/owners',
   owners:[{name:'Ägare i provdata', controlExtent:'25 procent', privateReference:'INTERNAL-TEST'}]},
  annualAccounts:annualAccounts ?? [{periodEnd, netRevenue:'1234', netProfit:'-23', totalAssets:'4000', equity:'0'}],
 };
 const module = {exports:{}};
 runInNewContext(source, {
  module, __dirname:path.dirname(component), Buffer, console:{error(){}},
  require(name) {
   if (name === './company') return {loadDatabaseCompany:async id => {
    calls.push(id);
    if (!available) throw Error('Simulated database error');
    return company;
   }};
   if (name === '../lib/base-profile-seo') return {...requireFromRoute(name), lookup:async id =>
    id === baseId ? {orgnr:id,name:company.name,city:company.city,sni:'43210',period_end:periodEnd,
     net_revenue:company.annualAccounts.find(a=>a.periodEnd===periodEnd)?.netRevenue} : null,
   };
   return requireFromRoute(name);
  },
 }, {filename:component});
 const response = {headers:{},setHeader(k,v){this.headers[k]=v;},end(body){this.body=body;}};
 await module.exports({method,query},response);
 return {response,calls};
}

test('existing base and legacy URLs serve the full public profile and readable business facts', async () => {
 for (const [route, query] of [[baseRoute,{orgnr:baseId}],[legacyRoute,{orgnr:legacyId,legacy:'1'}]]) {
  const {response,calls} = await request(query);
  assert.equal(response.statusCode,200);
  assert.deepEqual(calls,[query.orgnr]);
  assert.match(response.body,/<meta name="robots" content="index,follow">/);
  assert.ok(response.body.includes('rel="canonical" href="https://www.orgindex.se'+route+'"'));
  assert.match(response.body,/<title>Test &amp; Företag AB – org\.nr \d{6}-\d{4} \| Orgindex<\/title>/);
  assert.match(response.body,/name="description" content="Test &amp; Företag AB i Luleå, organisationsnummer \d{6}-\d{4}\. Se bokslut, telefonnummer och hemsida\."/);
  const main = response.body.match(/<main>[\s\S]*?<\/main>/)[0];
  assert.match(main,/<time id="company-registration-date" datetime="2016-03-04">2016<\/time>/);
  assert.match(main,/Testar &lt;mätinstrument&gt;\./);
  assert.match(main,/tel:\+46920123456/);
  assert.match(main,/href="https:\/\/test.example\/"/);
  assert.match(main,/<dl class="contact-links" id="company-contact-details"><div><dt>Besöksadress<\/dt><dd>Hamngatan &amp; 1<\/dd>/);
  assert.match(main,/<dt>Godsleverans<\/dt><dd>Port 4<\/dd>/);
  assert.match(main,/id="company-contact-source">Källa: <a href="https:\/\/test.example\/kontakt"/);
  assert.match(main,/id="parent-company-link" href="\/foretag\.html\?orgnr=5566370036">Test Moder AB<\/a>/);
  assert.match(main,/id="company-subsidiaries"><li><a href="\/foretag\.html\?orgnr=5569430720">Test Dotter AB<\/a>/);
  assert.match(main,/id="beneficial-owners-list"><div><dt>Ägare i provdata<\/dt><dd>Kontroll: 25 procent<\/dd><\/div>/);
  assert.doesNotMatch(response.body,/INTERNAL-TEST/);
  assert.match(main,/Verifierade bokslut från Bolagsverket/);
  assert.match(main,/<th>Eget kapital<\/th>/);
  assert.match(main,/2026-08-31/);
  assert.equal((response.body.match(/src="\/orgindex-analytics\.js"/g) ?? []).length,1);
 }
});

test('the established address continues to serve published facts when the live profile fails', async () => {
 const {response:base} = await request({orgnr:baseId},{available:false});
 const {response:legacy} = await request({orgnr:legacyId,legacy:'1'},{available:false});
 assert.equal(base.statusCode,200);
 assert.equal(legacy.statusCode,200);
 assert.match(base.body,/Företaget i korthet/);
 assert.match(base.body,/<td>1\s234<\/td>/);
 assert.match(legacy.body,/Företaget i korthet/);
 assert.match(legacy.body,/NT i Luleå AB/);
 assert.equal((legacy.body.match(/src="\/orgindex-analytics\.js"/g) ?? []).length,1);
 for (const legacy of ['1','pilot']) {
  const {response,calls} = await request({orgnr:'5000000000',legacy});
  assert.equal(response.statusCode,404);
  assert.equal(calls.length,0);
 }
 const {response:head} = await request({orgnr:legacyId,legacy:'1'},{method:'HEAD'});
 assert.equal(head.statusCode,200);
 assert.equal(head.body,undefined);
});

test('a base profile with a missing turnover still renders its other accounts in the full view', async () => {
 const {response} = await request({orgnr:baseId}, {annualAccounts:[{
  periodEnd, netRevenue:null, netProfit:'-41738', totalAssets:'178882', equity:'138582',
 }]});
 assert.equal(response.statusCode,200);
 assert.match(response.body,/Företaget i korthet/);
 assert.match(response.body,/<td>Uppgift saknas<\/td><td>[−-]41\s738<\/td>/);
});

test('the legacy view retains its prior verified period when the live lookup returns only newer accounts', async () => {
 const {response} = await request({orgnr:legacyId,legacy:'1'}, {annualAccounts:[{
  periodEnd:'2026-09-30',netRevenue:'5000',netProfit:'400',
 }]});
 assert.equal(response.statusCode,200);
 assert.match(response.body,/Företaget i korthet/);
 assert.match(response.body,/<th scope="row">2026-08-31<\/th><td>1\s124\s843<\/td><td>219\s136<\/td>/);
 assert.match(response.body,/<th scope="row">2026-09-30<\/th><td>5\s000<\/td><td>400<\/td>/);
});
