// Optional Google-result discovery via Serper. Disabled unless explicitly configured.
// Results are candidates only; existing resolveKnown must verify ownership.
const ENDPOINT='https://google.serper.dev/search';
function query(row){
 const name=String(row.name||row.company_name||'').trim();
 const city=String(row.city||row.ort||'').trim();
 if(!name||name.length>180)return null;
 return [name,city,'officiell hemsida'].filter(Boolean).join(' ');
}
function candidates(data){
 const results=Array.isArray(data?.organic)?data.organic:[];
 return [...new Set(results.slice(0,5).map(x=>{
  try {const u=new URL(x.link);if(u.protocol!=='https:')return null;
   const host=u.hostname.toLowerCase();
   if(/(^|\\.)(google\\.|facebook\\.com$|instagram\\.com$|linkedin\\.com$|allabolag\\.se$|hitta\\.se$|eniro\\.se$)/.test(host))return null;
   return u.origin+'/';
  }catch{return null}
 }).filter(Boolean))].slice(0,3);
}
async function searchGoogle(row,fetcher=fetch,key=process.env.SERPER_API_KEY){
 if(!key)return {status:'not_configured',urls:[]};
 const q=query(row);if(!q)return {status:'missing_name',urls:[]};
 const response=await fetcher(ENDPOINT,{method:'POST',
  headers:{'X-API-KEY':key,'Content-Type':'application/json'},
  body:JSON.stringify({q,gl:'se',hl:'sv',num:5}),
  redirect:'error',signal:AbortSignal.timeout(8000)});
 if(!response.ok)throw Error('google_search_http_'+response.status);
 const raw=await response.text();if(raw.length>100000)throw Error('google_search_response_too_large');
 return {status:'candidates_only',urls:candidates(JSON.parse(raw))};
}
module.exports={query,candidates,searchGoogle};
