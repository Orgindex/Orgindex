// Bounded reuse of the existing Wikidata source. Discovery is not verification.
const {MAX_BATCH_SIZE,validOrg,site}=require('./profile-queue-core');
const ENDPOINT='https://query.wikidata.org/sparql';
function requestedIds(rows){
 const ids=[...new Set(rows.filter(r=>r.website_url===null&&validOrg(r.orgnr)).map(r=>r.orgnr))];
 if(ids.length>MAX_BATCH_SIZE)throw Error('discovery_limit');
 return ids;
}
function queryFor(ids){
 if(ids.length<1||ids.length>MAX_BATCH_SIZE||ids.some(x=>!validOrg(x)))throw Error('invalid_discovery_ids');
 const values=ids.flatMap(x=>[x,x.slice(0,6)+'-'+x.slice(6)]).map(x=>JSON.stringify(x)).join(' ');
 return 'SELECT DISTINCT ?orgnr ?item ?website WHERE { VALUES ?orgnr { '+values+' } ?item wdt:P6460 ?orgnr; wdt:P856 ?website. FILTER(isIRI(?website)) } LIMIT 101';
}
function candidates(ids,bindings){
 const wanted=new Set(ids), byOrg=new Map();
 if(!Array.isArray(bindings)||bindings.length>100)throw Error('discovery_result_limit');
 for(const b of bindings){
  const n=typeof b.orgnr?.value==='string'?b.orgnr.value.replace(/-/g,''):'';
  if(!wanted.has(n)||!validOrg(n))continue;
  const item=b.item?.value, url=site(b.website?.value);
  if(!/^https?:\/\/www\.wikidata\.org\/entity\/Q\d+$/.test(item||'')||!url){byOrg.set(n,null);continue}
  const previous=byOrg.get(n);
  if(!byOrg.has(n))byOrg.set(n,{website:url.href,item});
  else if(previous?.website!==url.href||previous?.item!==item)byOrg.set(n,null);
 }
 return new Map([...byOrg].filter(([,v])=>v).map(([k,v])=>[k,v.website]));
}
async function discoverSites(rows,fetcher=fetch){
 const ids=requestedIds(rows);if(!ids.length)return new Map();
 const q=queryFor(ids);
 const response=await fetcher(ENDPOINT+'?query='+encodeURIComponent(q)+'&format=json',{
  headers:{'User-Agent':'Orgindex/1.0 (https://orgindex.se)','Accept':'application/sparql-results+json'},
  redirect:'error',signal:AbortSignal.timeout(8000)
 });
 if(!response.ok)throw Error('discovery_http_'+response.status);
 const raw=await response.text();if(raw.length>256000)throw Error('discovery_body_limit');
 return candidates(ids,JSON.parse(raw).results?.bindings);
}
async function resolveWithDiscovery(row,discovered,resolveKnown){
 if(row.website_url!==null)return resolveKnown(row);
 const url=discovered.get(row.orgnr);if(!url)return null;
 // The exact orgnr and explicitly public primary telephone must still be found
 // on that company's own HTTPS website, not in the Wikidata response.
 const e=await resolveKnown({...row,website_url:url,website_origin:null,website_source_url:null});
 return e?.conflict?e:e?.exactOrg===true&&e?.orgnr===row.orgnr?e:null;
}
module.exports={requestedIds,queryFor,candidates,discoverSites,resolveWithDiscovery};
