'use strict';
const { findRelated } = require('./related-company-snapshot.cjs');
const { basis } = require('../related-companies');
const host = 'https://www.orgindex.se';
const idRx = /^[0-9]{2}[2-9][0-9]{7}$/;
const tokens = { ordinaryBootstrap:"const n=new URLSearchParams(location.search).get('orgnr')||'';try{if(!/^\\d{6}-?\\d{4}$/.test(n))throw Error('Ogiltigt organisationsnummer');const r=await fetch('/api/company?orgnr='+encodeURIComponent(n), {cache:'no-store'});const d=await r.json();if(!r.ok)throw Error(d.error||'Kunde inte hämta företaget');" };
const moneyKeys = ['netRevenue','netProfit','profitAfterFinancialItems','totalAssets','equity'];
const periodKeys = ['periodStart','periodEnd'];
const iso = /^\d{4}-\d{2}-\d{2}$/;
const decimal = /^-?\d+(?:\.\d+)?$/;
const format = new Intl.NumberFormat('sv-SE');
const descriptionList = new Intl.ListFormat('sv-SE');
const esc = value => String(value??'').replace(/[<>&"']/g,x=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'})[x]);
const str = (v, max=200) => typeof v==='string' ? v.trim().slice(0,max) : '';
function amount(v) {
 if(typeof v==='number') return Number.isFinite(v)?v:null;
 return typeof v==='string'&&v.length<=80&&decimal.test(v.trim())&&Number.isFinite(Number(v)) ? v.trim() : null;
}
function http(v) {
 try { const u=new URL(v); return /^https?:$/.test(u.protocol)&&!u.username&&!u.password&&u.hostname.includes('.')&&u.href.length<=1000 ? u : null; } catch { return null; }
}
const tel = v => typeof v === 'string' && /^tel:\+?[0-9][0-9() -]{2,19}$/.test(v) ? v : '';
function entity(v) {
 return v&&idRx.test(v.orgnr)&&str(v.name) ? {orgnr:v.orgnr,name:str(v.name),sourceName:str(v.sourceName),sourceUrl:http(v.sourceUrl)?.href??null} : null;
}
function project(raw,id) {
 if(!raw||raw.orgnr!==id||!idRx.test(id)||!str(raw.name)) throw Error('Profile mismatch');
 const p={orgnr:id};
 for(const k of ['name','source','address','coAddress','postalCode','city','sni','industryName','registrationDate','employeesStatus'])p[k]=str(raw[k]);
 p.businessDescription=str(raw.businessDescription,3000);
 const emp=raw.latestEmployees;
 p.latestEmployees=emp&&typeof emp==='object'
  ? {count:amount(emp.count)===null?null:String(emp.count),periodStart:iso.test(emp.periodStart??'')?emp.periodStart:null,periodEnd:iso.test(emp.periodEnd??'')?emp.periodEnd:null,source:str(emp.source)}
  : null;
 p.annualAccounts=(Array.isArray(raw.annualAccounts)?raw.annualAccounts:[])
 .filter(x=>x&&iso.test(x.periodEnd))
 .sort((a,b)=>b.periodEnd.localeCompare(a.periodEnd) || String(b.periodStart??'').localeCompare(String(a.periodStart??'')))
 .map(a=>Object.fromEntries([...periodKeys.map(k=>[k,iso.test(a[k]??'')?a[k]:null]),...moneyKeys.map(k=>[k,amount(a[k])])]));
 if(p.annualAccounts.length>100)throw Error('Account snapshot exceeds pilot budget');
 const c=raw.contactInfo??{};
 const phoneUrl=tel(c.phoneUrl), website=http(c.website);
 p.contactInfo={phone:phoneUrl?str(c.phone,60):null,phoneUrl:phoneUrl||null,website:website?.href??null,status:str(c.status),
  postalAddress:str(c.postalAddress),visitingAddress:str(c.visitingAddress),deliveryAddress:str(c.deliveryAddress),
  sources:(Array.isArray(c.sources)?c.sources:[]).slice(0,12).flatMap(s=>{
    const url=http(s?.url), name=str(s?.name,120);
    const fields=(Array.isArray(s?.fields)?s.fields:[]).filter(f=>(f==='phone'&&phoneUrl)||(f==='website'&&website));
    return url&&name&&fields.length?[{url:url.href,name,fields,checkedAt:iso.test(s.checkedAt??'')?s.checkedAt:null}]:[];
  })
 };
 p.parentCompany=entity(raw.parentCompany);
 p.subsidiaries=(Array.isArray(raw.subsidiaries)?raw.subsidiaries:[]).slice(0,50).map(entity).filter(Boolean);
 // Do not freeze personal identifiers or ownership names into a bundled public snapshot.
 p.beneficialOwnership={status:'not_loaded'};
 return p;
}
function spliceOnce(input,from,to){
 if(input.split(from).length!==2) throw Error('Template marker mismatch: '+from.slice(0,70));
 return input.replace(from,()=>to);
}
function render(template, route, raw, linkedPeers=[], { live = false } = {}) {
 const match=/^\/bolag\/(?:foretag\/)?([0-9]{10})$/.exec(route);
 if(!match)throw Error('Invalid canonical route');
 const p=project(raw,match[1]), c=p.contactInfo;
 const ownership = raw.beneficialOwnership;
 // Live responses can use the same verified public fields as the company API.
 // Leave names out of pre-generated snapshots.
 if (live && ownership?.status === 'reported') {
  p.beneficialOwnership = {
   status:'reported', sourceName:str(ownership.sourceName), sourceUrl:http(ownership.sourceUrl)?.href,
   sourceUpdatedAt:iso.test(ownership.sourceUpdatedAt ?? '') ? ownership.sourceUpdatedAt : null,
   checkedAt:iso.test(ownership.checkedAt ?? '') ? ownership.checkedAt : null,
   owners:(Array.isArray(ownership.owners) ? ownership.owners : []).flatMap(owner => str(owner?.name) ? [
    {name:str(owner.name), controlExtent:str(owner.controlExtent)},
   ] : []),
  };
 }
 const snapshot=JSON.stringify(p).replace(/[<>&\u2028\u2029]/g,x=>'\\u'+x.charCodeAt(0).toString(16).padStart(4,'0'));
 if(Buffer.byteLength(snapshot)>65536)throw Error('Pilot snapshot too large');
 const swap=(from,to)=>{template=spliceOnce(template,from,to);};
 const field=(id,value)=>{
  const re=new RegExp('(<(a|dd|dl|p|h1|strong|div|span|time|ul)\\s+[^>]*\\bid="'+id+'"[^>]*>)([\\s\\S]*?)(</\\2>)');
  if(!re.test(template))throw Error('Missing field '+id);
  template=template.replace(re,(_,open,_tag,_old,close)=>open+value+close);
 };
 const a=(href,label)=>'<a href="'+esc(href)+'">'+esc(label)+'</a>';
 const sourceLink = (href, label, title) => '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer"' +
  (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(label) + '</a>';
 const showField = (id, value) => {
  field(id, value);
  swap('id="' + id + '" hidden', 'id="' + id + '"');
 };
 const n=p.orgnr.slice(0,6)+'-'+p.orgnr.slice(6);
 const nameAndPlace = p.name + (p.city ? ' i ' + p.city : '');
 const available = [p.annualAccounts.length && 'bokslut', c.phone && 'telefonnummer', c.website && 'hemsida'].filter(Boolean);
 const description = nameAndPlace + ', organisationsnummer ' + n + '.' +
  (available.length ? ' Se ' + descriptionList.format(available) + '.' : ' Se registrerade företagsuppgifter.');
 swap('<meta name="robots" content="noindex">','<meta name="robots" content="index,follow"><link rel="canonical" href="'+host+route+'"><meta name="description" content="'+esc(description)+'">');
 swap('<title>Företagsprofil – Orgindex</title>','<title>'+esc(p.name)+' – org.nr '+n+' | Orgindex</title>');
 swap('<div id="profile" hidden>','<div id="profile">');
 swap('<p id="status" role="status">Hämtar företagsuppgifter…</p>','<p id="status" role="status" hidden></p>');
 field('name',esc(p.name));field('number','Organisationsnummer: '+n);
 if(p.city)field('company-city',esc(p.city));
 if(p.industryName)field('industry-name',esc(p.industryName));
 if (iso.test(p.registrationDate) && Number.isFinite(Date.parse(p.registrationDate))) {
  field('company-registration-date',p.registrationDate.slice(0,4));
  swap('id="company-registration-date"', 'id="company-registration-date" datetime="'+p.registrationDate+'"');
  swap('id="company-registration" hidden','id="company-registration"');
 }
 if (p.businessDescription) {
  field('company-activity-text',esc(p.businessDescription));
  swap('id="company-activity" hidden','id="company-activity"');
 }
 if (p.latestEmployees?.count != null && Number(p.latestEmployees.count) >= 0) {
  field('company-employees',esc(format.format(p.latestEmployees.count)));
  swap('id="company-employees" data-missing="true"','id="company-employees" data-missing="false"');
  const { periodStart, periodEnd, source } = p.latestEmployees;
  const note = ['Medelantal', periodEnd ? 'bokslut ' + periodEnd.slice(0,4) : '', source];
  field('company-employees-note', esc(note.filter(Boolean).join(' · ')));
  if (periodStart && periodEnd) swap('id="company-employees-note"',
   'id="company-employees-note" title="Räkenskapsperiod ' + periodStart + '–' + periodEnd + '"');
 }
 const postal=c.postalAddress||[p.coAddress,p.address,[p.postalCode,p.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
 if(postal)field('postal-address',esc(postal));
 if(c.phoneUrl&&c.phone)field('company-contact-phone',a(c.phoneUrl,c.phone));
 if(c.website)field('company-contact-website',a(c.website,http(c.website).hostname));
 const addresses = [['Besöksadress',c.visitingAddress],['Godsleverans',c.deliveryAddress]]
  .filter(([, value]) => value);
 if (addresses.length) showField('company-contact-details', addresses.map(([label, value]) =>
  '<div><dt>' + label + '</dt><dd>' + esc(value) + '</dd></div>').join(''));
 if (c.sources.length) showField('company-contact-source', 'Källa: ' + c.sources.map(s => {
  const labels = c.sources.length > 1 ? s.fields.map(field => field === 'phone' ? 'Telefon' : 'Hemsida').join(' och ') + ': ' : '';
  return labels + sourceLink(s.url, s.name, s.checkedAt ? 'Kontrollerad ' + s.checkedAt : '');
 }).join(' · '));
 const parent = p.parentCompany;
 if (parent && parent.orgnr !== p.orgnr) {
  field('parent-company-link', esc(parent.name));
  swap('id="parent-company-link"', 'id="parent-company-link" href="/foretag.html?orgnr=' + parent.orgnr + '"');
  let note = 'Moderbolag';
  if (parent.sourceName && parent.sourceUrl?.startsWith('https://')) note += ' · Källa: ' + sourceLink(parent.sourceUrl,parent.sourceName);
  else if (parent.sourceName && !parent.sourceUrl) note += ' · Källa: ' + esc(parent.sourceName);
  field('parent-company-note', note);
  swap('id="company-parent" hidden','id="company-parent"');
 }
 const children = p.subsidiaries.filter(child => child.orgnr !== p.orgnr);
 if (children.length) {
  field('company-subsidiaries', children.map(child => '<li>' + a('/foretag.html?orgnr=' + child.orgnr,child.name) + '</li>').join(''));
  field('company-structure-status','Verifierade direkta dotterbolag. Listan kan vara ofullständig.');
 }
 const publicOwnership = p.beneficialOwnership;
 if (publicOwnership.owners?.length) {
  showField('beneficial-owners-list', publicOwnership.owners.map(owner => '<div><dt>' + esc(owner.name) + '</dt><dd>' +
   esc(owner.controlExtent ? 'Kontroll: ' + owner.controlExtent : 'Kontrollomfattning saknas') + '</dd></div>').join(''));
  swap('id="beneficial-owners-status"', 'id="beneficial-owners-status" hidden');
  if (publicOwnership.sourceName && publicOwnership.sourceUrl?.startsWith('https://')) {
   const dates = [publicOwnership.sourceUpdatedAt && 'Källan uppdaterad ' + publicOwnership.sourceUpdatedAt,
    publicOwnership.checkedAt && 'Kontrollerad ' + publicOwnership.checkedAt].filter(Boolean);
   showField('beneficial-owners-source', ['Källa: ' + sourceLink(publicOwnership.sourceUrl,publicOwnership.sourceName), ...dates].join(' · '));
  }
 }
 if(p.annualAccounts.length){
   const first=p.annualAccounts.at(-1).periodEnd.slice(0,7), last=p.annualAccounts[0].periodEnd.slice(0,7);
   const range=first===last?first:first+'–'+last;
   field('financial-coverage',esc(p.annualAccounts.length+(p.annualAccounts.length===1?' bokslutsperiod':' bokslutsperioder')
    +' visas ('+range+'). Uppgifter för övriga perioder visas inte här.'));
   swap('id="financial-coverage" hidden','id="financial-coverage"');
   // Finance values rendered as text until the ordinary chart hydrates.
   const money=v=>v===null?'Uppgift saknas':esc(format.format(v));
   field('financial-chart','<div class="chart-table-scroll" data-company-account-history tabindex="0" role="region" aria-label="Bokslutstabell"><table><caption>Verifierade bokslut från Bolagsverket, belopp i kronor</caption><thead><tr><th>Periodslut</th><th>Nettoomsättning</th><th>Årets resultat</th><th>Resultat efter finansnetto</th><th>Summa tillgångar</th><th>Eget kapital</th></tr></thead><tbody>'+
    p.annualAccounts.map(x=>'<tr><th scope="row">'+x.periodEnd+'</th>'+moneyKeys.map(k=>'<td>'+money(x[k])+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>');
   swap('<div class="empty" id="financial-chart">','<div class="chartbox" id="financial-chart">');
 }
 const peers=linkedPeers.slice(0,4).filter(x=>Array.isArray(x)&&/^\/bolag\/(?:foretag\/)?[0-9]{10}$/.test(x[0])&&!x[0].endsWith(p.orgnr)&&str(x[1]));
 const related = findRelated(p);
 for (const peer of related?.peers ?? []) {
   if (peers.length === 4) break;
   if (peer.href.startsWith('/bolag/') && !peers.some(([href]) => href === peer.href)) peers.push([peer.href, peer.name]);
 }
 if(peers.length){
   const region='<section class="card company-structure" id="related-companies" aria-labelledby="related-companies-title" hidden>';
   swap(region,region.replace(' hidden',''));
   if (related) swap('<h2 id="related-companies-title">Liknande företag</h2>',
     '<h2 id="related-companies-title">Liknande företag i '+esc(related.city)+'</h2>');
   const marker='<p class="source-note"></p>\n <ul hidden></ul>\n <a class="related-search" rel="nofollow"></a>';
   const more=related?.href ?? '/?'+new URLSearchParams({bransch:p.sni.replace('.',''),ort:p.city,liknande:p.orgnr})+'#sok';
   if(new Set(peers.map(x=>x[0])).size!==peers.length)throw Error('Duplicate peers');
   const note = related ? basis(related) : 'Registrerad bransch och postort enligt SCB.';
   swap(marker,'<p class="source-note">'+esc(note)+'</p><ul>'+peers.map(([path,label])=>'<li>'+a(path,label)+'</li>').join('')+'</ul><a class="related-search" rel="nofollow" href="'+esc(more)+'">Sök fler företag i branschen</a>');
   swap('window.orgindexRelated?.render(d, displayCity, document);','/* Server snapshot already supplies verified canonical peers. */');
 }
 const data = snapshot;
 swap(tokens.ordinaryBootstrap,"try{const d="+data+";");
 swap("phoneMissing.textContent = contact.status", "if(phoneMissing) phoneMissing.textContent = contact.status");
 swap("document.querySelector('#company-contact-website .contact-missing').textContent = 'Ingen verifierad webbadress';","const websiteMissing=document.querySelector('#company-contact-website .contact-missing'); if(websiteMissing) websiteMissing.textContent = 'Ingen verifierad webbadress';");
 return {html:template, snapshot:p};
}
module.exports={render,project};

