'use strict';

const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const profiles=require('./orgindex-ready-profiles.json');
const {peers}=require('./published-profile-pilot-links.cjs');
const {render}=require('./canonical-company.cjs');
const host='https://www.orgindex.se';
const base='/bolag/foretag/';
const ids=Object.keys(profiles).sort();
let template;
const pages=new Map();

function validate(profile,id) {
 if(!/^5\d{9}$/.test(id)||profile.orgnr!==id||!profile.name||
   !profile.annualAccounts?.some(a=>a.netRevenue!=null&&a.netProfit!=null)) throw Error('Incomplete profile');
 const c=profile.contactInfo;
 if(!c||!c.phone||!/^tel:\+46[1-9]\d{5,9}$/.test(c.phoneUrl??'')) throw Error('Incomplete phone');
 const website=new URL(c.website), domain=website.hostname.toLowerCase().replace(/^www\./,'');
 const official=/^(?:Officiell företagswebb|Företagets egen webbplats|Official company website|Företagets officiella webbplats|Företagets webbplats, verifierad mot SCB|Egen webbplats, verifierad mot myndighetsregister)$/i;
 if(website.protocol!=='https:'||website.username||website.password||!domain.includes('.'))throw Error('Incomplete website');
 const fields=new Set();
 for(const s of c.sources??[]){
   const u=new URL(s.url);
   if(u.protocol!=='https:'||u.username||u.password||u.hostname.toLowerCase().replace(/^www\./,'')!==domain||
     !official.test(s.name??'')||!/^\d{4}-\d{2}-\d{2}$/.test(s.checkedAt??''))throw Error('Invalid source');
   for(const f of s.fields??[])fields.add(f);
 }
 if(!fields.has('phone')||!fields.has('website'))throw Error('Missing official source');
}
function sitemap() {
 // Validate every member before exposing it; no DB or external requests.
 if(!ids.length||ids.length>50000)throw Error('Invalid sitemap size');
 for(const id of ids)validate(profiles[id],id);
 return '<?xml version="1.0" encoding="UTF-8"?>\n'+
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+
  ids.map(id=>'<url><loc>'+host+base+id+'</loc></url>').join('\n')+'\n</urlset>\n';
}
function has(id) { return Object.hasOwn(profiles,id); }
function page(id) {
 if(!has(id))throw Error('Unknown profile');
 if(!pages.has(id)){
  validate(profiles[id],id);
  template||=readFileSync(join(__dirname,'../foretag.html'),'utf8');
  const data=profiles[id];
  const dates=data.contactInfo.sources.map(s=>s.checkedAt).sort();
  const note='<p class="source-note" id="snapshot-note">Kontaktuppgifter kontrollerade '+dates[0]+
   (dates.at(-1)!==dates[0]?'–'+dates.at(-1):'')+
   '. <a href="/foretag.html?orgnr='+id+'" rel="nofollow">Visa aktuella företagsuppgifter</a>.</p>';
  const {html}=render(template,base+id,data,peers(id,data));
  const marker='</p></section><section class="card company-overview"';
  if(html.split(marker).length!==2)throw Error('Missing profile heading marker');
  const rendered=html.replace(marker,()=>'</p>'+note+'</section><section class="card company-overview"');
  // At most eight 41 KB pages for this reviewed release. Bound a reused warm instance.
  if(pages.size>=64)pages.delete(pages.keys().next().value);
  pages.set(id,rendered);
 }
 return pages.get(id);
}
module.exports={ids,has,page,sitemap,validate};

