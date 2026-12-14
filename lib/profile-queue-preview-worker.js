// Inactive preview-only callback. No topic subscription or seed is configured.
const {QueueClient}=require('@vercel/queue');
const {Client}=require('pg');
const {runBatch}=require('./profile-queue-core');
const {resolveKnown}=require('./profile-queue-source');
const {SELECT_CANDIDATES,SAVE,HOLD,VERIFY}=require('./profile-queue-sql');
const topic='orgindex-profile-queue-preview';
const queue=new QueueClient();
async function handle(message,metadata){
 if(process.env.VERCEL_ENV!=='preview'||process.env.PROFILE_QUEUE_TEST_ENABLED!=='1'||
 !(process.env.PROFILE_QUEUE_TEST_DATABASE_URL||process.env.DATABASE_URL))throw Error('isolated_preview_required');
 const client=new Client({connectionString:process.env.PROFILE_QUEUE_TEST_DATABASE_URL||process.env.DATABASE_URL,connectionTimeoutMillis:5000,statement_timeout:8000});
 let result;
 await client.connect();
 try{
  // Compare server-reported identity, not connection-string spelling. Never write to main.
  const identity=await client.query("SELECT current_setting('neon.project_id',true) AS project, current_setting('neon.branch_id',true) AS branch");
  if(identity.rows[0]?.project!=='proud-art-45680477'||identity.rows[0]?.branch!=='br-autumn-meadow-bg17asl0')throw Error('unexpected_test_branch');
  await client.query('BEGIN');
  const lock=await client.query('SELECT pg_try_advisory_xact_lock(728494) AS locked');
  if(!lock.rows[0].locked)throw Error('worker_busy');
  const pending=(await client.query("SELECT orgnr,expected_phone AS phone,expected_website AS website FROM orgindex_profile_queue_journal WHERE status='saved' ORDER BY saved_at LIMIT 10")).rows;
  // Pilot only reads known verified domains. Do not mark missing-web candidates held.
  const select=SELECT_CANDIDATES.replace('WHERE ct.orgnr > $1','WHERE ct.phone IS NULL AND ct.website_origin=\'verified_site\' AND ct.orgnr > $1');
  const adapter={
   load:async(cursor)=> (await client.query(select,[cursor])).rows,
   resolve:resolveKnown,
   save:async(e)=>{
    const r=await client.query(SAVE,[e.orgnr,e.phone,e.phoneUri,e.website,e.source,e.previousPhone,e.writePhone,e.writeWebsite,e.previousOrigin,e.previousWebsite]);
    return {changed:r.rowCount===1,alreadyMatches:false};
   },
   // Test data are never counted as publicly verified production profiles.
   publicRead:async()=>null,recordVerified:async()=>false
  };
  result=await runBatch({cursor:message.cursor,pending},adapter);
  for(const receipt of result.receipts)if(receipt.status==='held')await client.query(HOLD,[receipt.orgnr]);
  await client.query('COMMIT');
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{await client.end()}
 // Test queue only, never seeds itself in production.
 if(!result.exhausted)await queue.send(topic,{cursor:result.cursor},{
  idempotencyKey:'profile-next:'+metadata.messageId,
  delaySeconds:result.receipts.some(x=>x.status==='retry')?300:0,
  retentionSeconds:172800
 });
 console.info(JSON.stringify({scanned:result.receipts.length,saved:result.saved,verified:0,cursor:result.cursor}));
}
module.exports=queue.handleNodeCallback(handle,{visibilityTimeoutSeconds:120});
module.exports.handle=handle;
