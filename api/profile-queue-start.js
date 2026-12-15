const {timingSafeEqual}=require('node:crypto');
const {watchdog,PROD}=require('../lib/profile-queue-service');
const {readPublishedIds}=require('../lib/profile-queue-published');
module.exports=async function(req,res){
 res.setHeader('Cache-Control','no-store');
 if(process.env.VERCEL_ENV==='preview'&&req.method==='GET'){
  try{return res.status(200).json({publishedProfiles:(await readPublishedIds()).length})}
  catch(e){console.error('profile_queue_preview_manifest_failed',e.code||e.name);return res.status(503).json({error:'published_manifest_unavailable'})}
 }
 const expected=process.env.CRON_SECRET;
 const given=req.headers.authorization;
 if(process.env.VERCEL_ENV!=='production'||req.method!=='GET'||!expected||typeof given!=='string')return res.status(404).end();
 const a=Buffer.from(given),b=Buffer.from('Bearer '+expected);
 if(a.length!==b.length||!timingSafeEqual(a,b))return res.status(404).end();
 try{return res.status(200).json(await watchdog(PROD))}catch(e){console.error('profile_queue_watchdog_failed',e.message);return res.status(503).json({error:'profile_queue_watchdog_failed'})}
};
