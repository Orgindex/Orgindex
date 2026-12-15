'use strict';

async function hydrateCanonicalContacts(d, fetcher=fetch) {
  try {
    const r=await fetcher('/api/company?orgnr='+encodeURIComponent(d.orgnr), {
      cache:'no-store', signal:AbortSignal.timeout(4500)
    });
    if(!r.ok||!r.headers.get('content-type')?.startsWith('application/json'))return d;
    const live=await r.json();
    if(live?.orgnr!==d.orgnr||!Array.isArray(live.annualAccounts))return d;
    const c=live.contactInfo;
    if(!c||!Array.isArray(c.sources))return d;
    const website=new URL(c.website), hostname=website.hostname.toLowerCase().replace(/^www\./,'');
    if(website.protocol!=='https:'||website.username||website.password||!hostname.includes('.'))return d;
    const names=/^(?:Officiell företagswebb|Företagets egen webbplats|Official company website|Företagets officiella webbplats|Företagets webbplats, verifierad mot SCB|Egen webbplats, verifierad mot myndighetsregister)$/i;
    const sources=c.sources.flatMap(s=>{
      try{
        const u=new URL(s.url);
        if(!names.test(s?.name??'')||!/^\d{4}-\d{2}-\d{2}$/.test(s?.checkedAt??'')||
         u.protocol!=='https:'||u.username||u.password||u.hostname.toLowerCase().replace(/^www\./,'')!==hostname||
         !Array.isArray(s.fields))return [];
        return [{name:s.name,url:u.href,checkedAt:s.checkedAt,fields:s.fields.filter(f=>f==='phone'||f==='website')}];
      }catch{return [];}
    });
    const goodWebsite=sources.some(s=>s.fields.includes('website'));
    const goodPhone=sources.some(s=>s.fields.includes('phone'))&&
     /^tel:\+46[1-9]\d{5,9}$/.test(c.phoneUrl??'')&&typeof c.phone==='string'&&c.phone.trim();
    const fields={phone:!!goodPhone,website:goodWebsite};
    return {...d,contactInfo:{...d.contactInfo,
      phone:goodPhone?c.phone:null,phoneUrl:goodPhone?c.phoneUrl:null,
      website:goodWebsite?website.href:null,
      sources:sources.flatMap(s=>{const keep=s.fields.filter(f=>fields[f]);return keep.length?[{...s,fields:keep}]:[];}),
      status:goodWebsite||goodPhone?'available':'checked'
    }};
  }catch{return d;}
}
module.exports=hydrateCanonicalContacts;
