'use strict';
// Offline release preflight. It cannot change a queue, a sitemap or any data.
// Input is a versioned, bounded export with source metadata, not page traffic.
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const ORG = /^5\d{9}$/;
const URL = /^https:\/\/www\.orgindex\.se(\/bolag\/(?:foretag\/)?(\d{10}))$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^-?\d+(?:\.\d+)?$/;
const MAX_RECORDS = 1600;
const MAX_PARTS = 32;
const MAX_PART_BYTES = 5 * 1024 * 1024;
const MAX_LINKS = 50000;
const REQUIRED_MAPS = ['sitemap-bolag.xml','sitemap-ready-profiles.xml',
  ...Array.from({length:3},(_,i)=>'sitemap-bolag-extra-'+(i+1)+'.xml'),
  ...Array.from({length:16},(_,i)=>'sitemap-bolag-base-'+(i+1)+'.xml')];
function partsIndex(maps, wanted) {
  if (!maps || Object.keys(maps).length !== REQUIRED_MAPS.length ||
      Object.keys(maps).length > MAX_PARTS ||
      REQUIRED_MAPS.some(name => !Object.hasOwn(maps,name))) throw Error('Incomplete map set');
  const index = new Map(), hash = createHash('sha256');
  for (const [file, xml] of Object.entries(maps).sort(([a],[b])=>a.localeCompare(b))) {
    if (typeof xml !== 'string' || Buffer.byteLength(xml) > MAX_PART_BYTES ||
        !/<urlset\b/.test(xml) || !/<\/urlset>\s*$/.test(xml) || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('Invalid map: '+file);
    hash.update(JSON.stringify(file)); hash.update(xml);
    let links = 0;
    for (const m of xml.matchAll(/<loc>\s*([^<>\s]+)\s*<\/loc>/g)) {
      if (++links > MAX_LINKS) throw Error('Too many links: '+file);
      const u = URL.exec(m[1]);
      if (!u) throw Error('Unexpected published URL: '+file);
      if (!wanted.has(u[2])) continue; // only retain bounded candidate membership
      const old = index.get(u[2]);
      index.set(u[2], old ? {duplicate:true} : {file,path:u[1]});
    }
    if (links === 0 || links !== (xml.match(/<loc\b/g) || []).length) throw Error('Empty or malformed map: '+file);
  }
  return {index, hash:hash.digest('hex')};
}
function day(s) {
  if (typeof s !== 'string' || !DATE.test(s)) return false;
  const time = Date.parse(s+'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === s;
}
function traced(a, id) {
  return a.orgnr===id && a.source==='Bolagsverket' && a.scope==='company' && a.currency==='SEK' &&
    typeof a.documentId==='string' && /^[a-f0-9-]{36}$/i.test(a.documentId) &&
    day(a.periodStart) && day(a.periodEnd) && a.periodStart <= a.periodEnd &&
    [a.revenue,a.profit].every(x=>typeof x==='string' && MONEY.test(x));
}
function select({maps,records,alreadyComplete,codeRevision,checkpoint=null,limit=8,scanLimit=100}) {
  if (!Array.isArray(records) || records.length>MAX_RECORDS ||
      !/^[a-f0-9]{40}$/.test(codeRevision??'') ||
      !Number.isInteger(limit) || limit<1 || limit>10 ||
      !Number.isInteger(scanLimit) || scanLimit<1 || scanLimit>200 ||
      !Array.isArray(alreadyComplete) || alreadyComplete.some(id=>!ORG.test(id))) throw Error('Invalid selection input');
  const sorted=[...records].sort((a,b)=>a.orgnr.localeCompare(b.orgnr)), ids=new Set();
  for(const r of sorted) {
    if (!ORG.test(r.orgnr) || ids.has(r.orgnr)) throw Error('Invalid or duplicate candidate');
    ids.add(r.orgnr);
  }
  const {index,hash} = partsIndex(maps,ids);
  const known=new Set(alreadyComplete);
  const fingerprint=createHash('sha256').update(JSON.stringify([codeRevision,hash,sorted,[...known].sort()])).digest('hex');
  if (checkpoint && (checkpoint.fingerprint!==fingerprint || !ids.has(checkpoint.after))) throw Error('Stale checkpoint');
  const candidates=[], held={}; let checked=0, after=checkpoint?.after??'';
  const skip=reason=>held[reason]=(held[reason]??0)+1;
  for (const r of sorted) {
    if (r.orgnr<=after) continue;
    if (checked>=scanLimit || candidates.length>=limit) break;
    checked++; after=r.orgnr;
    const route=index.get(r.orgnr);
    if (known.has(r.orgnr)) {skip('knownComplete');continue;}
    if (!route || route.duplicate || route.path!=='/bolag/foretag/'+r.orgnr) {skip('ambiguousOrMissingRoute');continue;}
    if (!/^sitemap-bolag-extra-[123]\.xml$/.test(route.file)) {skip('unsupportedRenderer');continue;}
    if (!Array.isArray(r.accounts) || r.accounts.length>30 || !r.accounts.some(a=>traced(a,r.orgnr))) {skip('noTracedAccounts');continue;}
    const valid=r.accounts.filter(a=>traced(a,r.orgnr));
    const unique=new Set(valid.map(a=>[a.periodStart,a.periodEnd].join('/')));
    if(unique.size!==valid.length) {skip('ambiguousPeriods');continue;}
    if (r.phoneOrigin!=='verified_site' || r.websiteOrigin!=='verified_site' ||
        !day(r.phoneVerifiedAt) || !day(r.websiteVerifiedAt)) {skip('sourceVerificationRequired');continue;}
    candidates.push({orgnr:r.orgnr,path:route.path,map:route.file,
      periods:valid.map(a=>a.periodEnd).sort(),
      state:'needs_live_identity_contact_and_render_verification'});
  }
  return {candidates,held,checked,checkpoint:after&&sorted.some(r=>r.orgnr>after)?{fingerprint,after}:null};
}
if(require.main===module) {
  const file=process.argv[2]; if(!file || fs.statSync(file).size>65*1024*1024) throw Error('Expected bounded input JSON');
  process.stdout.write(JSON.stringify(select(JSON.parse(fs.readFileSync(file,'utf8'))),null,2)+'\n');
}
module.exports={select,REQUIRED_MAPS};
