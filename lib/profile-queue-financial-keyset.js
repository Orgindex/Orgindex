'use strict';
// Isolated candidate-selector prototype. No writes or scheduling.
const SELECT_READY_FINANCIAL_KEYS = "SELECT DISTINCT orgnr FROM orgindex_annual_accounts\nWHERE orgnr > $1 AND orgnr ~ '^[0-9]{10}$'\nAND reporting_scope='company' AND currency='SEK'\nAND source='Bolagsverket' AND net_revenue IS NOT NULL AND net_profit IS NOT NULL\nAND period_end>=current_date-interval '4 years'\nORDER BY orgnr LIMIT $2";
const SELECT_FINANCIAL_KEYS = "SELECT DISTINCT orgnr FROM orgindex_annual_accounts\nWHERE orgnr > $1 AND orgnr ~ '^[0-9]{10}$'\nAND reporting_scope='company' AND currency='SEK'\nAND net_revenue IS NOT NULL AND net_profit IS NOT NULL\nORDER BY orgnr LIMIT $2";
function contains(ids,id){let lo=0,hi=ids.length;while(lo<hi){const m=(lo+hi)>>1;if(ids[m]<id)lo=m+1;else hi=m}return ids[lo]===id}
async function findFinancialCandidates(ids,position,readKeys,select,now=Date.now,limit=10,size=512,maxPages=8,budget=4000){
 const deadline=now()+budget;const {pass}=position;let cursor=position.cursor,checked=0,pages=0;const rows=[];
 if(!/^\d{10}$/.test(cursor)||!['preferred','other'].includes(pass)||!Number.isInteger(limit)||limit<1||!Number.isInteger(size)||size<1)throw Error('bad financial position');
 // The caller must enforce the remaining budget in its DB statement timeout.
 while(rows.length<limit&&pages<maxPages&&now()<deadline){
  const keys=await readKeys(cursor,size,Math.max(0,deadline-now()));
  if(!Array.isArray(keys)||keys.length>size||keys.some((k,i)=>typeof k!=='string'||!/^\d{10}$/.test(k)||k<=(i?keys[i-1]:cursor)))throw Error('bad financial keys');
  if(!keys.length)return rows.length?{rows,next:{cursor,pass},checked,pages,exhausted:false}:{rows,next:{cursor:'0000000000',pass:pass==='preferred'?'other':'preferred'},checked,pages,exhausted:true};
  const page=keys.filter(k=>contains(ids,k));
  const remaining=limit-rows.length;
  // Do not advance the cursor over an unselected page when the deadline expires.
  if(now()>=deadline) break;
  const picked=page.length?await select(page,remaining,Math.max(0,deadline-now())):[];
  if(!Array.isArray(picked)||picked.length>remaining||picked.some((r,i)=>!page.includes(r?.orgnr)||(i>0&&r.orgnr<=picked[i-1].orgnr)))throw Error('bad financial candidate order');
  cursor=picked.length===remaining?picked.at(-1).orgnr:keys.at(-1);
  checked+=keys.findIndex(k=>k===cursor)+1;pages++;
  rows.push(...picked);
 }
 return {rows,next:{cursor,pass},checked,pages,exhausted:false};
}
module.exports={SELECT_READY_FINANCIAL_KEYS,SELECT_FINANCIAL_KEYS,findFinancialCandidates};
