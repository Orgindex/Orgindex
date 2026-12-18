// Bounded reuse of the existing Wikidata source. Discovery is not verification.
const {MAX_BATCH_SIZE,validOrg,site}=require('./profile-queue-core');
const ENDPOINT='https://query.wikidata.org/sparql';
const SERPER_ENDPOINT='https://google.serper.dev/search';
const DIRECTORY_DOMAINS=[
 'allabolag.se','bolagsfakta.se','bolagsverket.se','eniro.se','facebook.com',
 'foretagsinfo.se','google.com','google.se','hitta.se','instagram.com',
 'linkedin.com','merinfo.se','orgindex.se','proff.se','ratsit.se','reco.se',
 'wikipedia.org','wikidata.org'
];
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
// Only fixed categories may reach logs. Never log the body, query or key.
let creditPauseUntil=0;
async function serperFailure(response){
 let reason='other';
 if(response.status===400||response.status===403||response.status===402){
  try{
   const body=await response.text();
   const message=body.length<=4096?JSON.parse(body).message:'';
   if(typeof message==='string'){
    if(/not enough credits|insufficient credits|out of credits|no credits left|credits exhausted/i.test(message)){
     reason='credits';
     creditPauseUntil=Date.now()+240000;
    }else if(/api.?key|unauthorized/i.test(message))reason='auth';
    else if(/query|parameter|invalid request/i.test(message))reason='request';
   }
  }catch{}
  console.warn(JSON.stringify({profileSearch:'serper',status:response.status,reason}));
  if(reason==='credits')throw Error('serper_credit_pause');
 }
 throw Error('serper_http_'+response.status);
}
async function searchSerper(row,fetcher=fetch,apiKey=process.env.SERPER_API_KEY){
 if(!apiKey||!validOrg(row.orgnr)||typeof row.name!=='string')return null;
 if(Date.now()<creditPauseUntil)throw Error('serper_credit_pause');
 const name=row.name.replace(/["\r\n]/g,' ').trim().slice(0,200);
 if(!name)return null;
 const orgnr=row.orgnr.slice(0,6)+'-'+row.orgnr.slice(6);
 const city=typeof row.city==='string'?row.city.replace(/["\r\n]/g,' ').trim().slice(0,80):'';
 const hints=[orgnr,row.orgnr,city].filter(Boolean).map(value=>'"'+value+'"').join(' OR ');
 const response=await fetcher(SERPER_ENDPOINT,{
  method:'POST',
  headers:{'X-API-KEY':apiKey.trim(),'Content-Type':'application/json','Accept':'application/json'},
  body:JSON.stringify({q:'"'+name+'" ('+hints+')',gl:'se',hl:'sv'}),
  redirect:'error',signal:AbortSignal.timeout(6000)
 });
 if(!response.ok)return serperFailure(response);
 const raw=await response.text();
 if(raw.length>256000)throw Error('serper_body_limit');
 const organic=JSON.parse(raw).organic;
 if(organic===undefined)return [];
 if(!Array.isArray(organic))throw Error('serper_invalid_results');
 const sites=new Map();
 for(const hit of organic.slice(0,6)){
  const url=site(hit?.link);
  if(!url)continue;
  const host=url.hostname.replace(/^www\./,'');
  if(DIRECTORY_DOMAINS.some(domain=>host===domain||host.endsWith('.'+domain)))continue;
  if(!sites.has(host))sites.set(host,url.href);
  if(sites.size===2)break;
 }
 return [...sites.values()];
}
async function resolveDiscovered(row,url,resolveKnown){
 // The result only supplies a candidate. The existing first-party reader
 // must verify the exact organisation number and public company telephone.
 const e=await resolveKnown({...row,website_url:url,website_origin:null,website_source_url:null});
 return e?.conflict?e:e?.exactOrg===true&&e?.orgnr===row.orgnr?e:null;
}
async function resolveWithDiscovery(row,discovered,resolveKnown,search=searchSerper){
 if(row.website_url!==null)return resolveKnown(row);
 const fromWikidata=discovered?.get(row.orgnr);
 if(fromWikidata){
  const found=await resolveDiscovered(row,fromWikidata,resolveKnown);
  if(found)return found;
 }
 const urls=(await search(row)??[]).filter(url=>url!==fromWikidata);
 const results=await Promise.allSettled(urls.map(url=>resolveDiscovered(row,url,resolveKnown)));
 const verified=results.find(result=>result.status==='fulfilled'&&result.value&&!result.value.conflict);
 if(verified)return verified.value;
 const failed=results.find(result=>result.status==='rejected');
 if(failed)throw failed.reason;
 return null;
}
module.exports={requestedIds,queryFor,candidates,discoverSites,resolveWithDiscovery,searchSerper};
