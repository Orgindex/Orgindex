const {createHash,timingSafeEqual}=require('node:crypto');
const {watchdog,PREVIEW}=require('../lib/profile-queue-service');
const digest=Buffer.from('bc73a79c8473f744fa8a93a53e5b9e7666a433f4bfae294640c3b920f9d21752','hex');
module.exports=async function(req,res){
 res.setHeader('Cache-Control','no-store');
 if(process.env.VERCEL_ENV!=='preview'||req.method!=='GET'||typeof req.query?.nonce!=='string'||!timingSafeEqual(createHash('sha256').update(req.query.nonce).digest(),digest))return res.status(404).end();
 try{return res.status(200).json(await watchdog(PREVIEW,{seed:true}))}catch(e){console.error('profile_queue_preview_seed_failed',e.message);return res.status(503).json({error:'profile_queue_preview_seed_failed'})}
};
