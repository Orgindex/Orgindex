const test=require('node:test');
const assert=require('node:assert/strict');
const {evidence,runBatch}=require('../lib/profile-queue-core');
const row=(orgnr='5568531155')=>({orgnr,phone:null,phone_origin:null,website_url:null,phone_marketing_block_type:1});
const source=(r,phone='090-2060760')=>({orgnr:r.orgnr,exactOrg:true,website:'https://example.se/',source:'https://example.se/kontakt',publicPrimary:true,phone});
test('clean and padded display, normalized URI and provenance',()=>{
 const r=row();
 for(const input of ['090-2060760',' 090-2060760 ']){
  const e=evidence(r,source(r,input));
  assert.equal(e.phone,'090-2060760');
  assert.equal(e.phoneUri,'tel:+46902060760');
  assert.equal(e.source,'https://example.se/kontakt');
  assert.equal(e.previousPhone,null);
 }
});
test('registry replacement retains exact previous values; website-only unchanged',()=>{
 const r={...row(),phone:'090-123456',phone_origin:'registry'};
 const e=evidence(r,{...source(r,' 090-2060760 '),replacementProof:true});
 assert.equal(e.previousPhone,r.phone);
 assert.equal(e.previousOrigin,'registry');
 assert.equal(e.phone,'090-2060760');
 assert.equal(e.writePhone,true);
 const w=evidence(r,{...source(r),websiteOnly:true});
 assert.equal(w.phone,r.phone);assert.equal(w.previousPhone,r.phone);
 assert.equal(w.writePhone,false);assert.equal(w.writeWebsite,true);
});
test('invalid and overlong separators do not reach writes',()=>{
 const r=row();
 for(const input of ['123','090'+' '.repeat(60)+'2060760'])assert.equal(evidence(r,source(r,input)),null);
});
test('identity, host, block and conflict gates remain intact',()=>{
 const r=row(), e=source(r);
 for(const x of [{...e,orgnr:'5590604657'},{...e,exactOrg:false},{...e,source:'https://other.se/'},{...e,conflict:true},{...e,publicPrimary:false}])assert.equal(evidence(r,x),null);
 assert.equal(evidence({...r,phone_marketing_block_type:2},e),null);
 assert.equal(evidence({...r,phone:'090-123456',phone_origin:'verified_site'},{...e,replacementProof:true}),null);
 assert.equal(evidence({...r,phone:'090-123456',phone_origin:'registry'},e),null);
});
test('two-row batch saves both and advances journal cursor without constraint error',async()=>{
 const rows=[row(),row('5590604657')],saved=[];
 const result=await runBatch({cursor:'0000000000',pending:[]},{
  load:async()=>rows,
  resolve:async r=>source(r,r===rows[0]?' 090-2060760 ':'031-123456'),
  save:async e=>{assert.equal(e.phone,e.phone.trim());assert.ok(e.phone.length>=3&&e.phone.length<=64);saved.push(e);return {changed:true};},
  publicRead:async()=>null,recordVerified:async()=>false
 },2);
 assert.equal(saved.length,2);assert.equal(result.saved,2);assert.equal(result.pending.length,2);assert.equal(result.cursor,rows[1].orgnr);
 assert.equal(result.verified,0);
});
