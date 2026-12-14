// Durable, bounded profile enrichment. No source or queue message can choose a database.
const {Client}=require('pg');
const {QueueClient}=require('@vercel/queue');
const {runBatch,complete,site}=require('./profile-queue-core');
const {resolveKnown}=require('./profile-queue-source');
const {discoverSites,resolveWithDiscovery}=require('./profile-queue-discovery');
const {SELECT_CANDIDATES,SAVE,HOLD,RETRY,VERIFY}=require('./profile-queue-sql');
const PROD={job:'profile-queue-v1',topic:'orgindex-profile-queue-v1',branch:'br-bold-sunset-bg7m79ie',env:'production',ref:'main',delay:300,maxSteps:null};
const PREVIEW={job:'preview-continuous-v2',topic:'orgindex-profile-queue-continuous-preview',branch:'br-autumn-meadow-bg17asl0',env:'preview',ref:'test/profile-queue-20261214',delay:1,maxSteps:2};
const PROJECT='proud-art-45680477';
const SELECT=SELECT_CANDIDATES.replace('WHERE ct.orgnr > $1',"WHERE ct.phone IS NULL AND ct.website_origin='verified_site' AND ct.orgnr > $1");
const PREVIEW_SELECT=SELECT_CANDIDATES.replace('WHERE ct.orgnr > $1',"WHERE ((ct.phone IS NULL AND ct.website_origin='verified_site') OR (ct.website_url IS NULL AND ct.phone IS NOT NULL)) AND ct.orgnr > $1");
const queue=new QueueClient();
async function connect(cfg){
 if(process.env.VERCEL_ENV!==cfg.env||process.env.VERCEL_GIT_COMMIT_REF!==cfg.ref)throw Error('wrong_deployment_environment');
 const client=new Client({connectionString:cfg.env==='preview'?(process.env.PROFILE_QUEUE_TEST_DATABASE_URL||process.env.DATABASE_URL):process.env.DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:8000});
 await client.connect();
 try{const r=(await client.query("SELECT current_setting('neon.project_id',true) AS project,current_setting('neon.branch_id',true) AS branch")).rows[0];if(r?.project!==PROJECT||r?.branch!==cfg.branch)throw Error('wrong_database_branch');return client}catch(e){await client.end();throw e}
}
function validMessage(cfg,m){return m?.job===cfg.job&&Number.isSafeInteger(m.step)&&m.step>0}
function nextCursor(r){return r.exhausted?'0000000000':r.cursor}
function stateDecision(cfg,state,step){
 if(!state||!state.enabled)return 'disabled';
 if(step<=state.last_step)return 'replay';
 if(step!==state.last_step+1)throw Error('out_of_order_step');
 if(cfg.maxSteps!==null&&step>cfg.maxSteps)throw Error('test_limit');
 return 'process';
}
function nextMessage(cfg,state){
 if(!state?.enabled)return null;
 const step=Number(state.last_step)+1;
 const delaySeconds=Math.max(0,Math.min(cfg.delay,Math.ceil((new Date(state.next_due_at).getTime()-Date.now())/1000)));
 return {body:{job:cfg.job,step},options:{idempotencyKey:cfg.job+':'+step,delaySeconds,retentionSeconds:172800}};
}
async function publicRead(cfg,id){
 const host=cfg.env==='production'?'www.orgindex.se':process.env.VERCEL_URL;
 if(!host||cfg.env==='preview'&&!/^[a-z0-9-]+\.vercel\.app$/i.test(host))throw Error('bad_public_host');
 const headers={Accept:'application/json','Cache-Control':'no-cache'};
 if(cfg.env==='preview'&&process.env.VERCEL_AUTOMATION_BYPASS_SECRET)headers['x-vercel-protection-bypass']=process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
 const r=await fetch('https://'+host+'/api/company?orgnr='+id,{headers,redirect:'error',signal:AbortSignal.timeout(6000)});
 if(!r.ok)throw Error('public_http_'+r.status);
 return r.json();
}
function officialComplete(p,expected,accounts){
 if(!complete(p,expected)||!Array.isArray(accounts))return false;
 const c=p.contactInfo;
 const sourced=(field,url)=>!!site(url)&&Array.isArray(c.sources)&&c.sources.some(s=>Array.isArray(s.fields)&&s.fields.includes(field)&&site(s.url)?.href===site(url).href);
 if(!sourced('phone',expected.phone_source_url)||!sourced('website',expected.website_source_url))return false;
 const end=Math.max(...p.annualAccounts.filter(a=>/^\d{4}-\d{2}-\d{2}$/.test(a.periodEnd||'')).map(a=>+a.periodEnd.slice(0,4)));
 const amount=x=>typeof x==='string'&&/^-?\d+(?:\.\d+)?$/.test(x);
 return p.annualAccounts.some(a=>/^\d{4}-\d{2}-\d{2}$/.test(a.periodStart||'')&&/^\d{4}-\d{2}-\d{2}$/.test(a.periodEnd||'')&&a.periodStart<=a.periodEnd&&+a.periodEnd.slice(0,4)>=end-9&&amount(a.netRevenue)&&amount(a.netProfit)&&accounts.some(b=>b.orgnr===expected.orgnr&&b.source==='Bolagsverket'&&b.reporting_scope==='company'&&b.currency==='SEK'&&b.periodStart===a.periodStart&&b.periodEnd===a.periodEnd&&b.netRevenue===a.netRevenue&&b.netProfit===a.netProfit));
}
async function verifyPending(client,cfg,read=publicRead){
 const pending=(await client.query("SELECT j.orgnr,j.expected_phone,j.expected_website,ct.phone_source_url,ct.website_source_url,(ct.phone=j.expected_phone AND ct.website_url=j.expected_website AND ct.phone_origin='verified_site' AND ct.website_origin='verified_site' AND ct.phone_marketing_block_type=1) AS current_verified FROM orgindex_profile_queue_journal j LEFT JOIN orgindex_company_contacts ct USING(orgnr) WHERE j.status='saved' AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=now()) ORDER BY j.saved_at,j.orgnr LIMIT 10")).rows;
 if(!pending.length)return {checked:0,verified:0};
 const accounts=(await client.query(`SELECT a.orgnr,a.source,a.reporting_scope,a.currency,a.period_start::text AS "periodStart",a.period_end::text AS "periodEnd",a.net_revenue::text AS "netRevenue",a.net_profit::text AS "netProfit" FROM unnest($1::text[]) ids(orgnr) CROSS JOIN LATERAL (SELECT * FROM orgindex_annual_accounts a WHERE a.orgnr=ids.orgnr AND a.source='Bolagsverket' AND a.reporting_scope='company' AND a.currency='SEK' AND a.net_revenue IS NOT NULL AND a.net_profit IS NOT NULL ORDER BY a.period_end DESC LIMIT 40) a`,[pending.map(x=>x.orgnr)])).rows;
 const results=await Promise.all(pending.map(async x=>{try{return {x,ok:x.current_verified===true&&officialComplete(await read(cfg,x.orgnr),{...x,phone:x.expected_phone,website:x.expected_website},accounts)}}catch(e){return {x,ok:false}}}));
 const guardedVerify=VERIFY.replace('RETURNING orgnr',`AND EXISTS (SELECT 1 FROM orgindex_company_contacts ct WHERE ct.orgnr=orgindex_profile_queue_journal.orgnr AND ct.phone=$2 AND ct.website_url=$3 AND ct.phone_origin='verified_site' AND ct.website_origin='verified_site' AND ct.phone_marketing_block_type=1 AND ct.phone_source_url=$4 AND ct.website_source_url=$5) RETURNING orgnr`);
 let verified=0;
 for(const {x,ok} of results){
  if(ok){verified+=(await client.query(guardedVerify,[x.orgnr,x.expected_phone,x.expected_website,x.phone_source_url,x.website_source_url])).rowCount}
  else await client.query("UPDATE orgindex_profile_queue_journal SET next_attempt_at=now()+interval '15 minutes' WHERE orgnr=$1 AND status='saved' AND expected_phone=$2 AND expected_website=$3",[x.orgnr,x.expected_phone,x.expected_website]);
 }
 return {checked:pending.length,verified};
}
async function processStep(client,cfg,message,resolve=resolveKnown){
 if(!validMessage(cfg,message))throw Error('bad_queue_message');
 let state,receipt=null;
 await client.query('BEGIN');
 try{
  if(!(await client.query('SELECT pg_try_advisory_xact_lock(728495) AS locked')).rows[0].locked)throw Error('profile_worker_busy');
  state=(await client.query('SELECT * FROM orgindex_profile_queue_state WHERE job=$1 FOR UPDATE',[cfg.job])).rows[0];
  const decision=stateDecision(cfg,state,message.step);
  if(decision==='process'){
   let active=0,peak=0;const start=Date.now();
   let discovered=new Map(),discoveryError=null;
   const adapter={
    load:async cursor=>{
     const rows=(await client.query(cfg.env==='preview'?PREVIEW_SELECT:SELECT,[cursor])).rows;
     if(cfg.env==='preview'){try{discovered=await discoverSites(rows)}catch(e){discoveryError=e}}
     return rows;
    },
    resolve:async row=>{active++;peak=Math.max(peak,active);try{
     if(cfg.env==='preview'&&row.website_url===null){if(discoveryError)throw discoveryError;return await resolveWithDiscovery(row,discovered,resolve)}
     return await resolve(row)
    }finally{active--}},
    save:async e=>({changed:(await client.query(SAVE,[e.orgnr,e.phone,e.phoneUri,e.website,e.source,e.previousPhone,e.writePhone,e.writeWebsite,e.previousOrigin,e.previousWebsite])).rowCount===1,alreadyMatches:false}),
    publicRead:async()=>null,recordVerified:async()=>false
   };
   const r=await runBatch({cursor:state.cursor,pending:[]},adapter);
   for(const x of r.receipts){
    if(x.status==='held')await client.query(HOLD,[x.orgnr]);
    if(x.status==='retry')await client.query(RETRY,[x.orgnr]);
   }
   const cursor=nextCursor(r),enabled=cfg.maxSteps===null||message.step<cfg.maxSteps;
   receipt={job:cfg.job,step:message.step,cursor,scanned:r.receipts.length,saved:r.saved,held:r.receipts.filter(x=>x.status==='held').length,retry:r.receipts.filter(x=>x.status==='retry').length,conflict:r.receipts.filter(x=>x.status==='conflict').length,invalid:r.receipts.filter(x=>x.status==='invalid').length,peak,exhausted:r.exhausted,elapsedMs:Date.now()-start};
   state=(await client.query("UPDATE orgindex_profile_queue_state SET cursor=$2,last_step=$3,enabled=$4,next_due_at=now()+($5::integer*interval '1 second'),updated_at=now(),receipt=$6::jsonb WHERE job=$1 RETURNING *",[cfg.job,cursor,message.step,enabled,cfg.delay,JSON.stringify(receipt)])).rows[0];
   if(cfg.env==='preview')await client.query('INSERT INTO orgindex_profile_queue_test_runs(pilot,step,cursor,receipt) VALUES($1,$2,$3,$4::jsonb)',[cfg.job,message.step,cursor,JSON.stringify(receipt)]);
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}
 return {state,receipt};
}
async function handle(cfg,message){
 const client=await connect(cfg);
 try{
  const {state,receipt}=await processStep(client,cfg,message);
  // Commit before enqueue; retrying a committed message just re-enqueues its successor.
  const next=nextMessage(cfg,state);
  if(next)await queue.send(cfg.topic,next.body,next.options);
  const verification=receipt||state?.enabled?await verifyPending(client,cfg):{checked:0,verified:0};
  console.info(JSON.stringify({profileQueue:cfg.job,step:message.step,replay:!receipt,receipt,verification,nextStep:next?.body.step??null}));
 }finally{await client.end()}
}
function callback(cfg){return queue.handleNodeCallback(message=>handle(cfg,message),{visibilityTimeoutSeconds:120})}
async function watchdog(cfg,{seed=false}={}){
 const client=await connect(cfg);
 try{
  if(seed&&cfg.env==='preview')await client.query("INSERT INTO orgindex_profile_queue_state(job,cursor,enabled) VALUES($1,'5569670721',true) ON CONFLICT DO NOTHING",[cfg.job]);
  const state=(await client.query('SELECT * FROM orgindex_profile_queue_state WHERE job=$1',[cfg.job])).rows[0];
  if(!state?.enabled)return {enabled:false,lastStep:state?.last_step??null};
  if(new Date(state.next_due_at).getTime()>Date.now())return {enabled:true,lastStep:state.last_step,due:false};
  const step=Number(state.last_step)+1;
  await queue.send(cfg.topic,{job:cfg.job,step},{idempotencyKey:cfg.job+':watch:'+step+':'+Math.floor(Date.now()/300000),retentionSeconds:172800});
  return {enabled:true,lastStep:state.last_step,enqueued:step};
 }finally{await client.end()}
}
module.exports={PROD,PREVIEW,callback,watchdog,validMessage,nextCursor,stateDecision,nextMessage,processStep,verifyPending,officialComplete};
