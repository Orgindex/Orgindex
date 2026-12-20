'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const pilot = require('./static-financial-history.json');
const host='https://www.orgindex.se';
const idRx=/^5\d{9}$/;
const monthDate=/^\d{4}-\d{2}-\d{2}$/;
const amountRx=/^-?\d{1,15}$/;
const sourceRx=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const kroner=new Intl.NumberFormat('sv-SE');
const months=n=>n.slice(0,7);
const unique=(s,needle)=>s.split(needle).length===2;
function validate(periods){
 if(!Array.isArray(periods)||periods.length<1||periods.length>10)throw Error('Invalid history budget');
 let last='';
 for(const row of periods){
  if(!Array.isArray(row)||row.length!==5)throw Error('Invalid paired period');
  const [start,end,revenue,profit,documentId]=row;
  const validDate=d=>typeof d==='string'&&monthDate.test(d)&&Number(d.slice(0,4))>=1900&&Number(d.slice(0,4))<=2100&&!Number.isNaN(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
  if(!validDate(start)||!validDate(end)||start>end||end<=last||
    typeof revenue!=='string'||typeof profit!=='string'||!amountRx.test(revenue)||!amountRx.test(profit)||
    typeof documentId!=='string'||!sourceRx.test(documentId))throw Error('Invalid paired period');
  last=end;
 }
}
function chart(periods,index,label,unit){
 const amounts=periods.map(r=>Number(r[index]));
 const lo=Math.min(0,...amounts), hi=Math.max(0,...amounts);
 const w=Math.max(320,periods.length*58+40), span=w-34;
 const y=v=>Math.round((14+(hi-v)*86/(hi-lo||1))*100)/100;
 const baseline=y(0), band=span/periods.length;
 const items=periods.map((row,i)=>{
  const value=amounts[i], x=17+(i+.5)*band, yy=y(value);
  const title='<title>'+row[1]+': '+kroner.format(value)+' kr</title>';
  const stroke=value<0?'#ab452e':'#215584';
  const mark=value===0?'<circle cx="'+x+'" cy="'+yy+'" r="3" fill="'+stroke+'"/>':
   '<rect x="'+(x-11)+'" y="'+Math.min(yy,baseline)+'" width="22" height="'+Math.max(1,Math.abs(yy-baseline))+'" fill="'+stroke+'"/>';
  return '<g>'+title+mark+'<text x="'+x+'" y="122" text-anchor="middle" font-size="10">'+months(row[1])+'</text></g>';
 }).join('');
 const tick=v=>unit==='Mkr'?kroner.format(v/1000000):kroner.format(v);
 return '<figure style="margin:12px 0"><figcaption>'+label+' ('+unit+') · skala '+tick(lo)+' till '+tick(hi)+'</figcaption>'+
  '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="'+label+' per period. Exakta belopp i tabellen." viewBox="0 0 '+w+' 130" style="display:block;width:100%;max-width:38rem;height:auto">'+
  '<line x1="13" y1="'+baseline+'" x2="'+(w-13)+'" y2="'+baseline+'" stroke="#52677e"/>'+items+'</svg></figure>';
}
function appendHistory(html,id,periods){
 if(!idRx.test(id)||!unique(html,'rel="canonical" href="'+host+'/bolag/'+id+'"')||
    !unique(html,'</main>')||html.includes('id="static-financial-history"'))throw Error('Unexpected legacy template');
 const marker='<p><a href="/foretag.html?orgnr='+id+'">';
 if(!unique(html,marker))throw Error('Legacy detail link missing or repeated');
 validate(periods);
 const rows=periods.map(([start,end,rev,result])=>'<tr><td>'+start+'</td><th scope="row">'+end+
  '</th><td>'+kroner.format(Number(rev))+'</td><td>'+kroner.format(Number(result))+'</td></tr>').reverse().join('');
 const start=months(periods[0][1]),end=months(periods.at(-1)[1]);
 const shown=new Set(periods.map(r=>Number(r[1].slice(0,4))));
 const gaps=[];
 for(let y=Number(start.slice(0,4));y<=Number(end.slice(0,4));y++)if(!shown.has(y))gaps.push(y);
 const coverage=periods.length+(periods.length===1?' bokslutsperiod':' bokslutsperioder')+' visas ('+(start===end?end:start+'–'+end)+').'+
  (gaps.length?' Inga uppgifter visas för '+gaps.join(', ')+'.':'');
 const section='<section id="static-financial-history" aria-labelledby="static-financial-title"><h2 id="static-financial-title">Bokslutshistorik</h2><p>'+coverage+' Uppgifter för övriga perioder visas inte här.</p>'+
  chart(periods,2,'Nettoomsättning','Mkr')+chart(periods,3,'Årets resultat','kr')+
  '<div style="overflow:auto" tabindex="0" role="region" aria-label="Belopp per bokslutsperiod"><table><caption>Bolagets bokslut från Bolagsverket, belopp i kronor</caption>'+
  '<thead><tr><th scope="col">Periodstart</th><th scope="col">Periodslut</th><th scope="col">Nettoomsättning</th><th scope="col">Årets resultat</th></tr></thead><tbody>'+rows+'</tbody></table></div></section>';
 return html.replace(marker,()=>section+marker);
}
async function writePilot(output,pages,routes,batch=pilot){
 const entries=Object.entries(batch);
 if(entries.length!==2||Buffer.byteLength(JSON.stringify(batch))>8192)throw Error('Invalid financial pilot budget');
 const changes=[];
 for(const [id,{folder,periods}] of entries){
  if(!idRx.test(id)||routes.get(id)!=='/bolag/'+id||!['seo-pilot-pages','seo-company-pages'].includes(folder))
   throw Error('Financial pilot canonical mismatch');
  const file=path.join(output,folder,id+'.html');
  if(!pages.get(id)?.includes(file))throw Error('Financial pilot file missing');
  changes.push([file,appendHistory(await fs.readFile(file,'utf8'),id,periods)]);
 }
 for(const [file,html] of changes)await fs.writeFile(file,html);
 return changes.length;
}
module.exports={appendHistory,writePilot};
