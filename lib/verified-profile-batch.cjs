'use strict';

const fs = require('node:fs/promises');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const {render} = require('./canonical-company.cjs');
const {validate} = require('./ready-profile-snapshot');
const {rows, version} = require('./verified-profile-batch.json');
const dynamic = '/bolag/foretag/';
const legacy = '/bolag/';
const MAX_ROWS = 32;
const MAX_BYTES = 64 * 1024;
const MAX_CACHE = 32;
const host = 'https://www.orgindex.se';
const idRx = /^5\d{9}$/;
// A directory listing is not first-party evidence, even when it contains the exact orgnr.
const DIRECTORY_HOSTS = new Set(['xn--nringslivsregistret-gwb.se']);
function isDirectory(raw) {
 const host = new URL(raw).hostname.toLowerCase().replace(/\.+$/, '');
 return [...DIRECTORY_HOSTS].some(domain => host === domain || host.endsWith('.' + domain));
}
const cache = new Map();
let template;

function assertBatch(batch = {rows, version}) {
 if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(batch.version) ||
    !Object.keys(batch.rows).length || Object.keys(batch.rows).length > MAX_ROWS ||
    Buffer.byteLength(JSON.stringify(batch)) > MAX_BYTES) throw Error('Verified presentation batch outside budget');
 for (const [id, row] of Object.entries(batch.rows)) {
   if (!idRx.test(id) || ![legacy + id, dynamic + id].includes(row.route)) throw Error('Invalid verified route');
   validate(row.profile, id);
   const contact = row.profile.contactInfo;
   if ([contact.website, ...contact.sources.map(source => source.url)].some(isDirectory))
     throw Error('Directory is not an official company website');
 }
}
assertBatch();

function key(p) {
 const sni=String(p.sni || '').replace('.', '');
 const city=String(p.city || '').normalize('NFC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('sv-SE');
 return /^\d{5}$/.test(sni) && sni !== '00000' && city ? sni + '|' + city : '';
}
function makePeers(row, entries=Object.values(rows)) {
 const group=key(row.profile);
 if(!group)return [];
 return entries.filter(peer=>peer.route!==row.route&&key(peer.profile)===group)
  .sort((a,b)=>a.route.localeCompare(b.route)).slice(0,4)
  .map(peer=>[peer.route, peer.profile.name]);
}
function page(route) {
 const id = route.split('/').at(-1);
 const row = Object.hasOwn(rows,id) ? rows[id] : null;
 if (!row || row.route !== route) return null;
 if (!cache.has(route)) {
  template ||= readFileSync(path.join(__dirname,'../foretag.html'),'utf8');
  const html = render(template, route, row.profile, makePeers(row)).html;
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(route,html);
 }
 return cache.get(route);
}
function requireMembership(routes, baseIds) {
 const base = new Set(baseIds);
 for(const [id,row] of Object.entries(rows)) {
   const expected=routes.get(id) || (base.has(id)?dynamic+id:null);
   if(expected!==row.route || (routes.has(id)&&base.has(id))) throw Error('Verified profile no longer matches an existing sitemap URL: '+id);
 }
}
async function writeLegacy(output) {
 let changed=0;
 for(const [id,row] of Object.entries(rows)) {
  if(row.route!==legacy+id)continue;
  const file=path.join(output,'seo-company-pages',id+'.html');
  const original=await fs.readFile(file,'utf8');
  if(!original.includes('rel="canonical" href="'+host+row.route+'"')) throw Error('Existing legacy page has another canonical: '+id);
  await fs.writeFile(file,page(row.route));
  changed++;
 }
 return changed;
}
module.exports={page,assertBatch,requireMembership,writeLegacy,makePeers};
