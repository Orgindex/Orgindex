'use strict';

const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {render}=require('../lib/canonical-company.cjs');
const hydrate=require('../lib/orgindex-ready-contact.cjs');
const profiles=require('../lib/orgindex-ready-profiles.json');
const publicHost='https://www.orgindex.se';
const base='/bolag/foretag/';
const ids=Object.keys(profiles).sort();
let template;
const pages=new Map();
const xml='<?xml version="1.0" encoding="UTF-8"?>\n'+
 '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+
 ids.map(id=>'<url><loc>'+publicHost+base+id+'</loc></url>').join('\n')+'\n</urlset>\n';
function handler(req,res,env=process.env) {
 const send=(code,type,body)=>{
  res.statusCode=code;
  res.setHeader('content-type',type+'; charset=utf-8');
  res.setHeader('cache-control','no-store');
  // Until a reviewed release, this route never becomes eligible for indexing.
  res.setHeader('x-robots-tag','noindex, nofollow');
  return res.end(req.method==='HEAD'?undefined:body);
 };
 if(!['GET','HEAD'].includes(req.method)){
  res.setHeader('allow','GET, HEAD');return send(405,'text/plain','Metoden stöds inte');
 }
 if(env.VERCEL_ENV!=='preview')return send(404,'text/plain','Företagssidan hittades inte');
 const id=req.query?.pilot;
 if(id==='sitemap')return send(200,'application/xml',xml);
 if(typeof id!=='string'||!Object.hasOwn(profiles,id))return send(404,'text/plain','Företagssidan hittades inte');
 try{
  if(!pages.has(id)){
   const raw=profiles[id];
   if(raw.orgnr!==id||!raw.annualAccounts.some(a=>a.netRevenue!=null&&a.netProfit!=null))throw Error('Missing eligibility');
   template||=readFileSync(join(__dirname,'../foretag.html'),'utf8');
   // Keep the published SSR financial data when the contact API is unavailable.
   const {html}=render(template,base+id,raw,[],{hydrateContacts:hydrate});
   pages.set(id,html);
  }
  return send(200,'text/html',pages.get(id));
 }catch(e){console.error('Orgindex ready profile failed:',e.name);return send(503,'text/plain','Företagssidan kunde inte öppnas just nu');}
}
module.exports=handler;
