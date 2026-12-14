// Bounded, isolated preview pilot. Never writes production.
const {QueueClient}=require('@vercel/queue');
const {Client}=require('pg');
const {runBatch}=require('./profile-queue-core');
const {resolveKnown}=require('./profile-queue-source');
const {SELECT_CANDIDATES,SAVE,HOLD}=require('./profile-queue-sql');
const topic='orgindex-profile-queue-preview', pilot='preview-dec14-two-groups-v1';
const queue=new QueueClient();
async function connectTest(){
 if(process.env.VERCEL_ENV!=='preview'||process.env.VERCEL_GIT_COMMIT_REF!=='test/profile-queue-20261214')throw Error('isolated_preview_required');
 const client=new Client({connectionString:process.env.PROFILE_QUEUE_TEST_DATABASE_URL||process.env.DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:8000});
 await client.connect();
 try{
  const {rows}=await client.query("SELECT current_setting('neon.project_id',true) AS project,current_setting('neon.branch_id',true) AS branch");
  if(rows[0]?.project!=='proud-art-45680477'||rows[0]?.branch!=='br-autumn-meadow-bg17asl0')throw Error('unexpected_test_branch');
  return client;
 }catch(e){await client.end();throw e}
}
async function handle(message){
 const step=message?.step;
 if(message?.pilot!==pilot||![1,2].includes(step))throw Error('invalid_pilot_message');
 const client=await connectTest();let result;
 try{
  await client.query('BEGIN');
  const lock=await client.query('SELECT pg_try_advisory_xact_lock(728494) AS locked');
  if(!lock.rows[0].locked)throw Error('worker_busy');
  const previous=(await client.query('SELECT cursor,receipt FROM orgindex_profile_queue_test_runs WHERE pilot=$1 AND step=$2',[pilot,step-1])).rows[0];
  if(!previous)throw Error('missing_previous_receipt');
  const existing=(await client.query('SELECT receipt FROM orgindex_profile_queue_test_runs WHERE pilot=$1 AND step=$2',[pilot,step])).rows[0];
  if(existing){result=existing.receipt}else{
   const select=SELECT_CANDIDATES.replace('WHERE ct.orgnr > $1',"WHERE ct.phone IS NULL AND ct.website_origin='verified_site' AND ct.orgnr > $1");
   let active=0,peak=0;const start=Date.now();
   const adapter={
    load:async cursor=>(await client.query(select,[cursor])).rows,
    resolve:async row=>{active++;peak=Math.max(peak,active);try{return await resolveKnown(row)}finally{active--}},
    save:async e=>{const r=await client.query(SAVE,[e.orgnr,e.phone,e.phoneUri,e.website,e.source,e.previousPhone,e.writePhone,e.writeWebsite,e.previousOrigin,e.previousWebsite]);return {changed:r.rowCount===1,alreadyMatches:false}},
    publicRead:async()=>null,recordVerified:async()=>false
   };
   const r=await runBatch({cursor:previous.cursor,pending:[]},adapter);
   for(const receipt of r.receipts)if(receipt.status==='held')await client.query(HOLD,[receipt.orgnr]);
   result={cursor:r.cursor,receipts:r.receipts,saved:r.saved,verified:0,exhausted:r.exhausted,peak,elapsedMs:Date.now()-start};
   await client.query('INSERT INTO orgindex_profile_queue_test_runs(pilot,step,cursor,receipt) VALUES($1,$2,$3,$4::jsonb)',[pilot,step,r.cursor,JSON.stringify(result)]);
  }
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{await client.end()}
 // A replay of a committed step only re-sends the same deterministic successor.
 if(step===1&&!result.exhausted&&!result.receipts.some(x=>x.status==='retry'))await queue.send(topic,{pilot,step:2},{idempotencyKey:pilot+':2',retentionSeconds:3600});
 console.info(JSON.stringify({pilot,step,...result}));
}
module.exports=queue.handleNodeCallback(handle,{visibilityTimeoutSeconds:120});
module.exports.handle=handle;
module.exports.connectTest=connectTest;
module.exports.pilot=pilot;
module.exports.topic=topic;
