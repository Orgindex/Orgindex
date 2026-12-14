// Conservative first-party reader, intentionally rejects ambiguous cases.
const https=require('node:https');
const dns=require('node:dns/promises');
const {isIP}=require('node:net');
const {validOrg,site,phone}=require('./profile-queue-core');
function publicV4(ip){
 if(isIP(ip)!==4)return false;
 const [a,b,c]=ip.split('.').map(Number);
 return !(a===0||a===10||a===127||a>=224||a===169&&b===254||
 a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===88&&c===99)||
 a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51&&c===100)||
 a===203&&b===0&&c===113);
}
async function readOnce(url){
 const checked=site(url);if(!checked)throw Error('unsupported_url');
 const host=checked.hostname;
 const ips=await dns.lookup(host,{all:true,family:4});
 if(!ips.length||ips.some(x=>!publicV4(x.address)))throw Error('non_public_address');
 // Pin the checked IPv4 address, preserving TLS verification of the hostname.
 return new Promise((resolve,reject)=>{
  const req=https.get(checked.href,{family:4,agent:false,lookup:(_h,_o,cb)=>cb(null,ips[0].address,4),
   headers:{'User-Agent':'Orgindex/1.0 (https://orgindex.se)','Accept':'text/html'}},res=>{
   if([301,302,303,307,308].includes(res.statusCode)&&typeof res.headers.location==='string'){
    const location=res.headers.location;res.destroy();return resolve({location});
   }
   if(res.statusCode!==200||!/^text\/html\b/i.test(res.headers['content-type']||'')){
    res.destroy();return reject(Error('http_'+res.statusCode));
   }
   let total=0;const chunks=[];
   res.on('data',c=>{total+=c.length;if(total>512000)req.destroy(Error('body_limit'));else chunks.push(c)});
   res.on('error',reject);res.on('end',()=>resolve({html:Buffer.concat(chunks).toString('utf8')}));
  });
  const timer=setTimeout(()=>req.destroy(Error('timeout')),8000);
  req.on('close',()=>clearTimeout(timer));req.on('error',reject);
 });
}
// Follow only bounded HTTPS redirects within the original DNS host (including www).
// Every hop receives the same public IPv4 check and TLS pinning as the first.
function redirectTarget(from,location){
 if(typeof location!=='string'||location.length>2048||/[\\\s]/.test(location))return null;
 const origin=site(from);if(!origin)return null;
 let target;try{target=new URL(location,origin.href)}catch{return null}
 if(target.protocol!=='https:'||target.username||target.password||target.port)return null;
 target.hash='';
 const checked=site(target.href);
 if(!checked||checked.hostname.replace(/^www\./,'')!==origin.hostname.replace(/^www\./,''))return null;
 return checked.href;
}
async function read(url,once=readOnce){
 let current=site(url)?.href;if(!current)throw Error('unsupported_url');
 const seen=new Set();
 for(let hop=0;hop<=2;hop++){
  if(seen.has(current))throw Error('redirect_loop');seen.add(current);
  const r=await once(current);
  if(typeof r.html==='string')return r.html;
  const target=redirectTarget(current,r.location);
  if(!target)throw Error('unsafe_redirect');
  if(hop===2)throw Error('redirect_limit');
  current=target;
 }
 throw Error('redirect_limit');
}
// Read actual anchor attributes, never data-href or text inside another attribute.
function anchors(html){
 const out=[];
 for(const a of html.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/a>/gi)){
  const attrs=a[1], token=/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/gy;
  let href=null,seen=false,valid=true;
  while(token.lastIndex<attrs.length){
   if(!attrs.slice(token.lastIndex).trim())break;
   const m=token.exec(attrs);if(!m){valid=false;break}
   if(m[1].toLowerCase()==='href'){
    if(seen){valid=false;break}seen=true;href=m[2]??m[3]??null;
   }
  }
  if(valid&&href!==null)out.push({href,body:a[2],raw:a[0],index:a.index});
 }
 return out;
}
function extract(html,orgnr,url,website){
 if(!validOrg(orgnr)||typeof html!=='string')return null;
 const clean=html.replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
 const plain=clean.replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ');
 if(/\b(konkurs|likvidation|nedlagd|avvecklad)\b/i.test(plain))return {conflict:true};
 const m=[...plain.matchAll(/(?:org(?:anisations)?(?:nummer|nr)|org\.?\s*nr|org\.)\s*[:.]?\s*(\d{6}[- ]?\d{4})/gi)]
  .map(x=>x[1].replace(/[- ]/g,''));
 if(!m.length||m.some(n=>n!==orgnr))return null;
 const links=anchors(clean).filter(a=>/^tel:/i.test(a.href)).map(a=>Object.assign([a.raw,a.href.slice(4),a.body],{index:a.index}));
 const found=new Map();
 for(const x of links){
  const n=phone(x[1]);if(!n)continue;
  const label=x[2].replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
  // Require explicit main company contact; no individual or unlabelled number.
  const labelled=label.match(/^(?:telefon\s+växel|växel|telefon|tel\.?|huvudnummer|kundtjänst|ring oss)\s*[: ]*([+0-9 ().-]*)$/i);
  // A contradictory visible number is never trusted over the tel URI.
  if(labelled&&/\d/.test(labelled[1])&&phone(labelled[1])!==n)return null;
  const explicit=!!labelled;
  // A number-only link is also explicit when a complete, otherwise empty
  // contact block labels it as the general telephone or switchboard.
  const prefix=clean.slice(Math.max(0,x.index-220),x.index);
  const suffix=clean.slice(x.index+x[0].length,x.index+x[0].length+100);
  const block=prefix.match(/<(p|div|li|td)\b[^>]*>\s*(?:<(?:strong|b|span)\b[^>]*>\s*)?(?:växel|telefon|huvudnummer|kundtjänst)\s*:?\s*(?:<\/(?:strong|b|span)>\s*)?(?:<br\s*\/?>\s*)?$/i);
  const closing=suffix.match(/^\s*<\/(p|div|li|td)>/i);
  const labelledBlock=!!block&&!!closing&&block[1].toLowerCase()===closing[1].toLowerCase();
  if(labelledBlock&&/\d/.test(label)&&phone(label)!==n)return null;
  const labelledNumber=labelledBlock&&phone(label)===n;
  if((explicit||labelledNumber)&&!n.startsWith('+467'))found.set(n,x[1]);
 }
 // A standalone explicitly labelled switchboard is a public company contact.
 // Match the entire text block, never a person's surrounding contact card.
 if(links.length===0){
  const blocks=[...clean.matchAll(/<(p|div|li|td)\b[^>]*>((?:(?!<\/?(?:p|div|li|td)\b)[\s\S]){1,300})<\/\1>/gi)];
  for(const block of blocks){
   const t=block[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
   const raw=t.match(/^(?:telefon\s+växel|växel|huvudnummer)\s*[:.]?\s*((?:\+46|0)[0-9 ().-]{5,20})$/i)?.[1];
   const n=phone(raw);if(n&&!n.startsWith('+467'))found.set(n,raw);
  }
  // An additional explicitly labelled general telephone with a different value
  // is a conflict, even if a switchboard was found.
  if(found.size){
   for(const block of blocks){
    const t=block[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
    const raw=t.match(/^(?:telefon|tel\.?|kundtjänst|ring oss)\s*[:.]?\s*((?:\+46|0)[0-9 ().-]{5,20})$/i)?.[1];
    const n=phone(raw);if(n&&!found.has(n))return null;
   }
  }
 }
 // A bounded business-facts list can explicitly publish a general landline
 // as plain text rather than a tel: link. Never accept a generic page number.
 if(found.size===0&&links.length===0){
  const listMatches=[...clean.matchAll(/(?:>|\b)Företagsfakta\s*<\/(?:p|h[1-6]|strong)>\s*<(?:ul|ol)\b[^>]*>([\s\S]{1,2500}?)<\/(?:ul|ol)>/gi)];
  for(const list of listMatches){
   const items=[...list[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map(x=>x[1].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim());
   if(!items.some(x=>/^(?:organisationsnummer|org\.?\s*nr)\s*:\s*\d{6}[- ]?\d{4}$/i.test(x)&&x.replace(/\D/g,'')===orgnr))continue;
   const contact=items.filter(x=>/^(?:Kontakt|Telefon|Växel)\s*:/i.test(x));
   if(contact.length!==1)continue;
   const raw=contact[0].match(/(?:^Kontakt\s*:\s*|^Telefon\s*:\s*|^Växel\s*:\s*|\beller\s+)(0[1-9]\d{0,2}[- ]\d(?:[\d -]*\d)?)$/i)?.[1];
   const n=phone(raw);
   if(n&&!n.startsWith('+467')&&(contact[0].match(/(?:\+46|0)\d[\d -]{4,}\d/g)||[]).length===1)found.set(n,raw);
  }
 }
 // A different explicitly labelled plain company number conflicts even if
 // a correctly labelled tel link is present. Ignore text inside anchors.
 if(found.size){
  for(const block of clean.matchAll(/<(p|div|li|td)\b[^>]*>((?:(?!<\/?(?:p|div|li|td)\b)[\s\S]){1,300})<\/\1>/gi)){
   if(/<a\b/i.test(block[2]))continue;
   const t=block[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
   const raw=t.match(/^(?:telefon\s+växel|växel|huvudnummer|telefon|tel\.?|kundtjänst|ring oss)\s*[:.]?\s*((?:\+46|0)[0-9 ().-]{5,20})$/i)?.[1];
   const n=phone(raw);if(n&&!found.has(n))return null;
  }
 }
 if(found.size!==1||(links.length>0&&new Set(links.map(x=>phone(x[1])).filter(Boolean)).size!==1))return null;
 return {orgnr,exactOrg:true,publicPrimary:true,replacementProof:true,website,source:url,phone:[...found.values()][0]};
}
function contactLinks(html,base){
 if(typeof html!=='string'||html.length>512000)return [];
 const clean=html.replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
 const found=new Set();
 for(const a of clean.matchAll(/<a\b[^>]*\s+href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)){
  const label=a[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
  if(!/^(?:kontakt|kontakta oss|contact|contact us|kundservice|kundtjänst)$/i.test(label)||/[?#&]/.test(a[1]))continue;
  const url=redirectTarget(base,a[1]);if(!url||url===site(base)?.href)continue;
  found.add(url);if(found.size>2)return [];
 }
 return [...found];
}
async function resolveKnown(row,reader=read){
 const u=site(row.website_url);if(!u)return null;
 const base='https://'+u.hostname;
 const known=row.website_origin==='verified_site'?site(row.website_source_url):null;
 const sourceUrl=known&&known.hostname.replace(/^www\./,'')===u.hostname.replace(/^www\./,'')?known.href:null;
 // Known evidence, then first-party contact navigation, then fixed fallback.
 // Never exceed four distinct pages, regardless of site navigation.
 const pending=[...new Set([sourceUrl,u.href].filter(Boolean))],seen=new Set();
 const fallbacks=[base+'/kontakt',base+'/kontakta-oss'];
 while(seen.size<4){
  const url=pending.shift()||fallbacks.shift();if(!url)break;
  if(seen.has(url))continue;seen.add(url);
  try{
   const html=await reader(url),e=extract(html,row.orgnr,url,u.href);
   if(e)return e;
   if(url===u.href)for(const link of contactLinks(html,u.href))if(!seen.has(link)&&!pending.includes(link))pending.push(link);
  }catch(err){if(/non_public_address|timeout/.test(err.message))throw err}
 }
 return null;
}
module.exports={publicV4,extract,resolveKnown,read,redirectTarget,contactLinks};
