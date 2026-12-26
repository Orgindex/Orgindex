// Conservative first-party reader, intentionally rejects ambiguous cases.
const https=require('node:https');
const dns=require('node:dns/promises');
const {isIP}=require('node:net');
const {validOrg,site,phone}=require('./profile-queue-core');
const contactLabel = 'telefon(?:\\s+växel)?|växel|huvudnummer|kundtjänst|kundservice|tel\\.?|phone|switchboard';
const plainContactLine = new RegExp('^(?:'+contactLabel+')\\s*[:.]?\\s*((?:\\+46|0)[0-9 ().-]{5,20})$','i');
const contactClasses = 'p|div|li|td';
function visibleText(html){
 return html.replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;|&#xA0;/gi,' ').replace(/\s+/g,' ').trim();
}
function clearContactNumbers(clean){
 const result=new Set();
 for(const match of clean.matchAll(/<dt\b[^>]*>([^]*?)<\/dt>\s*<dd\b[^>]*>([^]*?)<\/dd>/gi)){
  const label=visibleText(match[1]);
  const raw=visibleText(match[2]).match(/^((?:\+46|0)[0-9 ().-]{5,20})$/)?.[1];
  if(new RegExp('^(?:'+contactLabel+')\\s*:?$','i').test(label)&&phone(raw))result.add(phone(raw));
 }
 const blocks=new RegExp('<('+contactClasses+')\\b[^>]*>((?:(?!<\\/?(?:'+contactClasses+')\\b)[\\s\\S]){1,300})<\\/\\1>','gi');
 for(const block of clean.matchAll(blocks)){
  const lines=block[2].split(/<br\s*\/?>/i).map(visibleText).filter(Boolean);
  // A named service section can put its general number and email on separate lines.
  const serviceHeading=/^(?:kundtjänst|kundservice|växel)\s*:?$/i.test(lines[0]);
  const contactLines=serviceHeading?lines.slice(1):[visibleText(block[2])];
  for(const line of contactLines){
   const n=phone(line.match(plainContactLine)?.[1]);if(n)result.add(n);
  }
 }
 return result;
}
function publicV4(ip){
 if(isIP(ip)!==4)return false;
 const [a,b,c]=ip.split('.').map(Number);
 return !(a===0||a===10||a===127||a>=224||a===169&&b===254||
 a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===88&&c===99)||
 a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51&&c===100)||
 a===203&&b===0&&c===113);
}
async function read(url){
 const checked=site(url);if(!checked)throw Error('unsupported_url');
 const host=checked.hostname;
 const ips=await dns.lookup(host,{all:true,family:4});
 if(!ips.length||ips.some(x=>!publicV4(x.address)))throw Error('non_public_address');
 // Pin the checked IPv4 address, preserving TLS verification of the hostname.
 return new Promise((resolve,reject)=>{
  const req=https.get(checked.href,{family:4,agent:false,lookup:(_h,_o,cb)=>cb(null,ips[0].address,4),
   headers:{'User-Agent':'Orgindex/1.0 (https://orgindex.se)','Accept':'text/html'}},res=>{
   if(res.statusCode!==200||!/^text\/html\b/i.test(res.headers['content-type']||'')){
    res.destroy();return reject(Error('http_'+res.statusCode));
   }
   let total=0;const chunks=[];
   res.on('data',c=>{total+=c.length;if(total>512000)req.destroy(Error('body_limit'));else chunks.push(c)});
   res.on('error',reject);res.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
  });
  const timer=setTimeout(()=>req.destroy(Error('timeout')),8000);
  req.on('close',()=>clearTimeout(timer));req.on('error',reject);
 });
}
function extract(html,orgnr,url,website,registryPhone=null){
 if(!validOrg(orgnr)||typeof html!=='string')return null;
 const clean=html.replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
 const plain=visibleText(clean);
 if(/\b(konkurs|likvidation|nedlagd|avvecklad)\b/i.test(plain))return {conflict:true};
 if(exactWebsiteIdentity(clean,orgnr)!==true)return null;
 const links=[...clean.matchAll(/<a\b[^>]*\bhref\s*=\s*["']tel:([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
 const found=new Map();
 const mainNumbers=clearContactNumbers(clean);
 for(const x of links){
  const n=phone(x[1]);
  const label=x[2].replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim();
  // Require explicit main company contact; no individual or unlabelled number.
  const labelled=label.match(new RegExp('^(?:'+contactLabel+'|ring oss)\\s*[: ]*([+0-9 ().-]*)$','i'));
  // A contradictory visible number is never trusted over the tel URI.
  if(labelled&&(!n||(/\d/.test(labelled[1])&&phone(labelled[1])!==n)))return null;
  // A number-only link is also explicit when a complete, otherwise empty
  // contact block labels it as the general telephone or switchboard.
  const prefix=clean.slice(Math.max(0,x.index-220),x.index);
  const suffix=clean.slice(x.index+x[0].length,x.index+x[0].length+100);
  const block=prefix.match(/<(p|div|li|td)\b[^>]*>\s*(?:<(?:strong|b|span)\b[^>]*>\s*)?(?:växel|telefon|huvudnummer|kundtjänst)\s*:?\s*(?:<\/(?:strong|b|span)>\s*)?(?:<br\s*\/?>\s*)?$/i);
  const closing=suffix.match(/^\s*<\/(p|div|li|td)>/i);
  // A contact block can put its labelled company phone on the last line after address and email.
  const labelledLastLine=/<br\s*\/?>\s*(?:<(?:strong|b|span)\b[^>]*>\s*)?(?:växel|telefon|huvudnummer|kundtjänst)\s*:?\s*(?:<\/(?:strong|b|span)>\s*)?$/i.test(prefix);
  const numberedBlock=!!closing&&
   (labelledLastLine||!!block&&block[1].toLowerCase()===closing[1].toLowerCase())&&
   /^[+0-9 ().-]+$/.test(label);
  if(numberedBlock&&(!n||phone(label)!==n))return null;
  if(labelled||numberedBlock)mainNumbers.add(n);
  if((labelled||numberedBlock)&&!n.startsWith('+467'))found.set(n,x[1]);
 }
 // Corroborate a pre-existing, published registry landline on the company's
 // own site. Additional individual contacts do not establish a replacement.
 const registered=phone(registryPhone);
 if(registered&&!registered.startsWith('+467')&&
    (mainNumbers.has(registered)||links.some(x=>phone(x[1])===registered))&&
    [...mainNumbers].every(n=>n===registered)){
  return {orgnr,exactOrg:true,publicPrimary:true,replacementProof:true,website,source:url,phone:registryPhone};
 }
 if(links.length===0)for(const n of mainNumbers)if(!n.startsWith('+467'))found.set(n,n);
 // A standalone explicitly labelled switchboard is a public company contact.
 // Match the entire text block, never a person's surrounding contact card.
 if(links.length===0){
  const blocks=[...clean.matchAll(/<(p|div|li|td)\b[^>]*>((?:(?!<\/?(?:p|div|li|td)\b)[\s\S]){1,300})<\/\1>/gi)];
  for(const block of blocks){
   const t=block[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
   const raw=t.match(/^(?:telefon\s+växel|växel|huvudnummer)\s*[:.]?\s*((?:\+46|0)[0-9 ().-]{5,20})$/i)?.[1];
   const n=phone(raw);if(n&&!n.startsWith('+467'))found.set(n,raw);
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
 if(found.size!==1||(links.length>0&&new Set(links.map(x=>phone(x[1])).filter(Boolean)).size!==1)||
    [...mainNumbers].some(n=>!found.has(n)))return null;
 // A standalone alternative can contradict the selected main number even
 // when the page also has a valid tel link.
 for(const block of clean.matchAll(/<(p|div|li|td)\b[^>]*>((?:(?!<\/?(?:p|div|li|td)\b)[\s\S]){1,300})<\/\1>/gi)){
  const t=block[2].replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/\s+/g,' ').trim();
  const raw=t.match(/^(?:telefon\s+växel|växel|huvudnummer|telefon|tel\.?|kundtjänst|ring oss)\s*[:.]?\s*((?:\+46|0)[0-9 ().-]{5,20})$/i)?.[1];
  const n=phone(raw);if(n&&!found.has(n))return null;
 }
 return {orgnr,exactOrg:true,publicPrimary:true,replacementProof:true,website,source:url,phone:[...found.values()][0]};
}
async function resolveKnown(row,reader=read){
 const u=site(row.website_url);if(!u)return null;
 // Only existing known domains; no automatic search-result scraping or redirects.
 const base='https://'+u.hostname;
 // Revisit previously verified first-party evidence before guessing contact paths.
 const known=row.website_origin==='verified_site'?site(row.website_source_url):null;
 const sourceUrl=known&&known.hostname.replace(/^www\./,'')===u.hostname.replace(/^www\./,'')?known.href:null;
 const registered=row.phone_origin==='registry'?row.phone:null;
 const urls=[...new Set([sourceUrl,base+'/kontakt',base+'/kontakta-oss',u.href,base+'/',base+'/kontakt/',base+'/kontakta-oss/',base+'/contact/',base+'/contact-us/'].filter(Boolean))];
 const maxReads=urls.length;
 const seen=new Set();
 for(let i=0;i<urls.length&&seen.size<maxReads;i++){
  const url=urls[i];
  if(seen.has(url))continue;
  seen.add(url);
  try{
   const html=await reader(url);
   const found=extract(html,row.orgnr,url,u.href,registered);
   if(found)return found;
   if(url===base+'/'){
    const linked=linkedContactPaths(html,url,u.hostname.replace(/^www\./,'').split('.')[0]);
    urls.splice(i+1,0,...linked.slice(0,2).map(path=>base+path));
   }
  }catch(err){if(transientWebsiteError(err)||/non_public_address|timeout/.test(err.message))throw err}
 }
 return null;
}

function companyDomain(name){
 if(typeof name!=='string')return null;
 const stem=name.trim().replace(/^(?:AB|Aktiebolaget)\s+/i,'').replace(/\s+(?:AB|Aktiebolag)$/i,'');
 const label=stem.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]/g,'');
 return /^[a-z][a-z0-9]{4,48}$/.test(label)?label+'.se':null;
}

function exactWebsiteIdentity(html,orgnr){
 if(typeof html!=='string'||!validOrg(orgnr))return false;
 const plain=html.replace(/<!--[\s\S]*?-->/g,' ')
  .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ')
  .replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;|&#xA0;/gi,' ')
  .replace(/&ndash;|&#8211;|&#x2013;/gi,'–').replace(/\s+/g,' ');
 if(/\b(konkurs|likvidation|nedlagd|avvecklad)\b/i.test(plain))return false;
 const ids=[...plain.matchAll(/\b(?:org(?:anisations)?[\s.-]*(?:nummer|nr)|org\.)\s*[:.]?\s*(\d{6}(?:\s*[-–]\s*| )?\d{4})(?!\d)/gi),
  ...plain.matchAll(/\bSE\s?(\d{10})01\b/gi)].map(match=>match[1].replace(/\D/g,''));
 return ids.length?ids.every(id=>id===orgnr):null;
}

function linkedContactPaths(html,website,companySlug){
 const origin=new URL(website).origin;
 const routes=new Set();
 const safePath=/^\/(?:sv(?:-se)?\/|en(?:-gb)?\/)?(?:(?:page|sida)\/)?(kontakt(?:uppgifter|a-oss)?|contact(?:-us)?|om-oss|integritetspolicy)\/?$/i;
 const visible=html.replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
 for(const [,href] of visible.matchAll(/<a\b[^>]*\s+href\s*=\s*["']([^"'\s]+)["']/gi)){
  if(!/^(?:https:\/\/|\/(?!\/))/i.test(href)||/[\\%?#]/.test(href))continue;
  let parsed;
  try{parsed=new URL(href,website)}catch{continue}
  if(parsed.origin!==origin||parsed.username||parsed.password)continue;
  const exactCompanyContact=companySlug&&parsed.pathname.replace(/\/$/,'').toLowerCase()==='/kontakta-'+companySlug;
  if(safePath.test(parsed.pathname)||exactCompanyContact)routes.add(parsed.pathname);
 }
 return [...routes].sort((a,b)=>Number(/om-oss|integritetspolicy/i.test(a))-Number(/om-oss|integritetspolicy/i.test(b)));
}

function transientWebsiteError(error){
 return ['EAI_AGAIN','ETIMEDOUT','ECONNRESET','ENETUNREACH','EHOSTUNREACH'].includes(error?.code) ||
  error?.message==='timeout'||error?.name==='TimeoutError';
}
async function resolveFreeWebsite(row,reader=read){
 const missingPhone=row.phone===null;
 if(row.website_url!==null||!validOrg(row.orgnr)||Number(row.phone_marketing_block_type)!==1)return null;
 if(!missingPhone&&(!phone(row.phone)||!['registry','verified_site'].includes(row.phone_origin)))return null;
 const domain=companyDomain(row.name);
 if(!domain)return null;
 let website='https://'+domain+'/';
 let homepage;
 try{
  homepage=await reader(website);
 }catch(error){
  if(transientWebsiteError(error))throw error;
  if(error?.code!=='ENOTFOUND'&&!/^http_30[1278]$/.test(error?.message||''))return null;
  // Only retry the corresponding www host. Never follow a supplied redirect.
  website='https://www.'+domain+'/';
  try{homepage=await reader(website)}catch(error){if(transientWebsiteError(error))throw error;return null}
 }
 const identity=exactWebsiteIdentity(homepage,row.orgnr);
 if(identity===false)return null;
 const fromPage=(html,source)=>{
  // With no registry phone to retain, only save a pair when the same
  // first-party page verifies both identity and a general company number.
  if(missingPhone)return extract(html,row.orgnr,source,website);
  return {orgnr:row.orgnr,exactOrg:true,websiteOnly:true,website,source};
 };
 if(identity===true){
  const found=fromPage(homepage,website);
  if(found)return found;
 }
 const links=linkedContactPaths(homepage,website);
 // One linked contact page takes priority; keep a conventional fallback
 // without increasing the existing maximum of two evidence-page reads.
 const paths=links.length?[links[0],links[1]??'/kontakt/']:['/kontakt/'];
 let temporaryError=null;
 for(const path of new Set(paths)){
  const source=new URL(path,website).href;
  try{
   const html=await reader(source);
   const pageIdentity=exactWebsiteIdentity(html,row.orgnr);
   if(pageIdentity===false)return null;
   if(pageIdentity===true){
    const found=fromPage(html,source);
    if(found)return found;
   }
  }catch(error){if(transientWebsiteError(error))temporaryError??=error;if(/non_public_address/.test(error?.message||''))return null}
 }
 if(temporaryError)throw temporaryError;
 return null;
}

module.exports={publicV4,extract,resolveKnown,read,resolveFreeWebsite,transientWebsiteError};
