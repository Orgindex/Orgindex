const MAX_BATCH_SIZE=12;

function validOrg(n){return typeof n==="string"&&/^\d{2}[2-9]\d{7}$/.test(n)&&[...n].reduce((s,c,i)=>{const v=+c*(i%2?1:2);return s+Math.floor(v/10)+v%10},0)%10===0}

function site(s){if(typeof s!=="string"||s.length>2048)return null;const m=s.match(/^https:\/\/((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63})(\/[^\\\s#]*)?$/i);return m?{hostname:m[1].toLowerCase(),href:"https://"+m[1].toLowerCase()+(m[2]||"/")}:null}

function phone(s){if(typeof s!=="string"||!/^[+0-9 ().-]+$/.test(s))return null;let n=s.replace(/[\s().-]/g,"");if(n.startsWith("0046"))n="+46"+n.slice(4);if(n.startsWith("0"))n="+46"+n.slice(1);return /^\+46[1-9]\d{5,9}$/.test(n)?n:null}

function evidence(row,e){
 if(!validOrg(row.orgnr)||!e||e.conflict||row.company_status===9||e.orgnr!==row.orgnr||e.exactOrg!==true)return null;
 const u=site(e.website),s=site(e.source);
 if(!u||!s||u.hostname.replace(/^www\./,"")!==s.hostname.replace(/^www\./,"")||Number(row.phone_marketing_block_type)!==1)return null;
 const old=phone(row.phone);
 if(e.websiteOnly===true){
  if(row.website_url!==null||!old||!["registry","verified_site"].includes(row.phone_origin))return null;
  return {orgnr:row.orgnr,website:u.href,source:s.href,phone:row.phone,phoneUri:"tel:"+old,previousPhone:row.phone,previousOrigin:row.phone_origin,previousWebsite:null,writePhone:false,writeWebsite:true};
 }
 if(e.publicPrimary!==true)return null;
 const p=phone(e.phone);
 if(!p||e.phone.trim().length>64)return null;
 if(row.website_url&&site(row.website_url)?.hostname.replace(/^www\./,"")!==u.hostname.replace(/^www\./,""))return null;
 if(row.phone!==null&&old!==p&&row.phone_origin!=="registry")return null;
 if(row.phone!==null&&old!==p&&e.replacementProof!==true)return null;
 return {orgnr:row.orgnr,website:row.website_url||u.href,source:s.href,phone:e.phone.trim(),phoneUri:"tel:"+p,previousPhone:row.phone,previousOrigin:row.phone_origin,previousWebsite:row.website_url,writePhone:row.phone===null||old!==p||(row.phone_origin==="registry"&&e.replacementProof===true),writeWebsite:row.website_url===null};
}

function complete(p,expected){if(!p||!validOrg(expected.orgnr)||!site(expected.website)||p.orgnr!==expected.orgnr||!Array.isArray(p.annualAccounts)||!p.contactInfo)return false;const c=p.contactInfo;if(phone(c.phone)!==phone(expected.phone)||!phone(expected.phone)||site(c.website)?.href!==site(expected.website)?.href)return false;const a=p.annualAccounts.filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x.periodEnd||""));const end=Math.max(...a.map(x=>+x.periodEnd.slice(0,4)));const number=x=>x!==null&&x!==undefined&&String(x).trim()!==""&&Number.isFinite(Number(x));return a.some(x=>+x.periodEnd.slice(0,4)>=end-9&&number(x.netRevenue)&&number(x.netProfit))}

async function runBatch(state,adapter,batchSize=10){if(!Number.isInteger(batchSize)||batchSize<1||batchSize>MAX_BATCH_SIZE)throw Error("bad batch size");const cursor=state.cursor||"0000000000";if(!/^\d{10}$/.test(cursor)||!Array.isArray(state.pending||[]))throw Error("bad state");const rows=await adapter.load(cursor,batchSize);if(rows.length>batchSize||rows.some((r,i)=>typeof r.orgnr!=="string"||!/^\d{10}$/.test(r.orgnr)||r.orgnr<=(i?rows[i-1].orgnr:cursor)))throw Error("bad queue order");const results=await Promise.all(rows.map(async row=>{if(!validOrg(row.orgnr))return {orgnr:row.orgnr,status:"invalid"};try{const e=evidence(row,await adapter.resolve(row));return e?{orgnr:row.orgnr,e}:{orgnr:row.orgnr,status:"held"}}catch(err){return {orgnr:row.orgnr,status:"retry",error:String(err.code||err.name||"error")}}}));const pending=new Map((state.pending||[]).map(x=>[x.orgnr,x]));let saved=0,verified=0;const receipts=[];for(const r of results){if(r.status==="retry"){receipts.push(r);continue}if(r.e){try{const result=await adapter.save(r.e);if(result.changed||result.alreadyMatches){pending.set(r.orgnr,{orgnr:r.orgnr,phone:r.e.phone,website:r.e.website});saved+=Number(result.changed===true);r.status=result.changed?"saved":"already_matches"}else r.status="conflict"}catch(err){throw err}}receipts.push({orgnr:r.orgnr,status:r.status});}let next=cursor;for(const r of receipts){next=r.orgnr}for(const [id,x] of [...pending].slice(0,10)){try{if(complete(await adapter.publicRead(id),x)){const added=await adapter.recordVerified(id);pending.delete(id);verified+=Number(added===true)}}catch{break}}return {cursor:next,pending:[...pending.values()],saved,verified,receipts,exhausted:rows.length===0}}

module.exports={MAX_BATCH_SIZE,validOrg,site,phone,evidence,complete,runBatch};
