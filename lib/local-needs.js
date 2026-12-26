'use strict';
// Isolated pilot: exact legal identities, source-dated offers, actual local locations.
const fold=s=>String(s??'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[-–]/g,' ').replace(/\s+/g,' ').trim();
const aliases={
 ski:['skidbutik','skidbutiker','skida','skidor','skidor butik','skidaffar','skidaffarer','skidutrustning','slalomskidor','alpinskidor','langdskidor','skid butik','skidbutk'],
 bike:['cykel','cyklar','cykelaffar','cykelaffarer','cykelbutik','cykelbutiker','cykel butik','cykelbutk','elcykel','elcyklar'],
 tv:['tv','tv apparat','tv apparater','teve','television','tv butik','tvbutik','tv affar','tvaffar'],
 carpentry:['snickare','snikare','snickarfirmor','snickarfirma','snickeri','snickerijobb','snickeriarbeten','byggsnickare','snickar hjalp','snickarhjalp']
};
const cityNames=new Map([['goteborg','Göteborg'],['gbg','Göteborg'],['lerum','Lerum']]);
const categoryOf=new Map(Object.entries(aliases).flatMap(([cat,terms])=>terms.map(term=>[term,cat])));
const services=new Map([['cykelverkstad','bike-service'],['cykelreparation','bike-service'],['laga cykel','bike-service'],['reparera cykel','bike-service'],['skidverkstad','ski-service'],['skidservice','ski-service'],['valla skidor','ski-service'],['hyra skidor','ski-rental'],['skiduthyrning','ski-rental'],['hyra cykel','bike-rental'],['cykeluthyrning','bike-rental'],['tv reparation','tv-service'],['reparera tv','tv-service']]);
const stripIntro=s=>s.replace(/^(?:jag (?:vill|behover|ska) |var kan jag |var kan man |var |hitta |soker )/,'').replace(/^(?:kopa |kopa en |kopa ett |anlita |hjalp med |hitta |soker )/,'').replace(/^(?:en |ett |lite |nya |ny |nytt )/,'').replace(/^(?:ny |nya |lite )/,'').trim();
function resolveLocalNeed(q,selectedCity=''){
 const raw=fold(q);if(!raw||raw.length>100||!/^[a-z0-9 ,?.]+$/.test(raw))return null;
 const input=raw.replace(/[?.]+$/,'').trim();
 const suffix=/^(.+?)(?: i | nara | runt |,\s*)([a-z][a-z ]{1,39})$/.exec(input);
 let city=fold(selectedCity);let term=suffix?suffix[1]:input;
 if(!city&&suffix) city=suffix[2];
 if(!city){const spaced=/^(.+?) (goteborg|gbg|lerum)$/.exec(input);if(spaced){term=spaced[1];city=spaced[2]}}
 if(!city)return null;
 if(suffix&&selectedCity&&(cityNames.get(city)||city)!==(cityNames.get(suffix[2])||suffix[2]))return null;
 term=stripIntro(term);const category=services.get(term)||categoryOf.get(term);if(!category)return null;
 const canonicalCity=cityNames.get(city)||null;
 const specialization=/^(?:elcykel|elcyklar)$/.test(term)?'electric-bike':term==='langdskidor'?'cross-country':/^(?:slalomskidor|alpinskidor)$/.test(term)?'alpine':null;
 return {category,city:canonicalCity||city,covered:Boolean(canonicalCity),specialization};
}
function rankLocalNeeds(intent,entries,registry){
 if(!intent?.covered)return [];
 const results=[];const seen=new Set();
 for(const row of entries){
  const r=registry[row.orgnr];
  if(!r||r.length!==1||r[0].organisationsidentitet!==row.orgnr+'$ORGNR-IDORG'||r[0].organisationsform!=='AB-ORGFO'||r[0].avregistreringsdatum||r[0].avregistreringsorsak||r[0].pagandeAvvecklingsEllerOmstruktureringsforfarande)continue;
  if(row.city!==intent.city||!row.tags.includes(intent.category)||(intent.specialization&&!row.tags.includes(intent.specialization)))continue;
  if(!row.source||!row.identitySource||!row.checkedAt||seen.has(row.orgnr))continue;
  seen.add(row.orgnr);results.push({...row,legalName:r[0].organisationsnamn.split('$')[0],match:'Eget verifierat utbud',statusNote:'Inget avvecklingsförfarande i senaste kontrollerade registerutdraget'});
 }
 return results.sort((a,b)=>(b.specialist===a.specialist?0:b.specialist?1:-1)||a.displayName.localeCompare(b.displayName,'sv'));
}
module.exports={resolveLocalNeed,rankLocalNeeds};
