const {callback,PROD}=require('../lib/profile-queue-service');
const {readPublishedIds}=require('../lib/profile-queue-published');

const handle=callback(PROD);
module.exports=async function(req,res){
 if(process.env.VERCEL_ENV!=='preview'||req.method!=='GET')return handle(req,res);
 res.setHeader('Cache-Control','no-store');
 try{
  return res.status(200).json({publishedProfiles:(await readPublishedIds()).length});
 }catch(error){
  console.error('profile_queue_preview_manifest_failed', error.code||error.name);
  return res.status(503).json({error:'published_manifest_unavailable'});
 }
};
