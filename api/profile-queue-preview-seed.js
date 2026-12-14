// One-shot preview test launcher. Not present on main. Nonce grants only this bounded pilot.
const {createHash,timingSafeEqual}=require('node:crypto');
const {QueueClient}=require('@vercel/queue');
const {connectTest,pilot,topic}=require('../lib/profile-queue-preview-worker');
const digest=Buffer.from('bf25e04a6a2bec3c41d353ac36ba402aab468d4352645759a68ce65e59056842','hex');
module.exports=async function(req,res){
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='GET'||typeof req.query?.nonce!=='string'||!timingSafeEqual(createHash('sha256').update(req.query.nonce).digest(),digest))return res.status(404).end();
 let client;
 try{
  client=await connectTest();
  const r=await client.query("INSERT INTO orgindex_profile_queue_test_runs(pilot,step,cursor) VALUES($1,0,'5569576852') ON CONFLICT DO NOTHING RETURNING pilot",[pilot]);
  const done=await client.query('SELECT step FROM orgindex_profile_queue_test_runs WHERE pilot=$1 AND step=2',[pilot]);
  if(!done.rowCount)await new QueueClient().send(topic,{pilot,step:1},{idempotencyKey:pilot+':1',retentionSeconds:3600});
  return res.status(200).json({pilot,seeded:r.rowCount===1,done:done.rowCount===1,maxGroups:2,maxConcurrent:10});
 }catch(e){console.error('preview_pilot_seed_failed',e.message);return res.status(503).json({error:'preview_pilot_seed_failed'})}finally{if(client)await client.end()}
};
