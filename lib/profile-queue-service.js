// Durable, bounded profile enrichment. No source or queue message can choose a database.
const {Client}=require('pg');
const {QueueClient}=require('@vercel/queue');
const {MAX_BATCH_SIZE,runBatch,complete}=require('./profile-queue-core');
const {resolveKnown,resolveFreeWebsite,transientWebsiteError}=require('./profile-queue-source');
const {loadCandidates,SELECT_PUBLISHED,SELECT_KNOWN_CONTACTS,SELECT_PREVERIFIED_CONTACTS,ENQUEUE_PREVERIFIED_CONTACTS,
 SELECT_PUBLISHED_WITH_ACCOUNTS,SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS,SELECT_READY_CONTACTS,ENQUEUE_READY_CONTACTS,
 SAVE,HOLD,RETRY,VERIFY,VERIFY_BATCH,HOLD_RETRY_BATCH}=require('./profile-queue-sql');
const {discoverSites,resolveWithDiscovery,searchSerper}=require('./profile-queue-discovery');
const {readPublishedIds,position,findPublishedCandidates,findPublishedContactCandidates}=require('./profile-queue-published');
const {verifyPublicPage}=require('./profile-queue-public');
const KNOWN_SQL=SELECT_PUBLISHED.replace('WHERE ct.phone_marketing_block_type=1',
 "WHERE ct.website_url LIKE 'https://%' AND ct.phone_marketing_block_type=1");
const PROD={job:'profile-queue-v9',topic:'orgindex-profile-queue-v9',branch:'br-bold-sunset-bg7m79ie',env:'production',ref:'main',delay:15,maxSteps:null,groupsPerStep:5,extraKnownGroups:2,groupSize:MAX_BATCH_SIZE};
const V10={...PROD,job:'profile-queue-v10',topic:'orgindex-profile-queue-v10',previousJob:PROD.job,
 publicHtml:true,directKnown:true,freeOnly:true,accountReadyOnly:true,allowScbPhone:true,preverifiedFullDiscoveryEvery:4,preverifiedPerStep:PROD.groupSize-1,preverifiedDelay:5,batchJournal:true,wikidataCooldown:true,emptyReadyPauseSeconds:120};
const knownPageSize=2048;
const PREVIOUS_PROD_JOB='profile-queue-v8';
const PREVIEW={job:'preview-continuous-v2',topic:'orgindex-profile-queue-continuous-preview',branch:'br-autumn-meadow-bg17asl0',env:'preview',ref:'test/profile-queue-20261214',delay:1,maxSteps:2};
const PROJECT='proud-art-45680477';
const queue=new QueueClient();
const HANDOFF=`
 WITH queue_lock AS MATERIALIZED (SELECT pg_try_advisory_xact_lock(728495) AS locked),
 previous AS (
  UPDATE orgindex_profile_queue_state
  SET enabled=false,updated_at=now()
  WHERE job=$1 AND enabled AND (SELECT locked FROM queue_lock)
   AND NOT EXISTS (SELECT 1 FROM orgindex_profile_queue_state WHERE job=$2)
  RETURNING cursor,last_step,receipt
 )
 INSERT INTO orgindex_profile_queue_state(job,cursor,last_step,enabled,next_due_at,receipt)
 SELECT $2,cursor,last_step,true,now(),
  jsonb_strip_nulls(jsonb_build_object(
   'publishedPass',receipt->'publishedPass','knownPosition',receipt->'knownPosition',
   'handoffFrom',$1::text,'sourceStep',last_step
  ))
 FROM previous`;
const CLAIM_DEPLOYMENT=`
 UPDATE orgindex_profile_queue_state
 SET receipt=jsonb_set(receipt,'{deploymentId}',to_jsonb($2::text)),
     next_due_at=least(next_due_at,now()),updated_at=now()
 WHERE job=$1 AND enabled
  AND receipt->>'deploymentId' IS DISTINCT FROM $2::text
 RETURNING *`;
async function handoffQueue(client, previous, job) {
 await client.query('BEGIN');
 try {
  await client.query("SET LOCAL statement_timeout = '20s'");
  await client.query("SET LOCAL lock_timeout = '15s'");
  // Join the existing writer's lock queue so a busy V9 cannot defer handoff
  // for another cron interval. HANDOFF still changes both rows atomically.
  await client.query('SELECT pg_advisory_xact_lock(728495)');
  await client.query(HANDOFF,[previous,job]);
  await client.query('COMMIT');
 } catch (error) {
  await client.query('ROLLBACK');
  if (error.code !== '55P03') throw error;
 }
}
async function claimDeployment(client,job,deployment){
 await client.query('BEGIN');
 try{
  await client.query("SET LOCAL lock_timeout = '6s'");
  await client.query('SELECT pg_advisory_xact_lock(728495)');
  const {rows}=await client.query(CLAIM_DEPLOYMENT,[job,deployment]);
  await client.query('COMMIT');
  return rows[0]??null;
 }catch(error){
  await client.query('ROLLBACK');
  if(error.code==='55P03')return null;
  throw error;
 }
}
function deploymentOwns(cfg,state){
 const owner=state?.receipt?.deploymentId;
 return cfg.env!=='production'||!owner||owner===process.env.VERCEL_DEPLOYMENT_ID;
}
async function connect(cfg){
 if(process.env.VERCEL_ENV!==cfg.env||process.env.VERCEL_GIT_COMMIT_REF!==cfg.ref)throw Error('wrong_deployment_environment');
 const client=new Client({connectionString:cfg.env==='preview'?(process.env.PROFILE_QUEUE_TEST_DATABASE_URL||process.env.DATABASE_URL):process.env.DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:8000});
 await client.connect();
 try{const r=(await client.query("SELECT current_setting('neon.project_id',true) AS project,current_setting('neon.branch_id',true) AS branch")).rows[0];if(r?.project!==PROJECT||r?.branch!==cfg.branch)throw Error('wrong_database_branch');return client}catch(e){await client.end();throw e}
}
function validMessage(cfg,m){return m?.job===cfg.job&&Number.isSafeInteger(m.step)&&m.step>0}
function nextCursor(r){return r.exhausted?'0000000000':r.cursor}
function stateDecision(cfg,state,step){
 if(!state||!state.enabled||!deploymentOwns(cfg,state))return 'disabled';
 if(step<=state.last_step)return 'replay';
 if(step!==state.last_step+1)throw Error('out_of_order_step');
 if(cfg.maxSteps!==null&&step>cfg.maxSteps)throw Error('test_limit');
 return 'process';
}
function nextMessage(cfg,state){
 if(!state?.enabled||!deploymentOwns(cfg,state))return null;
 const step=Number(state.last_step)+1;
 const delaySeconds=Math.max(0,Math.min(Math.max(300,cfg.delay),Math.ceil((new Date(state.next_due_at).getTime()-Date.now())/1000)));
 const owner=state.receipt?.deploymentId;
 return {body:{job:cfg.job,step},options:{idempotencyKey:[cfg.job,step,owner].filter(Boolean).join(':'),delaySeconds,retentionSeconds:172800}};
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
// Prioritize matching database records while still checking the oldest due entry.
const SELECT_PENDING_VERIFICATION=`
WITH due AS MATERIALIZED (
 SELECT orgnr,expected_phone,expected_website,saved_at,
        row_number() OVER (ORDER BY saved_at,orgnr) AS age_rank
 FROM orgindex_profile_queue_journal
 WHERE status='saved' AND (next_attempt_at IS NULL OR next_attempt_at<=now())
), ranked AS (
 SELECT due.*,
        COALESCE(ct.phone=due.expected_phone AND ct.website_url=due.expected_website
          AND ct.phone_origin IN ('registry','verified_site')
          AND ct.website_origin IN ('registry','verified_site')
          AND (
            SELECT EXTRACT(YEAR FROM max(period_end) FILTER (
              WHERE net_revenue IS NOT NULL AND net_profit IS NOT NULL
            )) >= EXTRACT(YEAR FROM max(period_end))-9
            FROM orgindex_annual_accounts
            WHERE orgnr=due.orgnr AND reporting_scope='company' AND currency='SEK'
              AND (net_revenue IS NOT NULL OR net_profit IS NOT NULL
                OR profit_after_financial_items IS NOT NULL
                OR total_assets IS NOT NULL OR equity IS NOT NULL)
          ), false) AS likely_ready
 FROM due LEFT JOIN orgindex_company_contacts ct USING(orgnr)
)
SELECT orgnr,expected_phone,expected_website
FROM ranked
ORDER BY (age_rank=1) DESC, likely_ready DESC, age_rank
LIMIT $1`;
// Skip structurally impossible public checks while preserving oldest eligible
// priority. Rows stay saved and automatically qualify after accounts arrive.
const SELECT_PENDING_VERIFICATION_READY=`
WITH due AS MATERIALIZED (
 SELECT orgnr,expected_phone,expected_website,saved_at,
        row_number() OVER (ORDER BY saved_at,orgnr) AS age_rank
 FROM orgindex_profile_queue_journal
 WHERE status='saved' AND (next_attempt_at IS NULL OR next_attempt_at<=now())
), financial AS MATERIALIZED (
 SELECT due.*, COALESCE((
   SELECT EXTRACT(YEAR FROM max(period_end) FILTER (
     WHERE net_revenue IS NOT NULL AND net_profit IS NOT NULL
   )) >= EXTRACT(YEAR FROM max(period_end))-9
   FROM orgindex_annual_accounts
   WHERE orgnr=due.orgnr AND reporting_scope='company' AND currency='SEK'
     AND (net_revenue IS NOT NULL OR net_profit IS NOT NULL
       OR profit_after_financial_items IS NOT NULL OR total_assets IS NOT NULL OR equity IS NOT NULL)
 ), false) AS financial_ready
 FROM due
), ranked AS (
 SELECT financial.*,
        COALESCE(ct.phone=financial.expected_phone AND ct.website_url=financial.expected_website
          AND ct.phone_origin IN ('registry','verified_site')
          AND ct.website_origin IN ('registry','verified_site'), false) AS likely_ready
 FROM financial LEFT JOIN orgindex_company_contacts ct USING(orgnr)
 WHERE financial_ready
)
SELECT orgnr,expected_phone,expected_website
FROM ranked
ORDER BY (age_rank=min(age_rank) OVER ()) DESC, likely_ready DESC, age_rank
LIMIT $1`;
async function verifyPending(client,cfg,read=publicRead,verifyPage=verifyPublicPage){
 const pending=(await client.query(cfg.accountReadyOnly?SELECT_PENDING_VERIFICATION_READY:SELECT_PENDING_VERIFICATION,[cfg.groupSize??10])).rows;
 const results=await Promise.all(pending.map(async x=>{
  const expected={orgnr:x.orgnr,phone:x.expected_phone,website:x.expected_website};
  try{
   const profile=await read(cfg,x.orgnr);
   const ok=cfg.publicHtml?await verifyPage(profile,expected):complete(profile,expected);
   return {x,ok};
  }catch{return {x,ok:false}}
 }));
 let verified=0;
 if(cfg.batchJournal&&results.length){
  const updated=await client.query(VERIFY_BATCH,[
   results.map(({x})=>x.orgnr),results.map(({x})=>x.expected_phone),
   results.map(({x})=>x.expected_website),results.map(({ok})=>ok===true)]);
  verified=updated.rows.filter(row=>row.status==='verified').length;
 }else for(const {x,ok} of results){
  if(ok){verified+=(await client.query(VERIFY,[x.orgnr,x.expected_phone,x.expected_website])).rowCount}
  else await client.query("UPDATE orgindex_profile_queue_journal SET next_attempt_at=now()+interval '15 minutes' WHERE orgnr=$1 AND status='saved' AND expected_phone=$2 AND expected_website=$3",[x.orgnr,x.expected_phone,x.expected_website]);
 }
 return {checked:pending.length,verified};
}
async function recordHolds(client,cfg,receipts){
 const deferred=receipts.filter(x=>['held','invalid','retry'].includes(x.status));
 if(cfg.batchJournal&&deferred.length){
  await client.query(HOLD_RETRY_BATCH,[deferred.map(x=>x.orgnr),deferred.map(x=>x.status==='retry')]);
 }else for(const x of deferred)await client.query(x.status==='retry'?RETRY:HOLD,[x.orgnr]);
}
// Cooldown only on unavailable discovery, never on a valid empty result.
// Other sources and known websites continue. An outage is a retry, not a hold.
function wikidataCooldownMs(error){
 const code=String(error?.message||'');
 return code==='discovery_http_429'?120000:60000;
}
function readyScanState(state,ready,queued,now,pauseSeconds){
 const hits=(Number(state?.readySweepQueued)||0)+queued;
 if(ready.exhausted)return {readySweepQueued:0,readyResumeAt:hits===0&&pauseSeconds>0?now+pauseSeconds*1000:0};
 return {readySweepQueued:hits,readyResumeAt:0};
}
async function processGroup(client,cfg,message,resolve,startBefore){
 let state,receipt=null;
 await client.query('BEGIN');
 try{
  if(!(await client.query('SELECT pg_try_advisory_xact_lock(728495) AS locked')).rows[0].locked)throw Error('profile_worker_busy');
  let lockAt=Date.now();
  state=(await client.query('SELECT * FROM orgindex_profile_queue_state WHERE job=$1 FOR UPDATE',[cfg.job])).rows[0];
  const decision=stateDecision(cfg,state,message.step);
  if(decision==='process'){
   let active=0,peak=0,picked=null;const start=Date.now();
   // A partial receipt belongs to the current message. last_step advances only
   // once the message is finished, so retries resume at the committed cursor.
   const previous=state.receipt?.step===message.step&&state.receipt.partial?state.receipt:null;
   const groups=(previous?.groups??0)+1;
   const published=cfg.env==='production'?position(state):null;
   // Keep a separate checkpoint so prioritising known sites never skips regular rows.
   let known=state.receipt?.knownPosition??{cursor:'0000000000',pass:'preferred'};
   let readyCursor=state.receipt?.readyCursor??'0000000000';
   let readySweepQueued=Number(state.receipt?.readySweepQueued)||0;
   let readyResumeAt=Number(state.receipt?.readyResumeAt)||0;
   let readyScanPages=previous?.readyScanPages??0;
   let readyScanChecked=previous?.readyScanChecked??0;
   let wikidataResumeAt=Number(state.receipt?.wikidataResumeAt)||0;
   let preverifiedQueued=previous?.preverifiedQueued??0;
   if(published&&groups===1&&cfg.preverifiedPerStep&&(!cfg.emptyReadyPauseSeconds||readyResumeAt<=Date.now())){
    const ids=await readPublishedIds();
    const readyPosition={cursor:readyCursor,pass:'preferred'};
    const ready=cfg.allowScbPhone
     ?await findPublishedCandidates(ids,readyPosition,async (page,limit)=>
       (await client.query(SELECT_READY_CONTACTS,[page,limit])).rows,Date.now,cfg.preverifiedPerStep,knownPageSize)
     :await findPublishedContactCandidates(ids,readyPosition,async (after,_,limit)=>
       (await client.query(SELECT_PREVERIFIED_CONTACTS,[after,limit])).rows,cfg.preverifiedPerStep);
    readyCursor=ready.next.cursor;
    readyScanPages+=ready.pages;readyScanChecked+=ready.checked;
    if(ready.rows.length){
     const selected=ready.rows.map(row=>row.orgnr);
     preverifiedQueued=(await client.query(cfg.allowScbPhone?ENQUEUE_READY_CONTACTS:ENQUEUE_PREVERIFIED_CONTACTS,[selected])).rowCount;
    }
    if(cfg.emptyReadyPauseSeconds)({readySweepQueued,readyResumeAt}=readyScanState({readySweepQueued},ready,preverifiedQueued,Date.now(),cfg.emptyReadyPauseSeconds));
   }
   // A full ready batch does not need a long discovery cycle every time.
   // Keep one regular discovery step out of four so the upstream pipeline
   // remains active; never take this fast path for an incomplete batch.
   if(published&&groups===1&&cfg.preverifiedFullDiscoveryEvery&&
      preverifiedQueued===cfg.preverifiedPerStep&&cfg.preverifiedPerStep>0&&
      message.step%cfg.preverifiedFullDiscoveryEvery!==0){
    const enabled=cfg.maxSteps===null||message.step<cfg.maxSteps;
    receipt={job:cfg.job,step:message.step,cursor:state.cursor,groups:0,partial:false,
     preferred:0,fallback:0,scanned:0,saved:0,held:0,retry:0,conflict:0,invalid:0,peak:0,
     exhausted:false,elapsedMs:Date.now()-start,publishedPass:published.pass,knownPosition:known,
     readyCursor,readySweepQueued,readyResumeAt,readyScanPages,readyScanChecked,wikidataResumeAt,preverifiedQueued,preverifiedOnly:true,errors:{},knownScanned:0,
     discoveryFailed:false,wikidataUnavailable:false,emptyKnownGroup:false,
     serperResumeAt:Number(state.receipt?.serperResumeAt)||0,freeWebsiteMatches:0,
     serperSearches:0,serperCandidates:0,publishedIdsChecked:0,publishedPages:0};
    if(state.receipt?.deploymentId)receipt.deploymentId=state.receipt.deploymentId;
    state=(await client.query("UPDATE orgindex_profile_queue_state SET cursor=$2,last_step=$3,enabled=$4,next_due_at=now()+($5::integer*interval '1 second'),updated_at=now(),receipt=$6::jsonb WHERE job=$1 RETURNING *",[cfg.job,state.cursor,message.step,enabled,cfg.preverifiedDelay,JSON.stringify(receipt)])).rows[0];
    await client.query('COMMIT');
    return {state,receipt};
   }
   // After a discovery outage use remaining groups only for known sites.
   // Persist the outage across transaction boundaries and message retries.
   const resumeKnown=Boolean(published&&previous?.discoveryFailed);
   const regularGroups=(cfg.groupsPerStep??1)+Number(Boolean(previous?.emptyKnownGroup));
   const extraKnownBudget=published&&cfg.groupsPerStep>1 ? (cfg.extraKnownGroups??0) : 0;
   const extraKnownGroup=extraKnownBudget>0&&groups>regularGroups;
   const fast=published&&(groups===1||resumeKnown||extraKnownGroup)&&cfg.groupsPerStep>1;
   const scan=fast?known:published;
   const errors={...previous?.errors};
   let selection;
   // Only later V10 groups are read-only before source resolution. The first
   // group may already have enqueued preverified rows; keep it atomic.
   let externalUnlockedAt=null,externalUnlockedMs=0,lockObservedMs=0,recheckSql=null;
   const stateSnapshot=JSON.stringify(state);
   const splitGroup=cfg.job===V10.job&&cfg.env==='production'&&cfg.accountReadyOnly&&groups>1&&
    Boolean(state.receipt?.deploymentId)&&deploymentOwns(cfg,state);
   async function ensureWriteLock(){
    if(externalUnlockedAt===null)return;
    externalUnlockedMs+=Date.now()-externalUnlockedAt;
    await client.query('BEGIN');
    if(!(await client.query('SELECT pg_try_advisory_xact_lock(728495) AS locked')).rows[0].locked)throw Error('profile_worker_busy');
    lockAt=Date.now();
    const current=(await client.query('SELECT * FROM orgindex_profile_queue_state WHERE job=$1 FOR UPDATE',[cfg.job])).rows[0];
    if(stateDecision(cfg,current,message.step)!=='process'||JSON.stringify(current)!==stateSnapshot)throw Error('profile_group_stale_state');
    const fresh=(await client.query(recheckSql,[picked.rows.map(r=>r.orgnr),scan.pass==='preferred',cfg.groupSize])).rows;
    if(JSON.stringify(fresh)!==JSON.stringify(picked.rows))throw Error('profile_group_stale_candidates');
    externalUnlockedAt=null;
   }
   let discovered,discoveryError;
   const hasSerper=Boolean(!cfg.freeOnly&&process.env.SERPER_API_KEY);
   let wikidataUnavailable=Boolean(previous?.wikidataUnavailable)||Boolean(cfg.wikidataCooldown&&wikidataResumeAt>Date.now());
   let serperSearches=0,serperCandidates=0,serperFailed=false,freeWebsiteMatches=0;
   let serperResumeAt=Number(state.receipt?.serperResumeAt)||0;
   const adapter={
    load:async cursor=>{
     if(!published){picked=await loadCandidates(client,cursor);return picked.rows}
     const preferred=scan.pass==='preferred';
     const ids=await readPublishedIds();
     if(cfg.accountReadyOnly){
      const sql=fast?SELECT_KNOWN_CONTACTS_WITH_ACCOUNTS:SELECT_PUBLISHED_WITH_ACCOUNTS;
      recheckSql=sql;
      selection=await findPublishedCandidates(ids,scan,async (page,limit)=>
       (await client.query(sql,[page,preferred,limit])).rows,Date.now,cfg.groupSize,fast?knownPageSize:undefined);
     }else{
      selection=fast&&cfg.directKnown
       ?await findPublishedContactCandidates(ids,scan,async (after,ready,limit)=>
         (await client.query(SELECT_KNOWN_CONTACTS,[after,ready,limit])).rows,cfg.groupSize)
       :await findPublishedCandidates(ids,scan,async (page,limit)=>
         (await client.query(fast?KNOWN_SQL:SELECT_PUBLISHED,[page,preferred,limit])).rows,Date.now,cfg.groupSize,fast?knownPageSize:undefined);
     }
     const {rows}=selection;
     picked={rows,preferred:preferred?rows.length:0,fallback:preferred?0:rows.length};
     if(splitGroup&&recheckSql&&rows.length){
      lockObservedMs+=Date.now()-lockAt;
      await client.query('COMMIT');
      externalUnlockedAt=Date.now();
     }
     if(!fast&&!wikidataUnavailable)try{discovered=await discoverSites(rows)}catch(error){
      discoveryError=error;
      wikidataUnavailable=true;
      if(cfg.wikidataCooldown)wikidataResumeAt=Date.now()+wikidataCooldownMs(error);
      const code=String(error?.message||'');
      const detail=/^discovery_http_\d{3}$/.test(code)?'wikidata_'+code.slice(10):'wikidata_unavailable';
      errors[detail]=(errors[detail]||0)+1;
     }
     return rows;
    },
    resolve:async row=>{
     active++;peak=Math.max(peak,active);
     try{
      if(!published||row.website_url!==null)return await resolve(row);
      let freeRetry=null;
      if(!hasSerper||Date.now()<serperResumeAt){
       try {
        const free=await resolveFreeWebsite(row);
        if(free){freeWebsiteMatches++;return free}
       }catch(error){
        if(!transientWebsiteError(error))throw error;
        freeRetry=error;
       }
      }
      const discoveredEvidence=await resolveWithDiscovery(row,discovered,resolve,async company=>{
       if(!hasSerper&&wikidataUnavailable)throw discoveryError||Error('discovery_unavailable');
       if(cfg.freeOnly)return null;
       if(Date.now()<serperResumeAt)throw Error('serper_credit_pause');
       try{
        const urls=await searchSerper(company);
        if(urls!==null){serperSearches++;serperCandidates+=urls.length}
        return urls;
       }catch(error){
        const code=String(error?.message||'');
        if(code==='serper_credit_pause'){
         serperResumeAt=Date.now()+3600000;
         errors.serper_credits=(errors.serper_credits||0)+1;
         throw error;
        }
        serperFailed=true;
        const detail=/^serper_http_\d{3}$|^serper_body_limit$|^serper_invalid_results$/.test(code)?code:
         error?.name==='TimeoutError'?'serper_timeout':'serper_other';
        errors[detail]=(errors[detail]||0)+1;
        throw error;
       }
      });
      if(!discoveredEvidence&&freeRetry)throw freeRetry;
      return discoveredEvidence;
     }catch(err){
      if(/^serper_/.test(String(err?.message||'')))throw err;
      const reason=err===discoveryError?'discovery':'site';
      const code=String(err?.message||'');
      const detail=/^discovery_http_\d{3}$|^timeout$|^non_public_address$|^discovery_(result|body)_limit$/.test(code)?code:
       err?.name==='TimeoutError'?'timeout':'other';
      const key=detail.startsWith('discovery_')?detail:reason+'_'+detail;
      errors[key]=(errors[key]||0)+1;
      throw err;
     }finally{active--}
    },
    save:async e=>{
     await ensureWriteLock();
     return {changed:(await client.query(SAVE,[e.orgnr,e.phone,e.phoneUri,e.website,e.source,e.previousPhone,e.writePhone,e.writeWebsite,e.previousOrigin,e.previousWebsite])).rowCount===1,alreadyMatches:false};
    },
    publicRead:async()=>null,recordVerified:async()=>false
   };
   const r=await runBatch({cursor:scan?.cursor??state.cursor,pending:[]},adapter,cfg.groupSize);
   await ensureWriteLock();
   await recordHolds(client,cfg,r.receipts);
   lockObservedMs+=Date.now()-lockAt;
   if(fast)known=selection.next;
   const next=fast?published:selection?.next;
   const cursor=next?.cursor??nextCursor(r);
   const retries=r.receipts.filter(x=>x.status==='retry').length;
   const exhausted=fast?false:(selection?.exhausted??r.exhausted);
   const discoveryFailed=resumeKnown||serperFailed;
   // An empty first group of known sites need not consume a candidate batch.
   const emptyKnownGroup=Boolean(previous?.emptyKnownGroup||fast&&groups===1&&!picked.rows.length);
   // Extra groups only read known websites, leaving the discovery budget unchanged.
   const groupsLimit=(cfg.groupsPerStep??1)+Number(emptyKnownGroup)+
    (emptyKnownGroup ? 0 : extraKnownBudget);
   const partial=groups<groupsLimit&&!exhausted&&(!extraKnownGroup||picked.rows.length>0)&&
    (!discoveryFailed||(published&&(!fast||!selection.exhausted)))&&Date.now()<startBefore;
   const enabled=partial||cfg.maxSteps===null||message.step<cfg.maxSteps;
   receipt={job:cfg.job,step:message.step,cursor,groups,partial,
    preferred:(previous?.preferred??0)+(picked?.preferred??0),fallback:(previous?.fallback??0)+(picked?.fallback??0),
    scanned:(previous?.scanned??0)+r.receipts.length,saved:(previous?.saved??0)+r.saved,
    held:(previous?.held??0)+r.receipts.filter(x=>x.status==='held').length,retry:(previous?.retry??0)+retries,
    conflict:(previous?.conflict??0)+r.receipts.filter(x=>x.status==='conflict').length,
    invalid:(previous?.invalid??0)+r.receipts.filter(x=>x.status==='invalid').length,
    peak:Math.max(previous?.peak??0,peak),exhausted,elapsedMs:(previous?.elapsedMs??0)+Date.now()-start,
    lockObservedMs:(previous?.lockObservedMs??0)+lockObservedMs,externalUnlockedMs:(previous?.externalUnlockedMs??0)+externalUnlockedMs};
   if(selection)Object.assign(receipt,{publishedPass:next.pass,knownPosition:known,readyCursor,readySweepQueued,readyResumeAt,readyScanPages,readyScanChecked,wikidataResumeAt,preverifiedQueued,errors,
    knownScanned:(previous?.knownScanned??0)+(fast?r.receipts.length:0),
    discoveryFailed,wikidataUnavailable,emptyKnownGroup,serperResumeAt,
    freeWebsiteMatches:(previous?.freeWebsiteMatches??0)+freeWebsiteMatches,
    serperSearches:(previous?.serperSearches??0)+serperSearches,
    serperCandidates:(previous?.serperCandidates??0)+serperCandidates,
    publishedIdsChecked:(previous?.publishedIdsChecked??0)+selection.checked,publishedPages:(previous?.publishedPages??0)+selection.pages});
   if(state.receipt?.deploymentId)receipt.deploymentId=state.receipt.deploymentId;
   // A running message gets time to finish. The watchdog can resend this same
   // step if it dies before completing and the queue retry is delayed.
   const lastStep=partial?state.last_step:message.step;
   const fullPreverifiedBatch=cfg.preverifiedDelay!==undefined&&preverifiedQueued===cfg.preverifiedPerStep;
   const delay=partial?90:discoveryFailed?300:fullPreverifiedBatch?cfg.preverifiedDelay:cfg.delay;
   state=(await client.query("UPDATE orgindex_profile_queue_state SET cursor=$2,last_step=$3,enabled=$4,next_due_at=now()+($5::integer*interval '1 second'),updated_at=now(),receipt=$6::jsonb WHERE job=$1 RETURNING *",[cfg.job,cursor,lastStep,enabled,delay,JSON.stringify(receipt)])).rows[0];
   if(cfg.env==='preview'&&!partial)await client.query('INSERT INTO orgindex_profile_queue_test_runs(pilot,step,cursor,receipt) VALUES($1,$2,$3,$4::jsonb)',[cfg.job,message.step,cursor,JSON.stringify(receipt)]);
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}
 return {state,receipt};
}
async function processStep(client,cfg,message,resolve=resolveKnown){
 if(!validMessage(cfg,message))throw Error('bad_queue_message');
 // Leave the second half of the 90-second function limit for the final
 // group, queue acknowledgement and public verification.
 const startBefore=Date.now()+45000;
 let result;
 do {
  result=await processGroup(client,cfg,message,resolve,startBefore);
 } while(result.receipt?.partial);
 return result;
}
async function handle(cfg,message){
 const client=await connect(cfg);
 try{
  const {state,receipt}=await processStep(client,cfg,message);
  // Finish this step's public checks before enqueueing its successor. Preserve
  // the chain if a committed step hits a database error during verification.
  let next,verification;
  try{
   verification=receipt||state?.enabled&&deploymentOwns(cfg,state)?await verifyPending(client,cfg):{checked:0,verified:0};
  }finally{
   next=nextMessage(cfg,state);
   if(next)await queue.send(cfg.topic,next.body,next.options);
  }
  console.info(JSON.stringify({profileQueue:cfg.job,step:message.step,replay:!receipt,receipt,verification,nextStep:next?.body.step??null}));
 }finally{await client.end()}
}
function callback(cfg){return queue.handleNodeCallback(message=>handle(cfg,message),{visibilityTimeoutSeconds:120})}
async function watchdog(cfg,{seed=false}={}){
 const client=await connect(cfg);
 try{
  if(seed&&cfg.env==='preview')await client.query("INSERT INTO orgindex_profile_queue_state(job,cursor,enabled) VALUES($1,'5569670721',true) ON CONFLICT DO NOTHING",[cfg.job]);
  const loadState=async()=>(await client.query('SELECT * FROM orgindex_profile_queue_state WHERE job=$1',[cfg.job])).rows[0];
  let state=await loadState();
  if(!state&&cfg.env==='production'&&(cfg.previousJob||cfg.job===PROD.job)){
   await handoffQueue(client,cfg.previousJob??PREVIOUS_PROD_JOB,cfg.job);
   state=await loadState();
  }
  if(!state?.enabled)return {enabled:false,lastStep:state?.last_step??null};
  const deployment=cfg.env==='production'?process.env.VERCEL_DEPLOYMENT_ID:null;
  if(deployment&&state.receipt?.deploymentId!==deployment){
   // The current cron invocation transfers ownership between workers under
   // the same lock as profile writes. Old messages cannot extend their chain.
   const claimed=await claimDeployment(client,cfg.job,deployment);
   if(!claimed)return {enabled:true,lastStep:state.last_step,due:false};
   state=claimed;
  }
  if(new Date(state.next_due_at).getTime()>Date.now())return {enabled:true,lastStep:state.last_step,due:false};
  const step=Number(state.last_step)+1;
  await queue.send(cfg.topic,{job:cfg.job,step},{idempotencyKey:[cfg.job,'watch',step,Math.floor(Date.now()/300000),deployment].filter(Boolean).join(':'),retentionSeconds:172800});
  return {enabled:true,lastStep:state.last_step,enqueued:step};
 }finally{await client.end()}
}
module.exports={PROD,V10,PREVIEW,HANDOFF,CLAIM_DEPLOYMENT,handoffQueue,claimDeployment,callback,watchdog,validMessage,nextCursor,stateDecision,nextMessage,processStep,verifyPending,recordHolds,wikidataCooldownMs,readyScanState,connect};
